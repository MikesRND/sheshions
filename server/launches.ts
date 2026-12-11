import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { type Presence, type Provider, validSessionId } from '../shared/model.ts'
import type { ProcessId, SessionPresence } from './providers/claude/live.ts'
import { bootId, isAlive, registeredSession, registrations } from './providers/claude/live.ts'
import { visibleWriter, writerHoldsLock } from './providers/codex/live.ts'
import { opencodePresence } from './providers/opencode/live.ts'

type Destination = {
  provider: Provider
  cwd: string
  cli: string
  title: string
  // The dashboard project's folder name, shown before the title in the terminal tab.
  folder?: string
}
export type Target = Destination & {
  mode?: 'resume'
  sessionId: string
  transcriptPath?: string
}
export type NewTarget = Destination & {
  mode: 'new'
  requestId: string
  name?: string
  fork?: { parentId: string; transcriptPath?: string }
} & (
    | { provider: 'claude'; sessionId: string }
    | { provider: 'codex'; sessionId?: string }
    | { provider: 'opencode'; sessionId?: string }
  )
export type LaunchTarget = Target | NewTarget
// The shim creates a Codex thread when it is named or forked, and every opencode session, before the
// interactive CLI opens it. opencode keeps no lock, so its TUI must name the session for Running to see it.
export function prepared(target: LaunchTarget) {
  if (target.mode !== 'new' || target.provider === 'claude') return false
  return target.provider === 'opencode' || !!(target.name || target.fork)
}
export type Action = 'open' | 'retry' | 'release'
type State = 'pending' | 'claimed' | 'started' | 'uncertain' | 'ended' | 'superseded'
const activeAttemptFilter = "json_extract(record, '$.state') IN ('claimed', 'started')"
type Attempt = {
  id: string
  token: string
  target: LaunchTarget
  state: State
  boot?: string
  owner?: ProcessId
  claim?: string
  child?: ProcessId
  registered?: boolean
  direct?: boolean
  error?: string
  pathFingerprint?: string
}
export type ShimRequest = {
  event: 'claim' | 'bind' | 'ready' | 'started' | 'failed' | 'exit'
  token: string
  claim: string
  owner: ProcessId
  child?: ProcessId
  direct?: boolean
  error?: string
  sessionId?: string
  pathFingerprint?: string
}
export type Observation = {
  alive: (id: ProcessId) => boolean
  registered: (id: ProcessId) => string | undefined
  presence: (sessionId: string) => SessionPresence | Presence
  codexPresence: (sessionId: string, purpose: 'status' | 'launch') => SessionPresence
  opencodePresence: (sessionId: string) => SessionPresence
  boot: string
}

export function observeSessions({ claude, codex }: { claude: string; codex?: string }): Observation {
  return {
    alive: isAlive,
    registered: (id) => registeredSession(claude, id),
    presence: (id) => registrations(claude, id).get(id) ?? 'absent',
    boot: bootId,
    codexPresence: (id, purpose) => {
      if (!codex) return 'unknown'
      try {
        const held = purpose === 'launch' ? writerHoldsLock(codex, id) : visibleWriter(codex, id)
        return held ? 'running' : 'absent'
      } catch {
        return 'unknown'
      }
    },
    opencodePresence: (id) => opencodePresence(id)
  }
}

export class Launches {
  db: DatabaseSync
  observe: Observation
  constructor(path: string, observe: Observation) {
    this.observe = observe
    this.db = new DatabaseSync(path)
    this.db.exec(`CREATE TABLE IF NOT EXISTS launches (
      seq INTEGER PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE, record TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS launches_session ON launches(provider, session_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS launches_new_request ON launches(json_extract(record, '$.target.requestId'))
      WHERE json_extract(record, '$.target.requestId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS launches_active ON launches(seq) WHERE ${activeAttemptFilter}`)
  }

