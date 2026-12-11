import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { duplexPair } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { sessionApi } from '../server/api.ts'
import { deleteLocalSession, deleteRevision } from '../server/delete.ts'
import { Catalog, scanInventory } from '../server/inventory.ts'
import { environmentForCli, runShim, targetForShim, terminalArgs } from '../server/launcher.ts'
import type { NewTarget, Observation, ShimRequest, Target } from '../server/launches.ts'
import { Launches } from '../server/launches.ts'
import { bootId } from '../server/providers/claude/live.ts'
import { runningSessions, sessionArgument } from '../server/providers/opencode/live.ts'
import { opencodeDatabase, sessionDescendants } from '../server/providers/opencode/scan.ts'
import type { Session } from '../shared/model.ts'

const ids = {
  root: 'ses_d9b0571f0ffeI2nTmQRvwt251Y',
  prompt: 'ses_d9a4b5facffeKQt2OQAqaUW6TZ',
  agent: 'ses_d9a4da1a5ffeFc9luGti25lS3Q',
  fork: 'ses_d9a4da1caffeTzulZB2o9V6aG4',
  archived: 'ses_d9a4da1eeffexyClR1uMhrJj24',
  moved: 'ses_d9a4b5de4ffeEDAHqSpv58VcMg',
  twinA: 'ses_d9a400000001aaaaaaaaaaaaaa',
  twinB: 'ses_d9a400000002bbbbbbbbbbbbbb',
  twinFork: 'ses_d9a400000003cccccccccccccc'
}

