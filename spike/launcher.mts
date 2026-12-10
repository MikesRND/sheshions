import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { duplexPair } from 'node:stream'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import WebSocket from 'ws'

const run = promisify(execFile)
const script = fileURLToPath(import.meta.url)
const page = new URL('./launcher.html', import.meta.url)
type Thread = { id: string; cwd: string; forkedFromId: string | null }
type Target = { id: string; cwd: string; title: string; cli: string }

async function codexPath() {
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const path = resolve(dir, 'codex')
    try {
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      return path
    } catch {}
  }
  throw new Error('Could not find codex on PATH')
}

async function exchange(
  messages: AsyncIterable<string | Buffer>,
  write: (data: string) => void,
  method: string,
  params: object
): Promise<Thread> {
  const send = (message: object) => write(JSON.stringify(message))
  send({
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'sheshions-launch-spike', version: '1' },
      capabilities: { experimentalApi: true }
    }
  })
  for await (const message of messages) {
    const reply = JSON.parse(message.toString())
    if (reply.error) throw new Error(reply.error.message)
    if (reply.id === 1) {
      send({ method: 'initialized' })
      send({ id: 2, method, params })
    }
    if (reply.id === 2) return reply.result.thread
  }
  throw new Error('Codex disconnected before replying')
}

async function threadRpc(
  cli: string,
  cwd: string,
  isolatedStore: string | undefined,
  method: string,
  params: object
): Promise<Thread> {
  if (!isolatedStore) {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const socket = join(home, 'app-server-control', 'app-server-control.sock')
    const ws = new WebSocket('ws+unix://' + socket + ':/', { handshakeTimeout: 5000 })
    try {
      await once(ws, 'open')
      const events = on(ws, 'message', { close: ['close'], signal: AbortSignal.timeout(15000) })
      async function* messages() {
        for await (const [frame] of events) yield frame
      }
      return await exchange(messages(), (data) => ws.send(data), method, params)
    } finally {
      ws.close()
    }
  }
  const proc = spawn(cli, ['app-server', '--stdio'], {
    cwd,
    env: { PATH: process.env.PATH, CODEX_HOME: isolatedStore },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let diagnostic = ''
  proc.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-2000)
  })
  const closed = new Promise<void>((done) => proc.once('close', () => done()))
  let spawnError: Error | undefined
  proc.on('error', (error) => {
    spawnError = error
  })
  proc.stdin.on('error', (error) => {
    spawnError = error
  })
  const lines = createInterface({ input: proc.stdout })
  const timer = setTimeout(() => proc.kill('SIGKILL'), 15000)
  try {
    return await exchange(lines, (data) => proc.stdin.write(data + '\n'), method, params)
  } catch (error) {
    if (spawnError) throw spawnError
    if (diagnostic && proc.exitCode) throw new Error(diagnostic.trim())
    throw error
  } finally {
    lines.close()
    proc.stdin.end()
    await closed
    clearTimeout(timer)
  }
}

