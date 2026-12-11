import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { opencodeId } from '../../../shared/model.ts'

const listening = /^opencode server listening on (http:\/\/127\.0\.0\.1:\d+)\s*$/

async function stop(server: ChildProcess) {
  if (server.exitCode !== null || server.signalCode !== null || !server.pid) return
  const closed = once(server, 'close').catch(() => {})
  // The server leads its own process group, which also holds any MCP or LSP children it started.
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-server.pid!, name)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
    }
  }
  signal('SIGTERM')
  const timer = setTimeout(() => signal('SIGKILL'), 5000)
  await closed
  clearTimeout(timer)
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
  const username = 'sheshions'
  const password = randomBytes(24).toString('base64url')
  const deadline = AbortSignal.timeout(20_000)
  const server = spawn(cli, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd,
    env: { ...env, OPENCODE_SERVER_USERNAME: username, OPENCODE_SERVER_PASSWORD: password },
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  const lines = createInterface({ input: server.stdout! })
  try {
    const base = await new Promise<string>((ready, fail) => {
      const timeout = () => fail(Error('opencode timed out while preparing the session.'))
      deadline.addEventListener('abort', timeout, { once: true })
      server.on('error', fail)
      lines.on('line', (line) => {
        const match = listening.exec(line)
        if (match) ready(match[1])
      })
      lines.once('close', () => fail(Error('opencode exited before its server started.')))
    })
    const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64')
    async function call(method: string, path: string, body: object) {
      const url = new URL(path, base)
      url.searchParams.set('directory', cwd)
      const response = await fetch(url, {
        method,
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: deadline
      })
      const text = await response.text()
      let value: { id?: unknown; data?: { message?: unknown }; message?: unknown } | undefined
      try {
        value = JSON.parse(text)
      } catch {
        /* reported below */
      }
      if (!response.ok) {
        const reason = value?.data?.message ?? value?.message ?? response.status
        throw Error('opencode ' + method + ' ' + url.pathname + ': ' + reason)
      }
      return value
    }
    const parent = options.parentId
    const session = parent
      ? await call('POST', '/session/' + encodeURIComponent(parent) + '/fork', {})
      : await call('POST', '/session', options.name ? { title: options.name } : {})
    const id = session?.id
    if (typeof id !== 'string' || !opencodeId.test(id) || id === parent)
      throw Error('opencode returned an invalid session ID.')
    await reserve(id)
    if (parent && options.name) await call('PATCH', '/session/' + id, { title: options.name })
    return id
  } finally {
    lines.close()
    await stop(server)
  }
}
