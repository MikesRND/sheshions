import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename } from 'node:path'
import type { DeleteScope, Provider, Session, SessionList } from '../shared/model.ts'
import {
  aliasMaxLength,
  isProvider,
  maxSearchLength,
  providerNames,
  uuid,
  validSessionId
} from '../shared/model.ts'
import { deleteRevision } from './delete.ts'
import { body } from './http.ts'
import type { Catalog, Deletion } from './inventory.ts'
import { directoryExists } from './inventory.ts'
import type { Action, Launches, LaunchTarget, NewTarget, Target } from './launches.ts'

type Services = {
  catalog: Pick<
    Catalog,
    | 'refresh'
    | 'search'
    | 'find'
    | 'projectFor'
    | 'rememberDirectory'
    | 'setAlias'
    | 'deleteSession'
    | 'deletedWith'
  >
  launches: Launches
  canLaunch: boolean
  canRename: boolean
  canDelete: boolean
  cli: (provider: Provider) => string
  launch: (target: LaunchTarget, token: string) => void
  host: string
}
const actions = new Set<Action>(['open', 'retry', 'release'])
function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= aliasMaxLength && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
}
const nameError = `Use a single line of at most ${aliasMaxLength} characters.`
function json(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}
function identity(s: Session): Target {
  return {
    provider: s.provider,
    sessionId: s.id,
    cwd: s.cwd ?? '',
    title: s.alias ?? s.title,
    folder: s.project ? basename(s.project) : undefined,
    cli: ''
  }
}