async function makeFork(dir: string, isolatedStore?: string): Promise<Target> {
  const cli = await codexPath()
  const { stdout: version } = await run(cli, ['--version'])
  const cwd = join(dir, 'project with spaces')
  await mkdir(cwd)
  const parent = randomUUID()
  const timestamp = new Date().toISOString()
  const path = join(dir, 'rollout-' + timestamp.slice(0, 19).replaceAll(':', '-') + '-' + parent + '.jsonl')
  const message = 'Sheshions terminal spike fixture ' + parent.slice(-8)
  const rows = [
    [
      'session_meta',
      {
        id: parent,
        session_id: parent,
        timestamp,
        cwd,
        originator: 'codex_cli_rs',
        cli_version: version.trim().replace(/^codex-cli\s+/, ''),
        source: 'cli',
        thread_source: 'user',
        model_provider: 'openai',
        base_instructions: { text: 'Launch test fixture.' }
      }
    ],
    ['event_msg', { type: 'user_message', message, images: [], local_images: [], text_elements: [] }],
    ['response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] }]
  ]
  await writeFile(
    path,
    rows.map(([type, payload], ordinal) => JSON.stringify({ timestamp, ordinal, type, payload })).join('\n') +
      '\n'
  )
  const fork = await threadRpc(cli, cwd, isolatedStore, 'thread/fork', { threadId: parent, path, cwd })
  assert.notEqual(fork.id, parent)
  assert.equal(fork.forkedFromId, parent, 'Codex returned a different fork parent')
  assert.equal(fork.cwd, cwd, 'Codex returned a different project directory')
  const target = { id: fork.id, cwd, cli, title: 'Sheshions fork ' + fork.id.slice(-8) }
  await writeFile(join(dir, 'target.json'), JSON.stringify(target), { mode: 0o600 })
  return target
}

function wtArgs(target: Target, dir: string, distro: string) {
  return [
    '-w',
    '0',
    'new-tab',
    '--title',
    target.title,
    '--suppressApplicationTitle',
    'wsl.exe',
    '-d',
    distro,
    '--cd',
    target.cwd,
    '--exec',
    process.execPath,
    script,
    '--tab',
    dir
  ]
}

function resumeArgs(target: Target) {
  return ['resume', target.id, '-C', target.cwd]
}

async function inTab(dir: string) {
  const target: Target = JSON.parse(await readFile(join(dir, 'target.json'), 'utf8'))
  const cwd = process.cwd()
  await writeFile(join(dir, 'tab.json'), JSON.stringify({ cwd, requestedId: target.id }), { flag: 'wx' })
  assert.equal(cwd, target.cwd, 'Windows Terminal started WSL in a different directory')
  const tui = spawn(target.cli, resumeArgs(target), { stdio: 'inherit' })
  const code = await new Promise<number>((ok, fail) => {
    tui.once('error', fail)
    tui.once('close', (code) => ok(code ?? 1))
  })
  process.exitCode = code
}

// One fork per spike run, including while the provider and Windows Terminal are starting.
function makeRun(fork: () => Promise<Target>, launch: (target: Target) => Promise<void>) {
  const state = { requests: 0, launches: 0, phase: 'Ready', id: '', cwd: '', title: '', error: '' }
  let attempt: Promise<void> | undefined
  function open() {
    state.requests++
    attempt ??= Promise.resolve()
      .then(async () => {
        state.phase = 'Creating fork'
        const target = await fork()
        Object.assign(state, { id: target.id, cwd: target.cwd, title: target.title, phase: 'Opening tab' })
        state.launches++
        await launch(target)
        state.phase = 'Windows Terminal accepted the launch'
      })
      .catch((error) => {
        state.phase = 'Failed'
        state.error = String(error)
      })
    return attempt
  }
  return { state, open, finished: () => attempt }
}

async function selfTest() {
  const dir = await mkdtemp(join(tmpdir(), 'sheshions-selftest-'))
  try {
    const store = join(dir, 'codex')
    await mkdir(store)
    const test = makeRun(
      () => makeFork(dir, store),
      async (target) => {
        const args = wtArgs(target, dir, 'Ubuntu')
        assert.deepEqual(args.slice(0, 7), [
          '-w',
          '0',
          'new-tab',
          '--title',
          target.title,
          '--suppressApplicationTitle',
          'wsl.exe'
        ])
        assert.deepEqual(args.slice(7), [
          '-d',
          'Ubuntu',
          '--cd',
          target.cwd,
          '--exec',
          process.execPath,
          script,
          '--tab',
          dir
        ])
        assert.deepEqual(resumeArgs(target), ['resume', target.id, '-C', target.cwd])
        const resumed = await threadRpc(target.cli, target.cwd, store, 'thread/resume', {
          threadId: target.id
        })
        assert.equal(resumed.id, target.id)
        assert.equal(resumed.cwd, target.cwd)
      }
    )
    const origin = 'http://127.0.0.1:4123'
    const server = makeServer(
      test,
      () => origin,
      () => dir,
      await readFile(page)
    )
    async function request(firstLine: string, extraHeaders = '') {
      const [client, connection] = duplexPair()
      server.emit('connection', connection)
      const received = text(client)
      client.write(
        firstLine + ' HTTP/1.1\r\nHost: 127.0.0.1:4123\r\nConnection: close\r\n' + extraHeaders + '\r\n'
      )
      return await received
    }
    assert.match(await request('GET /'), /Open fork/)
    assert.match(await request('POST /open'), /HTTP\/1\.1 403/)
    const open = () =>
      request('POST /open', 'Origin: ' + origin + '\r\nX-Sheshions-Spike: 1\r\nContent-Length: 0\r\n')
    const responses = await Promise.all([open(), open()])
    for (const response of responses) assert.match(response, /HTTP\/1\.1 202/)
    await test.finished()
    assert.equal(test.state.error, '')
    assert.equal(test.state.requests, 2)
    assert.equal(test.state.launches, 1)
    assert.match(await request('GET /status'), new RegExp(test.state.id))
    console.log(
      'PASS: two concurrent HTTP Open requests, one fork, one launch attempt. A second Codex process resumed the exact fork and project. HTTP ran in memory and Windows Terminal was simulated.'
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function makeServer(
  test: ReturnType<typeof makeRun>,
  getOrigin: () => string,
  getDir: () => string,
  html: Buffer
) {
  return createServer(async (req, res) => {
    const reply = (status: number, type: string, body: string | Buffer) => {
      res.writeHead(status, {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      })
      res.end(body)
    }
    try {
      const origin = getOrigin()
      if (req.headers.host !== new URL(origin).host) return reply(403, 'text/plain', 'Invalid host')
      if (req.method === 'GET' && req.url === '/') return reply(200, 'text/html; charset=utf-8', html)
      if (req.method === 'GET' && req.url === '/status') {
        let tab = null
        const dir = getDir()
        if (dir) {
          const raw = await readFile(join(dir, 'tab.json'), 'utf8').catch(() => '')
          if (raw) tab = JSON.parse(raw)
        }
        return reply(200, 'application/json', JSON.stringify({ ...test.state, tab }))
      }
      if (req.method === 'POST' && req.url === '/open') {
        if (req.headers.origin !== origin || req.headers['x-sheshions-spike'] !== '1')
          return reply(403, 'text/plain', 'Invalid launch request')
        void test.open()
        return reply(202, 'text/plain', 'Accepted')
      }
      reply(404, 'text/plain', 'Unknown route')
    } catch (error) {
      reply(500, 'text/plain', String(error))
    }
  })
}

async function serve() {
  const distro = process.env.WSL_DISTRO_NAME
  if (!distro) throw new Error('Start the spike from your WSL distribution.')
  let origin = ''
  let dir = ''
  const test = makeRun(
    async () => {
      dir = await mkdtemp(join(tmpdir(), 'sheshions-launch-'))
      return makeFork(dir)
    },
    async (target) => {
      await run('wt.exe', wtArgs(target, dir, distro), { timeout: 10000 })
    }
  )
  const server = makeServer(
    test,
    () => origin,
    () => dir,
    await readFile(page)
  )
  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  const address = server.address()
  assert(address && typeof address === 'object')
  origin = 'http://127.0.0.1:' + address.port
  console.log('Open in your Windows browser: ' + origin + '\nPress Ctrl+C to stop the spike.')
  try {
    const { stdout } = await run('codex', ['app-server', 'daemon', 'version'], { timeout: 3000 })
    console.log('Codex CLI and daemon:', stdout.trim())
  } catch (error) {
    console.warn('Could not query the running Codex daemon:', String(error))
  }
}

try {
  if (process.argv[2] === '--tab') await inTab(process.argv[3])
  else if (process.argv[2] === '--self-test') await selfTest()
  else await serve()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
