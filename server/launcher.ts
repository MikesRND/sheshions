import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { request } from 'node:http'
import { basename, resolve } from 'node:path'
import type { LaunchTarget, ShimRequest } from './launches.ts'
import { identify } from './providers/claude/live.ts'
import { prepareThread } from './providers/codex/create.ts'

export function pathFingerprint(env = process.env) {
  return createHash('sha256')
    .update(env.PATH ?? '')
    .digest('hex')
}

// Send the server's CLI settings in the private grant, including on retries of old saved targets.
export function targetForShim(target: LaunchTarget, env = process.env) {
  return {
    ...target,
    shellPath: env.PATH,
    codexHome: target.provider === 'codex' && env.CODEX_HOME ? resolve(env.CODEX_HOME) : undefined,
    claudeConfigDir:
      target.provider === 'claude' && env.CLAUDE_CONFIG_DIR ? resolve(env.CLAUDE_CONFIG_DIR) : undefined
  }
}

export function environmentForCli(target: ReturnType<typeof targetForShim>, tab = process.env) {
  const env = { ...tab }
  if (target.shellPath !== undefined) env.PATH = target.shellPath
  if (target.provider === 'claude') {
    if (target.claudeConfigDir) env.CLAUDE_CONFIG_DIR = target.claudeConfigDir
    else delete env.CLAUDE_CONFIG_DIR
  } else {
    if (target.codexHome) env.CODEX_HOME = target.codexHome
    else delete env.CODEX_HOME
  }
  return env
}

const tabText = (text: string, max: number) =>
  text
    .replace(/[^a-zA-Z0-9._-]+/g, ' ')
    .trim()
    .replace(/^-+/, '')
    .trim()
    .slice(0, max)
    .trim()

// Clean each part before adding the colon. Cleaning removes colons, so the separator stays unambiguous.
function tabTitle(target: LaunchTarget) {
  const folder = tabText(target.folder || basename(target.cwd), 24)
  const topic = tabText(target.title, 64) || target.provider
  return folder ? folder + ':' + topic : topic
}

export function terminalArgs(
  target: LaunchTarget,
  token: string,
  distro: string,
  node: string,
  shim: string
) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(distro) ||
    !/^[a-f0-9-]{36}$/.test(token) ||
    ![node, shim].every((p) => /^\/[a-zA-Z0-9/._+ -]+$/.test(p))
  )
    throw new Error('Invalid WSL launcher argument')
  const titleId = target.mode === 'new' ? (target.sessionId ?? target.requestId) : target.sessionId
  if (!/^[a-fA-F0-9-]{36}$/.test(titleId)) throw new Error('Invalid launch title ID')
  const title = tabTitle(target) + ' ' + titleId.slice(-8)
  return [
    '-w',
    '0',
    'new-tab',
    '--title',
    title,
    '--suppressApplicationTitle',
    'wsl.exe',
    '-d',
    distro,
    '--cd',
    '~',
    '--exec',
    node,
    shim,
    '--shim',
    token
  ]
}

async function send(
  socketPath: string,
  body: ShimRequest
): Promise<{ granted: boolean; target?: ReturnType<typeof targetForShim> }> {
  return await new Promise((ok, fail) => {
    const req = request(
      { socketPath, method: 'POST', path: '/report', signal: AbortSignal.timeout(3500) },
      (res) => {
        let raw = ''
        res.setEncoding('utf8').on('data', (chunk) => {
          raw += chunk
        })
        res.on('error', fail)
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) throw new Error('Launch server returned ' + res.statusCode)
            ok(JSON.parse(raw))
          } catch (err) {
            fail(err)
          }
        })
      }
    )
    req.on('error', fail)
    req.end(JSON.stringify(body))
  })
}

function cliArgs(target: LaunchTarget) {
  if (target.mode === 'new') {
    if (target.provider === 'claude') {
      const args = ['--session-id', target.sessionId]
      if (target.fork)
        args.push('--resume', target.fork.transcriptPath ?? target.fork.parentId, '--fork-session')
      if (target.name) args.push('--name=' + target.name)
      return args
    }
    if (!target.sessionId) {
      if (target.fork) throw Error('Codex did not reserve a child thread.')
      return ['-C', target.cwd]
    }
    return ['resume', target.sessionId, '-C', target.cwd]
  }
  return target.provider === 'claude'
    ? ['--resume', target.transcriptPath ?? target.sessionId]
    : ['resume', target.sessionId, '-C', target.cwd]
}

export async function runShim(socket: string, token: string, transport = send) {
  const owner = identify(process.pid)
  if (!owner) throw new Error('Cannot identify the launch process')
  const common = { token, owner, claim: randomUUID() }
  const report = (event: ShimRequest['event'], extra: Partial<ShimRequest> = {}) => {
    const body = { ...common, event, ...extra }
    return transport(socket, body).catch(() => transport(socket, body))
  }
  const grant = await report('claim').catch(() => {
    throw new Error('Launch server unreachable. This tab did not start a CLI.')
  })
  if (!grant.granted || !grant.target) throw new Error('Launch refused. Return to the dashboard.')
  const target = grant.target
  const env = environmentForCli(target)
  let child: ReturnType<typeof spawn>
  try {
    if (
      target.mode === 'new' &&
      target.provider === 'codex' &&
      (target.name || target.fork) &&
      !target.sessionId
    ) {
      target.sessionId = await prepareThread(
        target.cli,
        target.cwd,
        env,
        { name: target.name, parentId: target.fork?.parentId },
        async (sessionId) => {
          if (!(await report('bind', { sessionId })).granted)
            throw Error('The dashboard could not reserve this Codex thread.')
        }
      )
      if (!(await report('ready')).granted)
        throw Error('The Codex thread could not be opened. Check the dashboard.')
    }
    child = spawn(target.cli, cliArgs(target), { cwd: target.cwd, stdio: 'inherit', env })
  } catch (error) {
    await report('failed', { error: String(error) })
    throw error
  }
  // Install both handlers before yielding. A CLI may fail or exit immediately.
  const finished = new Promise<{ code: number; error?: Error; signal?: NodeJS.Signals | null }>((done) => {
    child.once('error', (error) => done({ code: 1, error }))
    child.once('exit', (code, signal) => done({ code: code ?? 1, signal }))
  })
  const identity = child.pid ? identify(child.pid) : null
  const evidence: Partial<ShimRequest> = {}
  if (identity) {
    evidence.child = identity
    evidence.pathFingerprint = pathFingerprint(env)
    try {
      evidence.direct = realpathSync('/proc/' + identity.pid + '/exe') === realpathSync(target.cli)
    } catch {
      /* child exited */
    }
    await report('started', evidence).catch((e) => console.error('Start report:', e.message))
  }
  const result = await finished
  const forkExit =
    target.mode === 'new' && target.fork && !result.signal && result.code !== 0
      ? 'The fork CLI exited with status ' + result.code + '.'
      : undefined
  await report(result.error ? 'failed' : 'exit', {
    ...evidence,
    error: result.error?.message ?? forkExit
  }).catch((e) => console.error('Exit report:', e.message))
  if (result.error) throw result.error
  process.exitCode = result.code
}