export function sessionApi(services: Services) {
  const deleting = new Set<string>()
  const inProgress = { error: 'Deletion of this session is in progress.' }
  return async (req: IncomingMessage, res: ServerResponse) => {
    const { catalog, launches, host } = services
    if (req.headers.host !== host) return json(res, 403, { error: 'Invalid host' })
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.method === 'GET' && req.url === '/api/tree') {
        launches.refreshActive()
        const snapshot = await catalog.refresh()
        const list: SessionList = {
          ...snapshot,
          canLaunch: services.canLaunch,
          canRename: services.canRename,
          canDelete: services.canDelete,
          sessions: snapshot.sessions.map((session) => {
            const { transcriptPath, transcriptVersion, ...s } = session
            const { id, state, error } = launches.status(identity(s))
            return {
              ...s,
              deleteRevision: services.canDelete ? deleteRevision(session) : undefined,
              launch: id ? { id, state, error } : undefined
            }
          })
        }
        return json(res, 200, list)
      }
      const search = req.url === '/api/search'
      const rename = req.url === '/api/alias'
      const remove = req.url === '/api/delete'
      const scope = req.url === '/api/delete-scope'
      const fork = req.url === '/api/fork'
      const create = req.url === '/api/new' || fork
      if (
        req.method !== 'POST' ||
        (!search && !create && !rename && !remove && !scope && req.url !== '/api/open')
      )
        return json(res, 404, { error: 'Unknown endpoint' })
      if (req.headers.origin !== 'http://' + host || req.headers['x-sheshions'] !== '1')
        return json(res, 403, { error: 'Invalid origin or request header' })
      const input = await body(req)
      if (search) {
        const term = typeof input?.query === 'string' ? input.query.trim() : ''
        if (!term || term.length > maxSearchLength || term.includes('\0'))
          return json(res, 400, {
            error: `Enter 1 to ${maxSearchLength} characters to search conversations.`
          })
        try {
          const { hits, skipped } = await catalog.search(term)
          return json(res, 200, {
            skipped,
            hits: hits.filter(({ key }) => !deleting.has(key))
          })
        } catch {
          return json(res, 503, { error: 'Conversation search was interrupted. Try again.' })
        }
      }
      if (create) {
        if (!services.canLaunch)
          return json(res, 409, { error: 'Terminal launching is unavailable in this dashboard.' })
        if (
          !input ||
          !isProvider(input.provider) ||
          typeof input.requestId !== 'string' ||
          !uuid.test(input.requestId)
        )
          return json(res, 400, { error: 'Invalid provider or launch request.' })
        const { directory, requestId } = input
        const provider: Provider = input.provider
        const parentId = fork ? input.parentId : undefined
        if (fork && !validSessionId(provider, parentId))
          return json(res, 400, { error: 'Choose a valid parent session.' })
        if (input.name !== undefined && !validName(input.name)) return json(res, 400, { error: nameError })
        const name = input.name?.trim() || undefined
        // No await between lookup and insertion. Replays only observe the original launch, even after exit.
        const existing = launches.newSessionStatus(requestId)
        if (existing) {
          if (
            existing.provider !== provider ||
            existing.directory !== directory ||
            existing.name !== name ||
            existing.parentId !== parentId
          )
            return json(res, 409, { error: 'This request already belongs to another launch.' })
          return json(res, 200, existing)
        }
        const parent = fork ? catalog.find(provider, parentId) : undefined
        if (fork && deleting.has(provider + '/' + parentId)) return json(res, 409, inProgress)
        if (fork && !parent) return json(res, 404, { error: 'Parent session unavailable. Refresh the list.' })
        if (!directoryExists(directory))
          return json(res, 400, { error: 'Choose an existing absolute WSL directory.' })
        const cli = services.cli(provider)
        const title = providerNames[provider]
        const target: NewTarget = {
          mode: 'new',
          cwd: directory,
          cli,
          title: name ?? (parent ? 'Fork of ' + (parent.alias ?? parent.title) : title),
          folder: basename(catalog.projectFor(directory)) || undefined,
          name,
          requestId,
          fork: parent ? { parentId: parent.id, transcriptPath: parent.transcriptPath } : undefined,
          ...(provider === 'claude' ? { provider, sessionId: randomUUID() } : { provider })
        }
        const token = launches.newSession(target)
        try {
          services.launch(target, token)
        } catch (err) {
          launches.launchFailed(token, String(err))
        }
        return json(res, 202, launches.newSessionStatus(requestId))
      }
      if (
        !input ||
        !isProvider(input.provider) ||
        !validSessionId(input.provider, input.id) ||
        (!rename && !remove && !scope && !actions.has(input.action ?? 'open'))
      )
        return json(res, 400, { error: 'Invalid session or action' })
      const key = input.provider + '/' + input.id
      if (remove || scope) {
        if (!services.canDelete) return json(res, 403, { error: 'Deletion is disabled in read-only mode.' })
        if (remove && (input.confirm !== true || typeof input.revision !== 'string'))
          return json(res, 400, { error: 'Confirm deletion of the selected session.' })
        if (deleting.has(key)) return json(res, 409, inProgress)
        await catalog.refresh()
      }
      if (deleting.has(key)) return json(res, 409, inProgress)
      const session = catalog.find(input.provider, input.id)
      if (!session) return json(res, 404, { error: 'Session unavailable. Refresh the list.' })
      if (remove || scope) {
        // opencode also deletes the session's subagents, including hidden ones, so each must be idle too.
        let children: string[]
        try {
          children = catalog.deletedWith(session)
        } catch (e) {
          return json(res, 409, {
            error:
              'Delete is blocked because the sessions it would remove could not be checked. ' +
              (e instanceof Error ? e.message : String(e))
          })
        }
        const revision = deleteRevision(session, children)
        if (scope) {
          const value: DeleteScope = {
            title: session.alias ?? session.title,
            members: children.map((id) => {
              const member = catalog.find(session.provider, id)
              return { id, title: member && (member.alias ?? member.title) }
            }),
            revision
          }
          return json(res, 200, value)
        }
        // The confirmation named these sessions. Another subagent since then is a change too.
        if (input.revision !== revision)
          return json(res, 409, { error: 'The session changed. Review it and confirm deletion again.' })
        const blocked = launches.deletionBlockReason(identity(session))
        if (blocked) return json(res, 409, { error: blocked })
        const keys = [key, ...children.map((id) => session.provider + '/' + id)]
        if (keys.some((k) => deleting.has(k))) return json(res, 409, inProgress)
        for (const id of children) {
          const reason = launches.deletionBlockReason({ ...identity(session), sessionId: id })
          if (reason) return json(res, 409, { error: 'Subagent session ' + id + ' is in use. ' + reason })
        }
        // Hold every affected session, so none can open between these checks and the deletion.
        for (const k of keys) deleting.add(k)
        let deletion: Deletion
        try {
          // The catalog settles every affected row, even after a provider failure, before the locks are released.
          deletion = await catalog.deleteSession(
            session,
            session.provider === 'claude' ? undefined : services.cli(session.provider),
            children
          )
        } finally {
          for (const k of keys) deleting.delete(k)
        }
        // Only a selected session read back as removed is deleted. The provider's own error comes first.
        const { results, error } = deletion
        const provider = providerNames[session.provider]
        const root = results[session.id]
        const failure =
          error ??
          (root === 'present'
            ? provider + ' did not delete the session.'
            : root !== 'removed'
              ? 'Could not confirm that ' + provider + ' deleted the session. Refresh the list.'
              : undefined)
        if (failure !== undefined) return json(res, 400, { error: failure, results })
        return json(res, 200, { deleted: true, results })
      }
      if (rename) {
        if (!services.canRename) return json(res, 403, { error: 'Renaming is disabled in read-only mode.' })
        if (!validName(input.alias)) return json(res, 400, { error: nameError })
        const alias = input.alias.trim()
        catalog.setAlias(session, alias)
        return json(res, 200, { alias: alias || null })
      }
      if (!services.canLaunch)
        return json(res, 409, { error: 'Terminal launching is unavailable in this dashboard.' })
      const target = identity(session)
      const action: Action = input.action ?? 'open'
      if (action !== 'release') {
        if (
          input.replacementDirectory !== undefined &&
          (input.originalDirectory !== session.cwd || directoryExists(session.cwd))
        )
          return json(res, 409, {
            error: 'The original working directory has changed. Refresh and open the session again.'
          })
        if (!directoryExists(target.cwd)) {
          const suggested = [session.replacementDirectory, session.project].find(directoryExists)
          if (input.replacementDirectory !== undefined) {
            if (!directoryExists(input.replacementDirectory))
              return json(res, 400, { error: 'Choose an existing absolute WSL directory.' })
            target.cwd = input.replacementDirectory
          } else if (suggested && input.confirmDirectory === suggested) target.cwd = suggested
          else
            return json(res, 409, {
              chooseDirectory: true,
              confirmDirectory: suggested,
              error: 'Choose a replacement directory. The session will use the checkout in that directory.'
            })
          if (session.provider === 'claude') target.transcriptPath = session.transcriptPath
        }
        target.cli = services.cli(session.provider)
      }
      const result = launches.request(target, action, input.attemptId)
      if (result.token) {
        try {
          if (
            action !== 'release' &&
            input.replacementDirectory === target.cwd &&
            input.rememberDirectory === true
          )
            catalog.rememberDirectory(session, target.cwd)
          services.launch(target, result.token)
        } catch (e) {
          launches.launchFailed(result.token, String(e))
          throw e
        }
      }
      const status = launches.status(target)
      json(res, result.reason ? 409 : 200, {
        state: status.state,
        attemptId: status.id,
        error: result.reason ?? status.error
      })
    } catch (e) {
      json(res, 400, { error: e instanceof Error ? e.message : String(e) })
    }
  }
}
