import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { opencodeId } from '../../../shared/model.ts'
import { groupAlive } from './group.ts'

// opencode 1 prints "opencode server listening on <url>" and serves its API at the root. opencode 2 prints
// "server listening on <url>", serves the API under /api and wraps each result in data.
const listening = /^(opencode )?server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

// The server leads its own process group so that stopping the group also stops its MCP or LSP helpers.
// That puts it outside the tab's session, so a closed tab or Ctrl+C ends the shim and not the server. sh
// starts a watchdog in the group on a pipe whose other end only the shim holds, then becomes the server,
// so server.pid is opencode's and leads the group. Only the server holds the pipe it announces its address
// on. When the pipe to the watchdog closes, whether stop() closed it or the shim exited, the watchdog stops
// the group.
const watchdog = fileURLToPath(new URL('watchdog.ts', import.meta.url))
const start = '"$1" "$2" <&3 3<&- >/dev/null 2>&1 &\nshift 2\nexec "$@" 3<&-'

async function stop(server: ChildProcess) {
  const pid = server.pid
  const running = () => server.exitCode === null && server.signalCode === null
  // The watchdog sends SIGTERM and later SIGKILL. Signalling the group here is only a fallback for a
  // watchdog that never ran: a SIGTERM could reach it before it ignores SIGTERM.
  server.stdio[3]?.destroy()
  // Wait for the group rather than the pipe: a helper that left the group can hold the pipe open.
  if (pid && (running() || groupAlive(pid))) {
    const kill = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        /* the group is gone, or the check below reports what remains */
      }
    }, 7000)
    const limit = Date.now() + 10_000
    while ((running() || groupAlive(pid)) && Date.now() < limit) await delay(20)
    clearTimeout(kill)
  }
  server.stdout?.destroy()
  if (pid && (running() || groupAlive(pid)))
    throw Error('opencode serve did not stop after preparing the session.')
}

// A short-lived headless server creates or forks the session, so the dashboard reserves the exact ID
// before the TUI opens it. The TUI's own --fork never reports the child it creates.
export async function prepareSession(
  cli: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { name?: string; parentId?: string },
  reserve: (id: string) => Promise<void>
): Promise<string> {
  // opencode 1 takes the username from OPENCODE_SERVER_USERNAME. opencode 2 ignores it and expects this one.
  const username = 'opencode'
  const password = randomBytes(24).toString('base64url')
  const deadline = AbortSignal.timeout(20_000)
  const serve = [cli, 'serve', '--hostname', '127.0.0.1', '--port', '0']
  const server = spawn('/bin/sh', ['-c', start, 'sh', process.execPath, watchdog, ...serve], {
    cwd,
    env: { ...env, OPENCODE_SERVER_USERNAME: username, OPENCODE_SERVER_PASSWORD: password },
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore', 'pipe']
  })
  const lines = createInterface({ input: server.stdout! })
  let created: string | undefined
  let failure: { error: unknown } | undefined
  try {
    const { base, api } = await new Promise<{ base: string; api: string }>((ready, fail) => {
      const timeout = () => fail(Error('opencode timed out while preparing the session.'))
      deadline.addEventListener('abort', timeout, { once: true })
      server.on('error', fail)
      lines.on('line', (line) => {
        const match = listening.exec(line)
        if (match) ready({ base: match[2], api: match[1] ? '' : '/api' })
      })
      lines.once('close', () => fail(Error('opencode exited before its server started.')))
    })
    const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
    async function call(method: string, path: string, body: object) {
      const url = new URL(api + path, base)
      url.searchParams.set('directory', cwd)
      const response = await fetch(url, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: deadline
      })
      const text = await response.text()
      let value: { id?: unknown; data?: { id?: unknown; message?: unknown }; message?: unknown } | undefined
      try {
        value = JSON.parse(text)
      } catch {
        /* reported below */
      }
      if (!response.ok) {
        const reason = value?.data?.message ?? value?.message ?? response.status
        throw Error('opencode ' + method + ' ' + url.pathname + ': ' + reason)
      }
      return api ? value?.data : value
    }
    const parent = options.parentId
    const session = parent
      ? await call('POST', '/session/' + encodeURIComponent(parent) + '/fork', {})
      : await call('POST', '/session', {
          ...(options.name ? { title: options.name } : {}),
          ...(api ? { location: { directory: cwd } } : {})
        })
    const id = session?.id
    if (typeof id !== 'string' || !opencodeId.test(id) || id === parent)
      throw Error('opencode returned an invalid session ID.')
    created = id
    try {
      await reserve(id)
    } catch (e) {
      throw Error('Reserving the session failed. ' + message(e))
    }
    try {
      if (parent && options.name) await call('PATCH', '/session/' + id, { title: options.name })
    } catch (e) {
      throw Error('Naming the fork failed. ' + message(e))
    }
  } catch (error) {
    failure = { error }
  }
  lines.close()
  try {
    await stop(server)
  } catch (error) {
    failure ??= { error }
  }
  if (!failure && created) return created
  // A dashboard acknowledgement can be lost after it recorded the ID, so keep the session rather than delete it.
  if (created)
    throw Error(
      message(failure?.error) +
        ' opencode kept the new ' +
        (options.parentId ? 'fork ' : 'session ') +
        created +
        '. Open, rename or delete it from the dashboard.'
    )
  throw failure?.error
}
