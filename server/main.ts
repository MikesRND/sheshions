import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, statSync } from 'node:fs'
import { chmod, mkdir, readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sessionApi } from './api.ts'
import { migrateDirectories } from './directories.ts'
import { body, listenPrivate } from './http.ts'
import { Catalog } from './inventory.ts'
import { runShim, targetForShim, terminalArgs } from './launcher.ts'
import { Launches, observeSessions } from './launches.ts'
import { opencodeDatabase } from './providers/opencode/scan.ts'

const state = join(homedir(), '.local/state/sheshions')
const socket = join(state, 'shim.sock')
const data = resolve(process.env.SHESHIONS_DATA_DIR || join(homedir(), '.local/share/sheshions'))
const fixtureStores =
  process.env.SHESHIONS_CLAUDE_HOME || process.env.SHESHIONS_CODEX_HOME || process.env.SHESHIONS_OPENCODE_HOME
const opencodeData = resolve(
  process.env.SHESHIONS_OPENCODE_HOME ||
    join(process.env.XDG_DATA_HOME || join(homedir(), '.local/share'), 'opencode')
)
const appDatabase = join(data, 'sheshions.sqlite')
const script = fileURLToPath(import.meta.url)
const paths = {
  claude: resolve(
    process.env.SHESHIONS_CLAUDE_HOME || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  ),
  codex: resolve(process.env.SHESHIONS_CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex')),
  opencode: opencodeDatabase(
    opencodeData,
    process.env.SHESHIONS_OPENCODE_HOME ? undefined : process.env.OPENCODE_DB
  ),
  cache: join(data, 'metadata.sqlite'),
  state: fixtureStores ? undefined : appDatabase
}

function executable(name: string) {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = resolve(dir, name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch {
      /* keep searching PATH */
    }
  }
  throw Error(name + ' is unavailable on the dashboard PATH')
}

async function serve() {
  process.umask(0o077)
  const dist = fileURLToPath(new URL('../web/dist/', import.meta.url))
  const index = await readFile(join(dist, 'index.html'))
  const port = Number(process.env.SHESHIONS_PORT || 4381)
  const host = '127.0.0.1:' + port
  const distro = process.env.WSL_DISTRO_NAME
  const readOnly = process.argv.includes('--read-only') || !!fixtureStores
  let wt: string | undefined
  if (distro && !readOnly) {
    try {
      wt = executable('wt.exe')
    } catch {
      /* browsing still works */
    }
  }
  await mkdir(data, { recursive: true, mode: 0o700 })
  if (!readOnly) migrateDirectories(paths.cache, appDatabase)
  const catalog = new Catalog({
    ...paths,
    cache: fixtureStores ? ':memory:' : paths.cache,
    legacyCache: readOnly && !fixtureStores ? paths.cache : undefined
  })
  const launches = new Launches(readOnly ? ':memory:' : appDatabase, observeSessions(paths))
  const api = sessionApi({
    catalog,
    launches,
    host,
    canLaunch: !!wt,
    canRename: !readOnly,
    canDelete: !readOnly,
    cli: executable,
    launch(target, token) {
      if (!wt || !distro) throw Error('Windows Terminal is unavailable')
      execFile(wt, terminalArgs(target, token, distro, process.execPath, script), (e) => {
        if (e) launches.launchFailed(token, 'Windows Terminal could not start the tab')
      })
    }
  })
  let ready = false
  const http = createServer(async (req, res) => {
    if (req.headers.host !== host) {
      res.writeHead(403).end()
      return
    }
    if (!ready) {
      res.writeHead(503).end()
      return
    }
    if (req.url?.startsWith('/api/')) {
      await api(req, res)
      return
    }
    if (req.method !== 'GET') {
      res.writeHead(404).end()
      return
    }
    if (req.url === '/') {
      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' })
        .end(index)
      return
    }
    const asset = /^\/assets\/([a-zA-Z0-9_-]+\.(js|css))$/.exec(req.url ?? '')
    if (asset) {
      try {
        const bytes = await readFile(join(dist, 'assets', asset[1]))
        res.writeHead(200, { 'Content-Type': asset[2] === 'js' ? 'text/javascript' : 'text/css' }).end(bytes)
        return
      } catch {
        /* unknown asset */
      }
    }
    res.writeHead(404).end()
  })
  const shim = createServer(async (req, res) => {
    if (!ready || req.method !== 'POST' || req.url !== '/report') {
      res.writeHead(404).end()
      return
    }
    try {
      const result = launches.report(await body(req))
      res.end(JSON.stringify(result.target ? { ...result, target: targetForShim(result.target) } : result))
    } catch {
      res.writeHead(400).end()
    }
  })
  try {
    http.listen(port, '127.0.0.1')
    await once(http, 'listening')
    // All writable dashboards share the same launch and deletion guards.
    if (!readOnly) {
      await mkdir(state, { recursive: true, mode: 0o700 })
      await chmod(state, 0o700)
      await listenPrivate(shim, socket)
    }
    ready = true
  } catch (e) {
    if (http.listening) http.close()
    if (shim.listening) shim.close()
    launches.db.close()
    throw e
  }
  console.log('Sheshions is available at http://' + host + (readOnly ? ' (read-only)' : ''))
}

try {
  if (process.argv[2] === '--shim') await runShim(socket, process.argv[3])
  else if (process.argv.includes('--list'))
    console.log(
      JSON.stringify(
        await new Catalog({
          ...paths,
          cache: ':memory:',
          legacyCache: fixtureStores ? undefined : paths.cache
        }).refresh()
      )
    )
  else await serve()
} catch (e) {
  console.error(e instanceof Error ? e.message : e)
  process.exitCode = 1
}