// The columns opencode 1.19.6 uses for sessions, projects and message history.
function database(path: string) {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text,
      time_created integer NOT NULL, time_updated integer NOT NULL, sandboxes text NOT NULL);
    CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text,
      slug text NOT NULL, directory text NOT NULL, path text, title text NOT NULL, version text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, time_archived integer);
    CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL,
      time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL,
      time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)`)
  return db
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-'))
  const repo = join(dir, 'repo ; with spaces')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' })
  const sql = join(dir, 'data', 'opencode.db')
  mkdirSync(join(dir, 'data'))
  const db = database(sql)
  db.prepare('INSERT INTO project VALUES (?,?,?,?,?,?,?)').run('p1', repo, 'git', null, 1, 1, '[]')
  db.prepare('INSERT INTO project VALUES (?,?,?,?,?,?,?)').run('global', '/', null, null, 1, 1, '[]')
  const session = db.prepare('INSERT INTO session VALUES (?,?,NULL,?,?,?,?,?,?,?,?,?)')
  const add = (
    id: string,
    title: string,
    {
      cwd = repo,
      project = 'p1',
      parent = null as string | null,
      created = 1000,
      archived = null as number | null
    } = {}
  ) => session.run(id, project, parent, 'slug', cwd, '', title, '1.19.6', created, created + 500, archived)
  const message = db.prepare('INSERT INTO message VALUES (?,?,?,?,?)')
  const part = db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)')
  let n = 0
  const say = (sessionId: string, at: number, parts: object[], role = 'user') => {
    const id = 'msg_' + ++n
    message.run(id, sessionId, at, at, JSON.stringify({ role, time: { created: at } }))
    for (const value of parts)
      part.run('prt_' + String(++n).padStart(4, '0'), id, sessionId, at, at, JSON.stringify(value))
  }
  add(ids.root, 'Fix the login test')
  add(ids.prompt, 'New session - 2026-12-11T15:24:26.067Z', { created: 2000 })
  say(ids.prompt, 2100, [
    { type: 'text', text: 'injected', synthetic: true },
    { type: 'text', text: ' Refactor\n the  parser ' }
  ])
  say(ids.prompt, 2050, [{ type: 'text', text: 'Earlier reply' }], 'assistant')
  add(ids.agent, 'Child session - 2026-12-11T15:24:26.067Z', { parent: ids.root, created: 3000 })
  add(ids.fork, 'Fix the login test (fork #1)', { created: 4000 })
  add(ids.archived, 'Old work', { archived: 9000, cwd: dir, project: 'global' })
  add(ids.moved, 'Moved checkout', { cwd: join(repo, 'gone') })
  // Two sessions share a title. Only the one with the same opening message is the fork's parent.
  add(ids.twinA, 'Plan', { created: 100 })
  add(ids.twinB, 'Plan', { created: 200 })
  add(ids.twinFork, 'Plan (fork #1)', { created: 300 })
  say(ids.twinA, 150, [{ type: 'text', text: 'first plan' }])
  say(ids.twinB, 250, [{ type: 'text', text: 'second plan' }])
  say(ids.twinFork, 250, [{ type: 'text', text: 'second plan' }])
  session.run('not-an-opencode-id', 'p1', null, 'slug', repo, '', 'Skipped', '1.19.6', 1, 1, null)
  db.close()
  const paths = {
    claude: join(dir, 'claude'),
    codex: join(dir, 'codex'),
    opencode: sql,
    cache: join(dir, 'cache.sqlite')
  }
  return { dir, repo, sql, paths, close: () => rmSync(dir, { recursive: true, force: true }) }
}

test('the opencode scan reads titles, subagents, forks and projects without changing the database', async () => {
  const f = fixture()
  try {
    const before = [statSync(f.sql).mtimeMs, readFileSync(f.sql)]
    const { sessions, errors } = await scanInventory(f.paths)
    assert.deepEqual(errors, [])
    const by = new Map(sessions.map((s) => [s.id, s]))
    assert.equal(by.size, 9)
    assert.ok(sessions.every((s) => s.provider === 'opencode'))
    const root = by.get(ids.root)!
    assert.equal(root.title, 'Fix the login test')
    assert.equal(root.cwd, f.repo)
    assert.equal(root.project, f.repo)
    assert.equal(root.updatedAt, 1500)
    assert.equal(root.firstActivity, 1000)
    // A placeholder title shows the first real prompt.
    assert.equal(by.get(ids.prompt)?.title, 'Refactor the parser')
    const agent = by.get(ids.agent)!
    assert.equal(agent.agent, true)
    assert.equal(agent.title, 'Untitled session')
    assert.deepEqual(
      [agent.parent?.parent, agent.parent?.kind, agent.parent?.source],
      [ids.root, 'subagent', 'parent_id']
    )
    const fork = by.get(ids.fork)!
    assert.deepEqual(
      [fork.parent?.parent, fork.parent?.kind, fork.parent?.confidence],
      [ids.root, 'fork', 'candidate']
    )
    assert.equal(by.get(ids.twinFork)?.parent?.parent, ids.twinB)
    assert.equal(by.get(ids.twinB)?.parent, undefined)
    assert.equal(by.get(ids.archived)?.archived, true)
    // A missing directory keeps the repository the session was recorded in, but not the "global" root.
    const moved = by.get(ids.moved)!
    assert.equal(moved.directoryExists, false)
    assert.equal(moved.project, f.repo)
    assert.equal(by.get(ids.archived)?.project, f.dir)
    assert.deepEqual([statSync(f.sql).mtimeMs, readFileSync(f.sql)], before)
  } finally {
    f.close()
  }
})

test('a missing or unreadable opencode store does not hide the other providers', async () => {
  const f = fixture()
  try {
    const empty = await scanInventory({ ...f.paths, opencode: join(f.dir, 'none.db') })
    assert.deepEqual([empty.sessions, empty.errors], [[], []])
    const broken = join(f.dir, 'broken.db')
    new DatabaseSync(broken).exec('CREATE TABLE session (id text)')
    const result = await scanInventory({ ...f.paths, opencode: broken })
    assert.deepEqual(result.sessions, [])
    assert.match(result.errors.join('\n'), /^opencode: Error: Missing opencode session\.directory/)
    assert.equal(opencodeDatabase('/data/opencode'), '/data/opencode/opencode.db')
    assert.equal(opencodeDatabase('/data/opencode', 'dev.db'), '/data/opencode/dev.db')
    assert.equal(opencodeDatabase('/data/opencode', '/elsewhere/x.db'), '/elsewhere/x.db')
  } finally {
    f.close()
  }
})

test('Running follows opencode processes that name a session, but not forks or other programs', () => {
  const proc = mkdtempSync(join(tmpdir(), 'sheshions-proc-'))
  try {
    const add = (pid: number, argv: string[], exe?: string) => {
      mkdirSync(join(proc, String(pid)))
      writeFileSync(join(proc, String(pid), 'cmdline'), argv.join('\0') + '\0')
      if (exe) symlinkSync(exe, join(proc, String(pid), 'exe'))
    }
    add(10, ['/home/u/.opencode/bin/opencode', '--session', ids.root])
    add(11, ['opencode', 'run', '-s=' + ids.prompt, 'hello'])
    add(12, ['opencode', '--fork', '--session', ids.fork])
    add(13, ['vim', '--session', ids.agent])
    add(14, ['oc', '--session=' + ids.moved], '/opt/opencode (deleted)')
    add(15, ['opencode', '--session', 'ses_short'])
    add(16, ['opencode', 'attach', 'http://127.0.0.1:4096', '-s', ids.archived])
    mkdirSync(join(proc, 'self'))
    assert.deepEqual(
      [...runningSessions(proc)].sort(),
      [ids.archived, ids.root, ids.prompt, ids.moved].sort()
    )
    assert.equal(sessionArgument(['opencode', '--', '--session', ids.root]), undefined)
  } finally {
    rmSync(proc, { recursive: true, force: true })
  }
})

function guards(presence: Observation['opencodePresence']) {
  const living = new Set([10, 11])
  const store = new Launches(':memory:', {
    boot: 'boot',
    alive: (id) => id.boot === 'boot' && living.has(id.pid),
    registered: () => undefined,
    presence: () => 'absent',
    codexPresence: () => 'absent',
    opencodePresence: presence
  })
  return { store, living }
}

test('opencode Open is held by the dashboard tab and by any other process using the session', () => {
  let presence: 'running' | 'absent' | 'unknown' = 'absent'
  const { store, living } = guards(() => presence)
  try {
    const target: Target = {
      provider: 'opencode',
      sessionId: ids.root,
      cwd: '/tmp',
      cli: 'opencode',
      title: 'x'
    }
    const owner = { pid: 10, boot: 'boot', start: '1' }
    const child = { pid: 11, boot: 'boot', start: '1' }
    presence = 'running'
    assert.deepEqual(store.request(target), { reason: 'opencode is already open' })
    presence = 'unknown'
    assert.match(store.request(target).reason ?? '', /could not be checked/)
    presence = 'absent'
    const token = store.request(target).token!
    assert.ok(store.report({ token, event: 'claim', owner, claim: 'c' }).granted)
    assert.ok(store.report({ token, event: 'started', owner, claim: 'c', child }).granted)
    assert.deepEqual([store.status(target).state, store.status(target).registered], ['started', true])
    assert.deepEqual(store.request(target), { reason: 'opencode is already open' })
    assert.match(store.deletionBlockReason(target) ?? '', /active launch/)
    living.delete(11)
    assert.equal(store.status(target).state, 'ended')
    assert.ok(store.request(target).token)
  } finally {
    store.db.close()
  }
})

test('opencode tabs use the session ID suffix and the dashboard’s opencode store', () => {
  const target: Target = {
    provider: 'opencode',
    sessionId: ids.root,
    cwd: '/home/u/app',
    cli: '/usr/bin/opencode',
    title: 'Fix login'
  }
  const token = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  assert.equal(
    terminalArgs(target, token, 'Ubuntu', '/usr/bin/node', '/opt/s/main.ts')[4],
    'app:Fix login ' + ids.root.slice(-8)
  )
  assert.throws(
    () => terminalArgs({ ...target, sessionId: 'ses_x' }, token, 'Ubuntu', '/n', '/s'),
    /title ID/
  )
  const tab = { PATH: '/bin', XDG_DATA_HOME: '/tab/data', OPENCODE_DB: 'tab.db' }
  const env = environmentForCli(targetForShim(target, { PATH: '/usr/bin', XDG_DATA_HOME: '/dash/data' }), tab)
  assert.deepEqual([env.PATH, env.XDG_DATA_HOME, env.OPENCODE_DB], ['/usr/bin', '/dash/data', undefined])
  const custom = environmentForCli(targetForShim(target, { PATH: '/bin', OPENCODE_DB: '/x/oc.db' }), tab)
  assert.deepEqual([custom.XDG_DATA_HOME, custom.OPENCODE_DB], [undefined, '/x/oc.db'])
})

function launcher(dir: string) {
  const presence: string[] = []
  const store = new Launches(join(dir, 'app.sqlite'), {
    boot: bootId,
    alive: () => true,
    registered: () => undefined,
    presence: () => 'absent',
    codexPresence: () => 'absent',
    opencodePresence: (id) => {
      presence.push(id)
      return 'absent'
    }
  })
  const reports: ShimRequest[] = []
  const transport = async (_socket: string, req: ShimRequest) => {
    reports.push(req)
    const reply = store.report(req)
    return { granted: reply.granted, target: reply.target && targetForShim(reply.target) }
  }
  return { store, reports, transport, presence }
}

// A stand-in for opencode serve and the TUI. It records each request and the TUI's arguments.
function fakeOpencode(
  cli: string,
  log: string,
  reply: string,
  options: { refuse?: string; helper?: string; stubborn?: string; zombie?: string } = {}
) {
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const fs = require('node:fs')
const record = event => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n')
const args = process.argv.slice(2)
if (args[0] === 'serve') {
  const env = process.env
  const expected = 'Basic ' + Buffer.from(env.OPENCODE_SERVER_USERNAME + ':' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
  record({ serve: args, cwd: process.cwd(), secret: env.OPENCODE_SERVER_PASSWORD.length >= 24 })
  const helper = ${JSON.stringify(options.helper ?? '')}
  if (helper) {
    // A helper in its own session inherits the server's stdout and outlives the server.
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] })
    fs.writeFileSync(helper, String(child.pid))
    child.unref()
  }
  const listen = () => {
    const server = require('node:http').createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c }).on('end', () => {
        if (req.headers.authorization !== expected) return res.writeHead(401).end()
        const url = new URL(req.url, 'http://local')
        record([req.method, url.pathname, url.searchParams.get('directory'), JSON.parse(body || '{}')])
        if (req.method + ' ' + url.pathname.replace(/ses_\\w+/g, ':id') === ${JSON.stringify(options.refuse ?? '')})
          return res.writeHead(404).end(JSON.stringify({ name: 'NotFoundError', data: { message: 'Session not found' } }))
        res.end(JSON.stringify({ id: ${JSON.stringify(reply)}, title: 'x' }))
      })
    })
    server.listen(0, '127.0.0.1', () => console.log('opencode server listening on http://127.0.0.1:' + server.address().port))
  }
  process.on('SIGTERM', () => { record('closed'); process.exit(0) })
  const stubborn = ${JSON.stringify(options.stubborn ?? '')}
  if (stubborn) {
    // A helper in the server's process group ignores SIGTERM. The server starts once it is ready.
    const code = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)"
    require('node:child_process').spawn(process.execPath, ['-e', code, stubborn], { stdio: 'ignore' }).unref()
  }
  const zombie = ${JSON.stringify(options.zombie ?? '')}
  if (zombie) {
    // A helper in the group exits, and its parent leaves the group without collecting it. The helper
    // exits only once its parent has become sleep, which never collects children, so no shell reaps it.
    const script = '( while [ "$(cat /proc/$$/comm)" != sleep ]; do sleep 0.01; done ) & echo $! > "$1"; exec setsid sleep 30'
    const parent = require('node:child_process').spawn('sh', ['-c', script, 'sh', zombie], { stdio: 'ignore' })
    fs.writeFileSync(zombie + '.parent', String(parent.pid))
    parent.unref()
  }
  const exited = () => {
    try {
      const stat = fs.readFileSync('/proc/' + fs.readFileSync(zombie, 'utf8').trim() + '/stat', 'utf8')
      return stat.slice(stat.lastIndexOf(')') + 2)[0] === 'Z'
    } catch {
      return false
    }
  }
  // Start once each helper is in place: the stubborn one ignoring SIGTERM, the other already exited.
  const ready = setInterval(() => {
    if ((!stubborn || fs.existsSync(stubborn)) && (!zombie || exited())) { clearInterval(ready); listen() }
  }, 10)
} else record({ tui: args, cwd: process.cwd() })
`,
    { mode: 0o700 }
  )
}

