import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { access, chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { body, listenPrivate } from '../server/http.ts'
import { pathFingerprint, runShim, targetForShim, terminalArgs } from '../server/launcher.ts'
import type { Action, Target } from '../server/launches.ts'
import { Launches, observeSessions } from '../server/launches.ts'

const stateDir = join(homedir(), '.local/state/sheshions')
const socket = join(stateDir, 'shim.sock')
const script = fileURLToPath(import.meta.url)
const claudeHome = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))

function transcript(target: Target) {
  return join(claudeHome, 'projects', target.cwd.replace(/[^a-zA-Z0-9]/g, '-'), target.sessionId + '.jsonl')
}

async function fixture(): Promise<Target> {
  const manifest = join(stateDir, 'c1-target.json')
  try {
    const existing = JSON.parse(await readFile(manifest, 'utf8'))
    await access(existing.cwd)
    await access(transcript(existing))
    return existing
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  let cli = ''
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const candidate = resolve(dir, 'claude')
    try {
      await access(candidate, constants.X_OK)
      cli = candidate
      break
    } catch {
      /* try next PATH entry */
    }
  }
  if (!cli) throw new Error('Claude Code is missing from PATH')
  const dir = await mkdtemp(join(tmpdir(), 'sheshions-c1-'))
  const cwd = join(dir, 'project ; with spaces')
  await mkdir(cwd)
  const sessionId = randomUUID()
  const target: Target = { provider: 'claude', sessionId, cwd, cli, title: 'Sheshions Claude' }
  const path = transcript(target)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const messageId = randomUUID()
  const base = {
    sessionId,
    isSidechain: false,
    userType: 'external',
    cwd,
    timestamp: new Date().toISOString()
  }
  const rows = [
    {
      ...base,
      uuid: messageId,
      parentUuid: null,
      type: 'user',
      message: { role: 'user', content: 'Sheshions C1 launch check' }
    },
    {
      ...base,
      uuid: randomUUID(),
      parentUuid: messageId,
      type: 'assistant',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        model: 'fixture',
        content: [{ type: 'text', text: 'This is the disposable launcher fixture.' }],
        stop_reason: 'end_turn'
      }
    }
  ]
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', { flag: 'wx', mode: 0o600 })
  await writeFile(manifest, JSON.stringify(target), { mode: 0o600 })
  return target
}

async function serve() {
  const port = Number(process.env.SHESHIONS_PORT || 4381)
  const distro = process.env.WSL_DISTRO_NAME
  if (!distro) throw new Error('Start C1 in the Ubuntu WSL shell')
  const host = '127.0.0.1:' + port
  const html = await readFile(new URL('./claude-launch.html', import.meta.url))
  let launches: Launches
  let target: Target
  let ready = false
  const browser = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.headers.host !== host) {
        res.writeHead(403).end()
        return
      }
      if (!ready) {
        res.writeHead(503).end()
        return
      }
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html)
        return
      }
      if (req.method === 'GET' && req.url === '/status') {
        launches.refreshActive()
        res.writeHead(200, { 'Content-Type': 'application/json' })
        const { pathFingerprint: tabPath, ...status } = launches.status(target)
        res.end(
          JSON.stringify({
            ...status,
            sessionId: target.sessionId,
            cwd: target.cwd,
            title: target.title + ' ' + target.sessionId.slice(-8),
            samePath: tabPath ? tabPath === pathFingerprint() : null
          })
        )
        return
      }
      if (req.method !== 'POST' || !['/open', '/retry', '/release'].includes(req.url || '')) {
        res.writeHead(404).end()
        return
      }
      if (req.headers.origin !== 'http://' + host || req.headers['x-sheshions-spike'] !== '1') {
        res.writeHead(403).end()
        return
      }
      const action = req.url!.slice(1) as Action
      const { id } = await body(req)
      const result = launches.request(target, action, id)
      if (result.token) {
        const token = result.token
        try {
          execFile('wt.exe', terminalArgs(target, token, distro, process.execPath, script), (error) => {
            if (error) launches.launchFailed(token, 'Windows Terminal could not start the tab')
          })
        } catch (error) {
          launches.launchFailed(token, String(error))
          throw error
        }
      }
      res.writeHead(result.reason ? 409 : 200).end(result.reason || '')
    } catch (e) {
      res.writeHead(400).end(String(e))
    }
  })
  browser.listen(port, '127.0.0.1')
  await once(browser, 'listening')
  const shim = createServer(async (req, res) => {
    try {
      if (!ready || req.method !== 'POST' || req.url !== '/report') {
        res.writeHead(404).end()
        return
      }
      const reply = launches.report(await body(req))
      res.end(JSON.stringify(reply.target ? { ...reply, target: targetForShim(reply.target) } : reply))
    } catch {
      res.writeHead(400).end()
    }
  })
  try {
    await mkdir(stateDir, { recursive: true, mode: 0o700 })
    await chmod(stateDir, 0o700)
    await listenPrivate(shim, socket)
    launches = new Launches(join(stateDir, 'c1.sqlite'), observeSessions({ claude: claudeHome }))
    target = await fixture()
    terminalArgs(target, randomUUID(), distro, process.execPath, script)
    ready = true
  } catch (e) {
    browser.close()
    if (shim.listening) shim.close()
    throw e
  }
  console.log('Open http://' + host + ' in your Windows browser. C1 uses one disposable Claude session.')
}
try {
  if (process.argv[2] === '--shim') await runShim(socket, process.argv[3])
  else await serve()
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
}