  private save(a: Attempt) {
    this.db.prepare('UPDATE launches SET record=? WHERE token=?').run(JSON.stringify(a), a.token)
    return a
  }
  private reconcile(a: Attempt) {
    const boot = a.owner?.boot ?? a.boot
    if (boot && boot !== this.observe.boot && a.state !== 'ended' && a.state !== 'superseded') {
      a.state = 'ended'
      return this.save(a)
    }
    if (a.state === 'claimed' && a.owner && !this.observe.alive(a.owner)) {
      // The child may have started just before the owner lost its acknowledgement.
      a.state = a.target.provider === 'claude' ? 'uncertain' : 'ended'
      this.save(a)
    } else if (a.state === 'started' && a.child && a.owner) {
      if (a.target.provider === 'opencode') {
        // The TUI names its session in its arguments, so the dashboard's own child is the evidence.
        if (!this.observe.alive(a.owner) || !this.observe.alive(a.child)) a.state = 'ended'
        else if (a.target.sessionId && !a.registered) a.registered = true
        else return a
      } else if (a.target.provider === 'codex') {
        if (!this.observe.alive(a.owner)) a.state = 'ended'
        else if (a.target.sessionId) {
          const presence = this.observe.codexPresence(a.target.sessionId, 'status')
          if (presence === 'running' && !a.registered) a.registered = true
          else if (presence === 'absent' && a.registered) a.state = 'ended'
          else return a
        } else return a // A fresh Codex thread gets its ID from Codex.
      } else if (this.observe.alive(a.child)) {
        const session = this.observe.registered(a.child)
        if (session === a.target.sessionId && !a.registered) a.registered = true
        else if (a.registered && session && session !== a.target.sessionId) a.state = 'ended'
        else return a
      } else {
        a.state = a.registered || a.direct ? 'ended' : 'uncertain'
      }
      this.save(a)
    }
    return a
  }
  private latest(target: Target): Attempt | undefined {
    const row = this.db
      .prepare('SELECT record FROM launches WHERE provider=? AND session_id=? ORDER BY seq DESC LIMIT 1')
      .get(target.provider, target.sessionId)
    if (row) return this.reconcile(JSON.parse(String(row.record)))
  }
  refreshActive() {
    const rows = this.db.prepare('SELECT record FROM launches WHERE ' + activeAttemptFilter).all()
    for (const row of rows) this.reconcile(JSON.parse(String(row.record)))
  }
  deletionBlockReason(target: Target) {
    const attempt = this.latest(target)
    if (attempt && !['ended', 'superseded'].includes(attempt.state))
      return 'This session has an active launch reservation. Finish the launch or close the session first.'
    const forks = this.db
      .prepare(`SELECT record FROM launches WHERE provider=?
      AND json_extract(record, '$.target.fork.parentId')=?
      AND json_extract(record, '$.state') IN ('pending', 'claimed', 'started')`)
      .all(target.provider, target.sessionId)
    for (const row of forks) {
      const fork = this.reconcile(JSON.parse(String(row.record)))
      if (
        fork.state === 'pending' ||
        fork.state === 'claimed' ||
        (fork.state === 'started' && !fork.registered)
      )
        return 'A fork is starting from this session. Wait for it to finish starting.'
    }
    return this.blockReason(target, 'Delete')
  }
  status(target: Target) {
    const a = this.latest(target)
    return {
      id: a?.id,
      state: a?.state ?? ('none' as const),
      child: a?.child?.pid,
      registered: a?.registered ?? false,
      error: a?.error,
      pathFingerprint: a?.pathFingerprint,
      count: Number(
        this.db
          .prepare('SELECT count(*) AS n FROM launches WHERE provider=? AND session_id=?')
          .get(target.provider, target.sessionId)!.n
      )
    }
  }
  // Synchronous under one server. Commit the reservation before calling Windows Terminal.
  request(target: Target, action: Action = 'open', expected?: string): { token?: string; reason?: string } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.reserve(target, action, expected)
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  private reserve(target: Target, action: Action, expected?: string) {
    const a = this.latest(target)
    if (action === 'release') {
      if (a && a.id === expected && a.state === 'uncertain') {
        a.state = 'ended'
        this.save(a)
      }
      return {}
    }
    if (action === 'retry' && (!a || a.id !== expected || a.state !== 'pending')) return {}
    if (action === 'open' && a?.state === 'started') {
      if (target.provider === 'opencode') return { reason: 'opencode is already open' }
      if (target.provider === 'codex')
        return {
          reason: a.registered
            ? 'Codex is already open'
            : 'A dashboard tab has already started for this Codex session.'
        }
      return {
        reason: a.registered
          ? 'Claude is already open'
          : 'Claude has started. Waiting for session registration.'
      }
    }
    const reason = this.blockReason(target)
    if (reason) return { reason }
    if (action === 'open' && a && a.state !== 'ended') return {}
    if (action === 'retry' && a) {
      a.state = 'superseded'
      this.save(a)
    }
    return { token: this.insert(target, target.sessionId) }
  }
  newSession(target: NewTarget) {
    return this.insert(target, target.sessionId ?? 'new:' + target.requestId)
  }
  newSessionStatus(requestId: string) {
    const row = this.db
      .prepare("SELECT record FROM launches WHERE json_extract(record, '$.target.requestId')=?")
      .get(requestId)
    if (!row) return
    const a = this.reconcile(JSON.parse(String(row.record)))
    return {
      state: a.state,
      error: a.error,
      directory: a.target.cwd,
      provider: a.target.provider,
      name: a.target.mode === 'new' ? a.target.name : undefined,
      parentId: a.target.mode === 'new' ? a.target.fork?.parentId : undefined,
      sessionId: a.target.sessionId
    }
  }
  private insert(target: LaunchTarget, key: string) {
    const next: Attempt = {
      id: randomUUID(),
      token: randomUUID(),
      state: 'pending',
      target,
      boot: this.observe.boot
    }
    this.db
      .prepare('INSERT INTO launches(provider,session_id,token,record) VALUES (?,?,?,?)')
      .run(target.provider, key, next.token, JSON.stringify(next))
    return next.token
  }
  private blockReason(target: LaunchTarget, action = 'Open') {
    if (target.provider === 'opencode') {
      if (!target.sessionId) return
      const presence = this.observe.opencodePresence(target.sessionId)
      if (presence === 'running') return 'opencode is already open'
      if (presence === 'unknown')
        return action + ' is blocked because running opencode processes could not be checked.'
      return
    }
    if (target.provider === 'codex') {
      if (!target.sessionId) return
      const presence = this.observe.codexPresence(target.sessionId, 'launch')
      if (presence === 'running') return 'Codex is already open'
      if (presence === 'unknown')
        return action + ' is blocked because the Codex writer lock could not be checked.'
      return
    }
    const result = this.observe.presence(target.sessionId)
    const presence = typeof result === 'string' ? result : result.state
    if (presence === 'running') return 'Claude is already open'
    if (presence === 'unknown') {
      if (typeof result === 'string')
        return action + ' is blocked while Claude has a registration in another process namespace.'
      return result.evidence
        .map(
          (e) =>
            action +
            ' is blocked by a registration from ' +
            e.scope +
            '. ' +
            e.path +
            ' (modified ' +
            new Date(e.modifiedAt).toISOString() +
            ')'
        )
        .join('\n')
    }
  }
  launchFailed(token: string, error: string) {
    const a = this.byToken(token)
    if (a?.state === 'pending') {
      a.state = 'ended'
      a.error = error
      this.save(a)
    }
  }
  private byToken(token: string): Attempt | undefined {
    const row = this.db.prepare('SELECT record FROM launches WHERE token=?').get(token)
    if (row) return JSON.parse(String(row.record))
  }
  report(req: ShimRequest): { granted: boolean; target?: LaunchTarget } {
    const a = this.byToken(req.token)
    if (!a || !req.claim || !req.owner || !this.observe.alive(req.owner)) return { granted: false }
    if (a.state === 'pending' && req.event === 'claim') {
      if (this.reconcile(a).state !== 'pending') return { granted: false }
      a.state = 'claimed'
      a.owner = req.owner
      a.claim = req.claim
    }
    if (
      !['claimed', 'started'].includes(a.state) ||
      a.claim !== req.claim ||
      a.owner?.pid !== req.owner.pid ||
      a.owner.start !== req.owner.start ||
      a.owner.boot !== req.owner.boot
    ) {
      return { granted: false }
    }
    if (req.event === 'bind') {
      const target = a.target
      if (
        a.state !== 'claimed' ||
        target.mode !== 'new' ||
        !prepared(target) ||
        !validSessionId(target.provider, req.sessionId) ||
        req.sessionId === target.fork?.parentId
      )
        return { granted: false }
      if (target.sessionId) return { granted: target.sessionId === req.sessionId }
      target.sessionId = req.sessionId
      // Keep the exact child reserved across the handoff to the interactive CLI.
      this.db
        .prepare('UPDATE launches SET session_id=?, record=? WHERE token=?')
        .run(req.sessionId, JSON.stringify(a), a.token)
      return { granted: true }
    }
    const preparing = prepared(a.target)
    if (req.event === 'ready' && (!preparing || !a.target.sessionId || a.state !== 'claimed'))
      return { granted: false }
    if (req.event === 'claim' || req.event === 'ready') {
      if (a.state === 'claimed') {
        // The preparer's own writer lock is expected until it reports ready.
        const reason = preparing && req.event === 'claim' ? undefined : this.blockReason(a.target)
        if (reason) {
          a.state = 'ended'
          a.error = reason
          this.save(a)
          return { granted: false }
        }
        this.save(a)
      }
      return { granted: true, target: a.target }
    }
    if (!['started', 'exit', 'failed'].includes(req.event)) return { granted: false }
    // Exit can be the first delivered report about this child after an interrupted start report.
    if (req.child && a.state === 'claimed') {
      a.child = req.child
      a.direct = req.direct === true
      a.state = 'started'
      a.pathFingerprint = req.pathFingerprint
      if (req.event === 'started') {
        this.save(a)
        this.reconcile(a)
        if (a.state === 'started' && !a.registered) {
          setTimeout(() => {
            if (!this.db.isOpen) return
            try {
              const current = this.byToken(req.token)
              if (current?.state === 'started') this.reconcile(current)
            } catch (error) {
              console.error('Session presence check failed', error)
            }
          }, 1500).unref()
        }
        return { granted: true }
      }
    }
    if (req.event === 'started') return { granted: a.state === 'started' }
    if (a.state === 'started' && a.child && a.target.provider === 'claude') {
      this.reconcile(a)
    } else if (req.event === 'exit' && a.state === 'claimed' && a.target.provider === 'claude') {
      a.state = 'uncertain'
    } else a.state = 'ended'
    if (req.error) a.error = req.error
    this.save(a)
    return { granted: true }
  }
}