test('opencode creates, names and forks the exact session on a private server before the TUI opens it', async () => {
  const child = 'ses_d9a4da1caffeTzulZB2o9V6aG4'
  const parent = ids.root
  const requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const name = 'Release café; "Q4"'
  type Case = {
    name?: string
    fork?: boolean
    reply?: string
    refuse?: string
    refuseBind?: boolean
    error?: RegExp
    kept?: boolean
  }
  const cases: [string, Case][] = [
    ['unnamed new', {}],
    ['named new', { name }],
    ['unnamed fork', { fork: true }],
    ['named fork', { name, fork: true }],
    ['parent returned', { fork: true, reply: parent, error: /invalid session ID/ }],
    ['fork refused', { fork: true, refuse: 'POST /session/:id/fork', error: /Session not found/ }],
    [
      'rename refused',
      {
        name,
        fork: true,
        refuse: 'PATCH /session/:id',
        error: /^Naming the fork failed\..*Session not found/,
        kept: true
      }
    ],
    [
      'bind refused',
      {
        name,
        refuseBind: true,
        error: /^Reserving the session failed\. The dashboard could not reserve/,
        kept: true
      }
    ]
  ]
  for (const [outcome, c] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-prepare '))
    const f = launcher(dir)
    try {
      const target: NewTarget = {
        mode: 'new',
        provider: 'opencode',
        cwd: dir,
        cli: join(dir, 'opencode'),
        requestId,
        name: c.name,
        fork: c.fork ? { parentId: parent } : undefined,
        title: c.name ?? 'opencode'
      }
      const log = join(dir, 'events.log')
      fakeOpencode(target.cli, log, c.reply ?? child, { refuse: c.refuse })
      const token = f.store.newSession(target)
      // The first tab is titled before opencode chooses the ID.
      assert.match(terminalArgs(target, token, 'Ubuntu', '/n', '/s')[4], /cccccccc$/)
      const live: Target = { provider: 'opencode', sessionId: child, cwd: dir, cli: target.cli, title: 'x' }
      let during: unknown[] = []
      const transport: typeof f.transport = async (socket, req) => {
        if (c.refuseBind && req.event === 'bind') {
          f.reports.push(req)
          return { granted: false, target: undefined }
        }
        const reply = await f.transport(socket, req)
        if (req.event === 'started')
          during = [
            f.store.status(live).state,
            f.store.request(live).reason,
            f.store.deletionBlockReason(live)
          ]
        return reply
      }
      const launch = runShim('', token, transport)
      const success = !c.error
      if (success) await launch
      else
        await assert.rejects(launch, (e: Error) => {
          assert.match(e.message, c.error!)
          const note = ' opencode kept the new ' + (c.fork ? 'fork ' : 'session ') + child + '.'
          assert.equal(e.message.includes(note), !!c.kept, e.message)
          return true
        })
      const events = readFileSync(log, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      const expected: unknown[] = [
        { serve: ['serve', '--hostname', '127.0.0.1', '--port', '0'], cwd: dir, secret: true }
      ]
      expected.push(
        c.fork
          ? ['POST', '/session/' + parent + '/fork', dir, {}]
          : ['POST', '/session', dir, c.name ? { title: name } : {}]
      )
      if (c.fork && c.name) expected.push(['PATCH', '/session/' + child, dir, { title: name }])
      expected.push('closed')
      // The TUI names its session, which is how Running finds it.
      if (success) expected.push({ tui: ['--session', child], cwd: dir })
      assert.deepEqual(events, expected, outcome)
      const bound = success || outcome === 'rename refused'
      assert.equal(f.store.newSessionStatus(requestId)?.sessionId, bound ? child : undefined, outcome)
      assert.equal(f.reports.filter((r) => r.event === 'bind').length, bound || c.refuseBind ? 1 : 0)
      assert.deepEqual(f.presence, success ? [child] : [])
      // While the tab is open, the exact session is held against Open and Delete.
      assert.deepEqual(
        during,
        success
          ? [
              'started',
              'opencode is already open',
              'This session has an active launch reservation. Finish the launch or close the session first.'
            ]
          : [],
        outcome
      )
      await assert.rejects(runShim('', token, f.transport), /refused/)
    } finally {
      f.store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('opencode preparation does not wait for a helper that keeps the server’s output open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-helper '))
  const f = launcher(dir)
  const helper = join(dir, 'helper.pid')
  try {
    const target: NewTarget = {
      mode: 'new',
      provider: 'opencode',
      cwd: dir,
      cli: join(dir, 'opencode'),
      requestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      title: 'opencode'
    }
    fakeOpencode(target.cli, join(dir, 'events.log'), ids.fork, { helper })
    const started = Date.now()
    await runShim('', f.store.newSession(target), f.transport)
    assert.ok(Date.now() - started < 4000, 'Preparation waited for the helper.')
    assert.equal(f.store.newSessionStatus(target.requestId)?.sessionId, ids.fork)
  } finally {
    try {
      process.kill(Number(readFileSync(helper, 'utf8')), 'SIGKILL')
    } catch {
      /* the helper never started or already exited */
    }
    f.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('opencode preparation stops a server helper that ignores SIGTERM', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-stubborn '))
  const f = launcher(dir)
  const stubborn = join(dir, 'stubborn.pid')
  try {
    const target: NewTarget = {
      mode: 'new',
      provider: 'opencode',
      cwd: dir,
      cli: join(dir, 'opencode'),
      requestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      title: 'opencode'
    }
    fakeOpencode(target.cli, join(dir, 'events.log'), ids.fork, { stubborn })
    await runShim('', f.store.newSession(target), f.transport)
    const pid = Number(readFileSync(stubborn, 'utf8'))
    assert.ok(pid > 0)
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'The helper outlived preparation.')
  } finally {
    try {
      process.kill(Number(readFileSync(stubborn, 'utf8')), 'SIGKILL')
    } catch {
      /* the helper never started or already exited */
    }
    f.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('opencode preparation does not wait for an exited helper its parent has not collected', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-zombie '))
  const f = launcher(dir)
  const zombie = join(dir, 'zombie.pid')
  try {
    const target: NewTarget = {
      mode: 'new',
      provider: 'opencode',
      cwd: dir,
      cli: join(dir, 'opencode'),
      requestId: '99999999-9999-4999-8999-999999999999',
      title: 'opencode'
    }
    fakeOpencode(target.cli, join(dir, 'events.log'), ids.fork, { zombie })
    const started = Date.now()
    await runShim('', f.store.newSession(target), f.transport)
    assert.ok(Date.now() - started < 4000, 'Preparation waited for the exited helper.')
    // The helper is still uncollected, so this run exercised the zombie case.
    const stat = readFileSync(join('/proc', readFileSync(zombie, 'utf8').trim(), 'stat'), 'utf8')
    assert.equal(stat.slice(stat.lastIndexOf(')') + 2)[0], 'Z')
  } finally {
    try {
      process.kill(Number(readFileSync(zombie + '.parent', 'utf8')), 'SIGKILL')
    } catch {
      /* the parent never started or already exited */
    }
    f.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('opencode launch failures after creation name the kept session, even without the dashboard', async () => {
  const child = ids.fork
  type Fault = 'refuse' | 'unreachable'
  const cases: [string, Partial<Record<ShimRequest['event'], Fault>>, RegExp][] = [
    [
      'bind unreachable',
      { bind: 'unreachable', failed: 'unreachable' },
      /^Reserving the session failed\. connect ECONNREFUSED .* opencode kept the new session ses_\w+\./
    ],
    [
      'ready refused',
      { ready: 'refuse' },
      /^The opencode session ses_\w+ could not be opened\. It was kept\./
    ],
    [
      'ready unreachable',
      { ready: 'unreachable', failed: 'unreachable' },
      /^The dashboard could not be reached to open the opencode session ses_\w+ \(connect ECONNREFUSED .*\)\. It was kept\./
    ]
  ]
  for (const [outcome, faults, error] of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-handoff '))
    const f = launcher(dir)
    try {
      const target: NewTarget = {
        mode: 'new',
        provider: 'opencode',
        cwd: dir,
        cli: join(dir, 'opencode'),
        requestId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        title: 'opencode'
      }
      fakeOpencode(target.cli, join(dir, 'events.log'), child)
      const transport: typeof f.transport = async (socket, req) => {
        const fault = faults[req.event]
        if (fault === 'unreachable') throw Error('connect ECONNREFUSED ' + socket)
        if (fault === 'refuse') return { granted: false, target: undefined }
        return f.transport(socket, req)
      }
      await assert.rejects(
        runShim('/run/sheshions.sock', f.store.newSession(target), transport),
        (e: Error) => {
          assert.match(e.message, error, outcome)
          assert.ok(e.message.includes(child), outcome)
          return true
        }
      )
    } finally {
      f.store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('opencode deletion runs in the session directory and confirms the session is gone', async () => {
  const f = fixture()
  try {
    const cli = join(f.dir, 'opencode-cli')
    const remove = (keep: boolean) =>
      writeFileSync(
        cli,
        `#!/usr/bin/env node
require('node:fs').writeFileSync(${JSON.stringify(join(f.dir, 'request'))}, JSON.stringify([process.cwd(), ...process.argv.slice(2)]))
const id = process.argv[4]
if (id === ${JSON.stringify(ids.moved)}) { console.error('Error: Session not found: ' + id); process.exit(1) }
if (!${keep}) new (require('node:sqlite').DatabaseSync)(${JSON.stringify(f.sql)}).prepare('DELETE FROM session WHERE id=?').run(id)
`,
        { mode: 0o700 }
      )
    const { sessions } = await scanInventory(f.paths)
    const find = (id: string) => sessions.find((s) => s.id === id)!
    remove(false)
    await deleteLocalSession(find(ids.root), f.paths, cli)
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'request'), 'utf8')), [
      f.repo,
      'session',
      'delete',
      ids.root
    ])
    remove(true)
    await assert.rejects(deleteLocalSession(find(ids.prompt), f.paths, cli), /did not delete/)
    await assert.rejects(deleteLocalSession(find(ids.moved), f.paths, cli), /Session not found/)
    // A missing directory runs in the opencode data directory instead.
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'request'), 'utf8'))[0], join(f.dir, 'data'))
    await assert.rejects(deleteLocalSession({ ...find(ids.prompt), id: 'ses_bad' }, f.paths, cli), /Invalid/)
  } finally {
    f.close()
  }
})

test('opencode deletion covers every subagent descendant but not forks', () => {
  const f = fixture()
  try {
    const grandchild = 'ses_d9a4da1a6ffeGrandchildAb01'
    const db = new DatabaseSync(f.sql)
    db.prepare('INSERT INTO session VALUES (?,?,NULL,?,?,?,?,?,?,?,?,NULL)').run(
      grandchild,
      'p1',
      ids.agent,
      'slug',
      f.repo,
      '',
      'Child session - 2026-12-11T15:30:00.000Z',
      '1.19.6',
      3100,
      3200
    )
    db.close()
    assert.deepEqual(sessionDescendants(f.sql, ids.root).sort(), [ids.agent, grandchild].sort())
    assert.deepEqual(sessionDescendants(f.sql, ids.agent), [grandchild])
    assert.deepEqual(sessionDescendants(f.sql, ids.fork), [])
    assert.throws(() => sessionDescendants(join(f.dir, 'missing.db'), ids.root), /database is missing/)
  } finally {
    f.close()
  }
})

const dashboardHost = '127.0.0.1:4381'
async function request(app: ReturnType<typeof createServer>, path: string, data: unknown) {
  const raw = JSON.stringify(data)
  const [client, peer] = duplexPair()
  app.emit('connection', peer)
  const result = text(client)
  client.write(
    `POST ${path} HTTP/1.0\r\nHost: ${dashboardHost}\r\nOrigin: http://${dashboardHost}\r\nX-Sheshions: 1\r\nContent-Length: ${Buffer.byteLength(raw)}\r\n\r\n${raw}`
  )
  const response = await result
  return {
    status: Number(response.split(' ')[1]),
    value: JSON.parse(response.slice(response.indexOf('\r\n\r\n') + 4))
  }
}

// The dashboard's own catalog and API, with an opencode CLI that removes the session and, unless told
// otherwise, its descendants.
async function deletion(
  f: ReturnType<typeof fixture>,
  options: { keepChildren?: boolean; cached?: boolean } = {}
) {
  const cli = join(f.dir, 'opencode-delete')
  const calls = join(f.dir, 'delete-calls')
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const id = process.argv[4]
require('node:fs').appendFileSync(${JSON.stringify(calls)}, id + '\\n')
const sql = ${JSON.stringify(!!options.keepChildren)}
  ? 'DELETE FROM session WHERE id=?'
  : 'WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT s.id FROM session s JOIN t ON s.parent_id=t.id) DELETE FROM session WHERE id IN (SELECT id FROM t)'
new (require('node:sqlite').DatabaseSync)(${JSON.stringify(f.sql)}).prepare(sql).run(id)
`,
    { mode: 0o700 }
  )
  const catalog = new Catalog(f.paths)
  const snapshot = await catalog.refresh()
  // Keep serving the first scan, as if the database changed after the dashboard read it.
  if (options.cached) catalog.refresh = async () => snapshot
  const launched: string[] = []
  const { store } = guards(() => 'absent')
  const app = createServer(
    sessionApi({
      host: dashboardHost,
      launches: store,
      canLaunch: true,
      canRename: true,
      canDelete: true,
      catalog,
      cli: () => cli,
      launch(t) {
        launched.push(t.sessionId ?? '')
      }
    })
  )
  const post = (path: string, data: unknown) => request(app, path, data)
  return {
    post,
    launched,
    store,
    remove(id: string) {
      const revision = deleteRevision(catalog.find('opencode', id)!)
      return post('/api/delete', { provider: 'opencode', id, confirm: true, revision })
    },
    invoked: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [])
  }
}

test('opencode deletion drops the subagents it removed and keeps any it left behind', async () => {
  for (const keepChildren of [false, true]) {
    const f = fixture()
    const d = await deletion(f, { keepChildren })
    try {
      assert.equal((await d.remove(ids.root)).status, 200)
      assert.deepEqual(d.invoked(), [ids.root])
      // Another tab opens the subagent before the list refreshes.
      const opened = await d.post('/api/open', { provider: 'opencode', id: ids.agent })
      if (keepChildren) assert.deepEqual([opened.status, d.launched], [200, [ids.agent]])
      else
        assert.deepEqual(
          [opened.status, opened.value.error, d.launched],
          [404, 'Session unavailable. Refresh the list.', []]
        )
      // A session without subagents still deletes.
      assert.equal((await d.remove(ids.fork)).status, 200)
      assert.deepEqual(d.invoked(), [ids.root, ids.fork])
    } finally {
      d.store.db.close()
      f.close()
    }
  }
})

test('opencode deletion is refused when its subagents cannot be listed', async () => {
  const cases: [string, RegExp][] = [
    ['missing column', /could not be checked\. The opencode session table has no parent_id column\./],
    ['missing database', /could not be checked\. The opencode database is missing: /]
  ]
  for (const [failure, error] of cases) {
    const f = fixture()
    if (failure === 'missing column') {
      const db = new DatabaseSync(f.sql)
      db.exec('ALTER TABLE session DROP COLUMN parent_id')
      db.close()
    }
    const d = await deletion(f, { cached: failure === 'missing database' })
    try {
      if (failure === 'missing database') rmSync(f.sql)
      const refused = await d.remove(ids.fork)
      assert.equal(refused.status, 409, failure)
      assert.match(refused.value.error, error)
      assert.deepEqual(d.invoked(), [], failure)
    } finally {
      d.store.db.close()
      f.close()
    }
  }
})

test('the API accepts opencode IDs only for opencode sessions and launches its CLI', async () => {
  const host = dashboardHost
  const row: Session = {
    provider: 'opencode',
    id: ids.root,
    cwd: tmpdir(),
    project: tmpdir(),
    title: 'Fix login',
    directoryExists: true,
    updatedAt: 1000,
    archived: false,
    agent: false,
    approximate: false
  }
  const launched: string[] = []
  const deleted: [string, string | undefined][] = []
  const running = new Set<string>()
  let children: string[] | Error = []
  let gate: Promise<void> | undefined
  const { store } = guards((id) => (running.has(id) ? 'running' : 'absent'))
  const app = createServer(
    sessionApi({
      host,
      launches: store,
      canLaunch: true,
      canRename: true,
      canDelete: true,
      catalog: {
        refresh: async () => ({ sessions: [row], errors: [], scannedAt: 1 }),
        find: (p, id) => (p === row.provider && id === row.id ? row : undefined),
        projectFor: (d) => d,
        rememberDirectory() {},
        setAlias() {},
        deletedWith(s) {
          if (children instanceof Error) throw children
          return s.id === ids.root ? children : []
        },
        async deleteSession(s, cli) {
          deleted.push([s.id, cli])
          await gate
        }
      },
      cli: (name) => '/usr/bin/' + name,
      launch(t) {
        launched.push(JSON.stringify([t.provider, t.mode ?? 'resume', t.cli, t.sessionId ?? null]))
      }
    })
  )
  const post = (path: string, data: unknown) => request(app, path, data)
  try {
    assert.equal((await post('/api/open', { provider: 'opencode', id: ids.root })).status, 200)
    assert.equal((await post('/api/open', { provider: 'claude', id: ids.root })).status, 400)
    assert.equal(
      (await post('/api/open', { provider: 'opencode', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).status,
      400
    )
    const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const forkInput = { provider: 'opencode', parentId: ids.root, directory: tmpdir(), requestId }
    assert.equal((await post('/api/fork', { ...forkInput, parentId: requestId })).status, 400)
    const forked = await post('/api/fork', forkInput)
    assert.equal(forked.status, 202)
    assert.equal(forked.value.sessionId, undefined)
    assert.equal(forked.value.parentId, ids.root)
    assert.deepEqual(launched, [
      JSON.stringify(['opencode', 'resume', '/usr/bin/opencode', ids.root]),
      JSON.stringify(['opencode', 'new', '/usr/bin/opencode', null])
    ])
    const tree = JSON.parse(
      await (async () => {
        const [client, peer] = duplexPair()
        app.emit('connection', peer)
        const result = text(client)
        client.write(`GET /api/tree HTTP/1.0\r\nHost: ${host}\r\n\r\n`)
        const response = await result
        return response.slice(response.indexOf('\r\n\r\n') + 4)
      })()
    )
    const revision = tree.sessions[0].deleteRevision
    store.db.exec("UPDATE launches SET record=json_set(record, '$.state', 'ended')")
    const removal = { provider: 'opencode', id: ids.root, confirm: true, revision }
    // opencode deletes the subagents too, so an open one blocks its parent's deletion.
    children = [ids.agent]
    running.add(ids.agent)
    const held = await post('/api/delete', removal)
    assert.equal(held.status, 409)
    assert.equal(held.value.error, 'Subagent session ' + ids.agent + ' is in use. opencode is already open')
    children = Error('database is locked')
    assert.match((await post('/api/delete', removal)).value.error, /could not be checked/)
    assert.deepEqual(deleted, [])
    children = [ids.agent]
    running.delete(ids.agent)
    let release = () => {}
    gate = new Promise((done) => {
      release = done
    })
    const removing = post('/api/delete', removal)
    while (!deleted.length) await new Promise((done) => setTimeout(done, 5))
    // The subagent cannot open while its parent's deletion runs.
    const opening = await post('/api/open', { provider: 'opencode', id: ids.agent })
    assert.deepEqual([opening.status, opening.value.error], [409, 'Deletion of this session is in progress.'])
    release()
    assert.equal((await removing).status, 200)
    assert.deepEqual(deleted, [[ids.root, '/usr/bin/opencode']])
  } finally {
    store.db.close()
  }
})
