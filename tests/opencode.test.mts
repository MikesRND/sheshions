import assert from 'node:assert/strict'
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { duplexPair } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { sessionApi } from '../server/api.ts'
import { deleteLocalSession } from '../server/delete.ts'
import { Catalog, type Inventory, type ScanPaths, scanInventory } from '../server/inventory.ts'
import { environmentForCli, runShim, targetForShim, terminalArgs } from '../server/launcher.ts'
import type { NewTarget, Observation, ShimRequest, Target } from '../server/launches.ts'
import { Launches } from '../server/launches.ts'
import { bootId } from '../server/providers/claude/live.ts'
import { runningSessions, sessionArgument } from '../server/providers/opencode/live.ts'
import { opencodeDatabase, sessionDescendants, sessionRecorded } from '../server/providers/opencode/scan.ts'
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

// opencode 2 adds session_v2, copies each opencode 1 session into it newest ID first, and leaves the
// opencode 1 rows behind. These are the columns opencode 2.5.1 reads, in the tables it adds.
function upgrade(db: DatabaseSync) {
  db.exec(`CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text,
      parent_id text, fork_session_id text, fork_boundary text, slug text NOT NULL, directory text NOT NULL,
      path text, title text, version text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL,
      time_archived integer);
    CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL,
      seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
    CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL, time_created integer NOT NULL,
      time_updated integer NOT NULL)`)
}

test('opencode 2 lists session_v2 with the opencode 1 sessions it has not copied yet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-v2-'))
  try {
    const repo = join(dir, 'repo')
    mkdirSync(repo)
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' })
    const sql = join(dir, 'opencode.db')
    const db = database(sql)
    upgrade(db)
    db.prepare('INSERT INTO project VALUES (?,?,?,?,?,?,?)').run('p1', repo, 'git', null, 1, 1, '[]')
    // IDs sort newest first, the order of the copy.
    const v2 = {
      copied: 'ses_d9b000000001aaaaaaaaaaaaaa',
      deleted: 'ses_d9a000000001bbbbbbbbbbbbbb',
      pending: 'ses_d99000000001cccccccccccccc',
      pendingAgent: 'ses_d98000000001dddddddddddddd',
      untitled: 'ses_d97000000001eeeeeeeeeeeeee',
      fork: 'ses_d96000000001ffffffffffffff',
      agent: 'ses_d95000000001gggggggggggggg',
      // opencode 1 recorded no fork parent, and its copy has none either.
      legacyParent: 'ses_d9c000000001hhhhhhhhhhhhhh',
      legacyFork: 'ses_d9bf00000001iiiiiiiiiiiiii',
      // opencode 2 records every fork's parent, so this title is only a name.
      topic: 'ses_d94000000001jjjjjjjjjjjjjj',
      topicNamedLikeFork: 'ses_d93000000001kkkkkkkkkkkkkk'
    }
    const old = db.prepare("INSERT INTO session VALUES (?,'p1',NULL,?,'slug',?,'',?,'1.19.6',?,?,NULL)")
    old.run(v2.copied, null, repo, 'Title before the upgrade', 1000, 1100)
    old.run(v2.deleted, null, repo, 'Deleted after the copy', 2000, 2100)
    old.run(v2.pending, null, repo, 'Not copied yet', 3000, 3100)
    old.run(v2.pendingAgent, v2.pending, repo, 'Child session - 2026-12-11T15:24:26.067Z', 3500, 3600)
    old.run(v2.legacyParent, null, repo, 'Legacy plan', 500, 550)
    old.run(v2.legacyFork, null, repo, 'Legacy plan (fork #1)', 600, 650)
    const add =
      db.prepare(`INSERT INTO session_v2 (id, project_id, parent_id, fork_session_id, slug, directory,
      title, version, time_created, time_updated) VALUES (?,'p1',?,?,'slug',?,?,'2.5.1',?,?)`)
    add.run(v2.copied, null, null, repo, 'Renamed in opencode 2', 1000, 9000)
    add.run(v2.untitled, null, null, repo, null, 4000, 4100)
    add.run(v2.fork, null, v2.copied, repo, 'Renamed in opencode 2 (fork #1)', 5000, 5100)
    add.run(v2.agent, v2.untitled, null, repo, 'Explore the scan', 6000, 6100)
    add.run(v2.legacyParent, null, null, repo, 'Legacy plan', 500, 550)
    add.run(v2.legacyFork, null, null, repo, 'Legacy plan (fork #1)', 600, 650)
    add.run(v2.topic, null, null, repo, 'Topic', 7000, 7100)
    add.run(v2.topicNamedLikeFork, null, null, repo, 'Topic (fork #1)', 8000, 8100)
    const say = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,4001,4001,?)')
    say.run('msg_1', v2.untitled, 'user', 0, JSON.stringify({ text: ' Ship the\n v2  scan ' }))
    say.run(
      'msg_2',
      v2.untitled,
      'assistant',
      1,
      JSON.stringify({ content: [{ type: 'text', text: 'Done' }] })
    )
    const state = (value: object | string | null) => {
      db.exec("DELETE FROM kv WHERE key='migration.v1-v2'")
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      if (value) db.prepare("INSERT INTO kv VALUES ('migration.v1-v2',?,1,1)").run(text)
    }
    const both = [v2.legacyParent, v2.legacyFork, v2.topic, v2.topicNamedLikeFork]
    const paths = {
      claude: join(dir, 'claude'),
      codex: join(dir, 'codex'),
      opencode: sql,
      cache: join(dir, 'c.db')
    }
    const scan = async () => {
      const { sessions, errors } = await scanInventory(paths)
      assert.deepEqual(errors, [])
      return new Map(sessions.map((s) => [s.id, s]))
    }

    // The copy has reached the deleted session. Anything at or after its cursor is in session_v2 or gone.
    state({ phase: 'sessions', cursor: v2.deleted })
    let by = await scan()
    assert.deepEqual(
      [...by.keys()].sort(),
      [v2.copied, v2.pending, v2.pendingAgent, v2.untitled, v2.fork, v2.agent, ...both].sort()
    )
    assert.deepEqual(
      [by.get(v2.copied)?.title, by.get(v2.copied)?.updatedAt],
      ['Renamed in opencode 2', 9000]
    )
    assert.equal(by.get(v2.pending)?.title, 'Not copied yet')
    assert.equal(by.get(v2.pendingAgent)?.parent?.parent, v2.pending)
    // opencode 2 leaves a new session untitled until its first exchange, so its first prompt names it.
    assert.equal(by.get(v2.untitled)?.title, 'Ship the v2 scan')
    assert.equal(by.get(v2.untitled)?.project, repo)
    const fork = by.get(v2.fork)?.parent
    assert.deepEqual(
      [fork?.parent, fork?.kind, fork?.source, fork?.confidence],
      [v2.copied, 'fork', 'fork_session_id', 'recorded']
    )
    assert.deepEqual([by.get(v2.agent)?.agent, by.get(v2.agent)?.parent?.parent], [true, v2.untitled])
    // A fork opencode 1 made is still found by its title after the copy.
    const legacy = by.get(v2.legacyFork)?.parent
    assert.deepEqual(
      [legacy?.parent, legacy?.kind, legacy?.source, legacy?.confidence],
      [v2.legacyParent, 'fork', 'fork-title', 'candidate']
    )
    assert.equal(by.get(v2.topicNamedLikeFork)?.parent, undefined)
    assert.deepEqual(
      [v2.copied, v2.deleted, v2.pending, v2.untitled].map((id) => sessionRecorded(sql, id)),
      [true, false, true, true]
    )
    // opencode 2 deletes only session_v2 rows, so a session the copy has not reached cannot be deleted yet.
    assert.throws(() => sessionDescendants(sql, v2.pending), /has not finished copying this session/)
    assert.deepEqual(sessionDescendants(sql, v2.untitled), [v2.agent])
    // A fork is not a descendant: opencode session delete leaves it.
    assert.deepEqual(sessionDescendants(sql, v2.copied), [])

    // Once the copy completes, every opencode 1 row is stale.
    state({ phase: 'completed' })
    by = await scan()
    assert.deepEqual([...by.keys()].sort(), [v2.copied, v2.untitled, v2.fork, v2.agent, ...both].sort())
    assert.equal(sessionRecorded(sql, v2.pending), false)
    assert.deepEqual(sessionDescendants(sql, v2.pending), [])

    // An empty kv table means the copy has not started: no opencode 1 row counts as copied.
    state(null)
    by = await scan()
    assert.equal(by.size, 11)
    assert.equal(by.get(v2.copied)?.title, 'Renamed in opencode 2')

    // opencode 2 starts the copy over from a record it cannot parse, so a stale row may return. The scan
    // lists the rows in doubt with a warning, and Delete refuses a scope that includes one.
    for (const value of ['{"phase":"sessions"', '{"phase":"sessions","cursor":5}', '{"phase":"done"}']) {
      state(value)
      const { sessions, errors } = await scanInventory(paths)
      assert.equal(sessions.length, 11, value)
      assert.match(errors.join('\n'), /record of copying opencode 1 sessions .* is not valid/, value)
      assert.throws(() => sessionRecorded(sql, v2.deleted), /is not valid/)
      assert.throws(() => sessionDescendants(sql, v2.deleted), /is not valid/)
      assert.throws(() => sessionDescendants(sql, v2.pending), /is not valid/)
      // Deleting a copied session would leave its opencode 1 row, which the record cannot call stale.
      assert.throws(() => sessionDescendants(sql, v2.copied), /is not valid/)
      // Sessions only in session_v2 do not depend on the record.
      assert.equal(sessionRecorded(sql, v2.untitled), true)
      assert.deepEqual(sessionDescendants(sql, v2.untitled), [v2.agent])
    }

    // Without a kv table there is no record to read, which is not the same as an empty one.
    db.exec('DROP TABLE kv')
    const missing = await scanInventory(paths)
    assert.equal(missing.sessions.length, 11)
    assert.match(missing.errors.join('\n'), /could not be read: Error: no such table: kv/)
    assert.throws(() => sessionDescendants(sql, v2.deleted), /no such table: kv/)
    assert.throws(() => sessionRecorded(sql, v2.deleted), /no such table: kv/)
    assert.deepEqual(sessionDescendants(sql, v2.untitled), [v2.agent])
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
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
  options: {
    refuse?: string
    hold?: string
    helper?: string
    stubborn?: string
    zombie?: string
    v2?: boolean
    pid?: string
    silent?: boolean
  } = {}
) {
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const fs = require('node:fs')
const record = event => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n')
const args = process.argv.slice(2)
if (args[0] === 'serve') {
  const env = process.env
  // opencode 2 serves its API under /api, wraps results in data and accepts only the username opencode.
  const v2 = ${JSON.stringify(!!options.v2)}
  const user = v2 ? 'opencode' : env.OPENCODE_SERVER_USERNAME
  const expected = 'Basic ' + Buffer.from(user + ':' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
  record({ serve: args, cwd: process.cwd(), secret: env.OPENCODE_SERVER_PASSWORD.length >= 24 })
  const pid = ${JSON.stringify(options.pid ?? '')}
  if (pid) fs.writeFileSync(pid, String(process.pid))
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
        const route = v2 ? url.pathname.replace(/^\\/api(?=\\/)/, '') : url.pathname
        if (v2 && route === url.pathname) return res.writeHead(405).end('<!doctype html>')
        const call = req.method + ' ' + route.replace(/ses_\\w+/g, ':id')
        if (call === ${JSON.stringify(options.hold ?? '')}) return // Never answers.
        if (call === ${JSON.stringify(options.refuse ?? '')})
          return v2
            ? res.writeHead(400).end(JSON.stringify({ _tag: 'InvalidRequestError', message: 'Session not found', kind: 'not_found' }))
            : res.writeHead(404).end(JSON.stringify({ name: 'NotFoundError', data: { message: 'Session not found' } }))
        const session = { id: ${JSON.stringify(reply)}, title: 'x' }
        res.end(JSON.stringify(v2 ? { data: session } : session))
      })
    })
    const banner = (v2 ? '' : 'opencode ') + 'server listening on http://127.0.0.1:'
    server.listen(0, '127.0.0.1', () => console.log(banner + server.address().port))
  }
  process.on('SIGTERM', () => { record('closed'); process.exit(0) })
  const stubborn = ${JSON.stringify(options.stubborn ?? '')}
  if (stubborn) {
    // A helper in the server's process group records SIGTERM and ignores it. The server starts once it is ready.
    const code = "process.on('SIGTERM', () => require('node:fs').writeFileSync(process.argv[1] + '.term', '')); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)"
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
  // A silent server never announces that it is listening.
  const silent = ${JSON.stringify(!!options.silent)}
  const ready = setInterval(() => {
    if ((!stubborn || fs.existsSync(stubborn)) && (!zombie || exited())) {
      clearInterval(ready)
      if (silent) setInterval(() => {}, 1000)
      else listen()
    }
  }, 10)
} else record({ tui: args, cwd: process.cwd() })
`,
    { mode: 0o700 }
  )
}

test('opencode 1 and 2 create, name and fork the exact session on a private server before the TUI opens it', async () => {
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
  const versions = [false, true].flatMap((v2) => cases.map(([label, c]) => [v2, label, c] as const))
  for (const [v2, label, c] of versions) {
    const outcome = (v2 ? 'opencode 2 ' : 'opencode 1 ') + label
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
      fakeOpencode(target.cli, log, c.reply ?? child, { refuse: c.refuse, v2 })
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
      const api = v2 ? '/api' : ''
      // opencode 2 takes the new session's directory in the body.
      const created = {
        ...(c.name ? { title: name } : {}),
        ...(v2 ? { location: { directory: dir } } : {})
      }
      expected.push(
        c.fork
          ? ['POST', api + '/session/' + parent + '/fork', dir, {}]
          : ['POST', api + '/session', dir, created]
      )
      if (c.fork && c.name) expected.push(['PATCH', api + '/session/' + child, dir, { title: name }])
      expected.push('closed')
      // The TUI names its session, which is how Running finds it.
      if (success) expected.push({ tui: ['--session', child], cwd: dir })
      assert.deepEqual(events, expected, outcome)
      const bound = success || label === 'rename refused'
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

// The members of a process group that have not exited.
function groupMembers(pgid: number) {
  const members: number[] = []
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    try {
      const stat = readFileSync(join('/proc', pid, 'stat'), 'utf8')
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (Number(group) === pgid && state !== 'Z' && state !== 'X') members.push(Number(pid))
    } catch {
      /* the process exited */
    }
  }
  return members
}

async function until(condition: () => boolean, ms: number) {
  for (const limit = Date.now() + ms; !condition(); await delay(20)) if (Date.now() > limit) return false
  return true
}

test('opencode serve stops when its tab closes or the shim is interrupted during preparation', async () => {
  const shimEntry = fileURLToPath(new URL('../server/main.ts', import.meta.url))
  async function interrupt(phase: 'startup' | 'bind' | 'rename' | 'cleanup', signal: NodeJS.Signals) {
    const outcome = signal + ' during ' + phase
    const dir = mkdtempSync(join(tmpdir(), 'sheshions-opencode-interrupt '))
    const f = launcher(dir)
    const files = {
      log: join(dir, 'events.log'),
      server: join(dir, 'server.pid'),
      stubborn: join(dir, 'stubborn.pid')
    }
    // The dashboard's side of the shim socket, which holds the bind report in that phase.
    const socket = join(dir, '.local/state/sheshions/shim.sock')
    mkdirSync(dirname(socket), { recursive: true })
    const held: ServerResponse[] = []
    const dashboard = createServer(async (req, res) => {
      const report: ShimRequest = JSON.parse(await text(req))
      if (phase === 'bind' && report.event === 'bind') return held.push(res)
      const result = f.store.report(report)
      res.end(JSON.stringify(result.target ? { ...result, target: targetForShim(result.target) } : result))
    })
    dashboard.listen(socket)
    await once(dashboard, 'listening')
    let server = 0
    let shim: ChildProcess | undefined
    try {
      const target: NewTarget = {
        mode: 'new',
        provider: 'opencode',
        cwd: dir,
        cli: join(dir, 'opencode'),
        requestId: '88888888-8888-4888-8888-888888888888',
        ...(phase === 'rename' ? { name: 'Interrupted', fork: { parentId: ids.root } } : {}),
        title: 'opencode'
      }
      fakeOpencode(target.cli, files.log, ids.fork, {
        pid: files.server,
        silent: phase === 'startup',
        stubborn: phase === 'startup' || phase === 'cleanup' ? files.stubborn : undefined,
        hold: phase === 'rename' ? 'PATCH /session/:id' : undefined
      })
      const token = f.store.newSession(target)
      shim = spawn(process.execPath, [shimEntry, '--shim', token], {
        env: { ...process.env, HOME: dir },
        stdio: 'ignore'
      })
      const exited = once(shim, 'exit')
      const reached = {
        startup: () => existsSync(files.server) && existsSync(files.stubborn),
        bind: () => held.length > 0,
        rename: () => existsSync(files.log) && readFileSync(files.log, 'utf8').includes('"PATCH"'),
        // Preparation finished and is stopping the server, but a helper ignored SIGTERM.
        cleanup: () => existsSync(files.stubborn + '.term')
      }[phase]
      assert.ok(await until(reached, 10_000), outcome + ': the shim did not reach this phase.')
      server = Number(readFileSync(files.server, 'utf8'))
      // During cleanup the server has already exited, but the helper remains in its group.
      const members = groupMembers(server)
      assert.ok(phase === 'cleanup' ? members.length > 0 : members.includes(server), outcome)
      shim.kill(signal)
      assert.deepEqual(await exited, [null, signal], outcome)
      assert.ok(
        await until(() => !groupMembers(server).includes(server), 3000),
        outcome + ': opencode serve outlived its shim.'
      )
      // The group gets the same grace period as a normal stop, so a helper that ignores SIGTERM is killed.
      assert.ok(
        await until(() => groupMembers(server).length === 0, 8000),
        outcome + ': ' + groupMembers(server).join(', ') + ' outlived the shim.'
      )
    } finally {
      if (shim?.exitCode === null && shim.signalCode === null) shim.kill('SIGKILL')
      try {
        if (server) process.kill(-server, 'SIGKILL')
      } catch {
        /* the group is gone */
      }
      for (const res of held) res.destroy()
      dashboard.close()
      f.store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // The phases run together because the two with a helper that ignores SIGTERM wait out the grace period.
  const results = await Promise.allSettled([
    interrupt('startup', 'SIGHUP'),
    interrupt('bind', 'SIGINT'),
    interrupt('rename', 'SIGKILL'),
    interrupt('cleanup', 'SIGHUP')
  ])
  for (const result of results) if (result.status === 'rejected') throw result.reason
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
// otherwise, its descendants. A script replaces what the CLI does after recording the call.
async function deletion(
  f: ReturnType<typeof fixture>,
  options: {
    keepChildren?: boolean
    cached?: boolean
    table?: string
    script?: string
    scan?: (paths: ScanPaths) => Promise<Inventory>
  } = {}
) {
  const cli = join(f.dir, 'opencode-delete')
  const table = options.table ?? 'session'
  const calls = join(f.dir, 'delete-calls')
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const id = process.argv[4]
require('node:fs').appendFileSync(${JSON.stringify(calls)}, id + '\\n')
${
  options.script ??
  `const sql = ${JSON.stringify(!!options.keepChildren)}
  ? 'DELETE FROM ${table} WHERE id=?'
  : 'WITH RECURSIVE t(id) AS (SELECT ? UNION SELECT s.id FROM ${table} s JOIN t ON s.parent_id=t.id) DELETE FROM ${table} WHERE id IN (SELECT id FROM t)'
new (require('node:sqlite').DatabaseSync)(${JSON.stringify(f.sql)}).prepare(sql).run(id)`
}
`,
    { mode: 0o700 }
  )
  const catalog = new Catalog(f.paths, options.scan)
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
    catalog,
    // Confirms what the dashboard's scope request named, as the Delete dialog does.
    async remove(id: string) {
      const scope = await post('/api/delete-scope', { provider: 'opencode', id })
      if (scope.status !== 200) return scope
      return post('/api/delete', { provider: 'opencode', id, confirm: true, revision: scope.value.revision })
    },
    invoked: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [])
  }
}

test('opencode deletion drops the subagents it removed and keeps any it left behind', async () => {
  for (const keepChildren of [false, true]) {
    const f = fixture()
    const d = await deletion(f, { keepChildren })
    try {
      // The confirmation names the subagent by the title the scan found.
      const scope = await d.post('/api/delete-scope', { provider: 'opencode', id: ids.root })
      assert.deepEqual(scope.value.members, [
        { id: ids.agent, title: d.catalog.find('opencode', ids.agent)!.title }
      ])
      const deleted = await d.remove(ids.root)
      assert.deepEqual(
        [deleted.status, deleted.value],
        [
          200,
          {
            deleted: true,
            results: { [ids.root]: 'removed', [ids.agent]: keepChildren ? 'present' : 'removed' }
          }
        ]
      )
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

// A second subagent of the root session, beside ids.agent.
const sibling = 'ses_d9a4da1a7ffeSiblingAgent01'
function addSibling(f: ReturnType<typeof fixture>) {
  const db = new DatabaseSync(f.sql)
  db.prepare('INSERT INTO session VALUES (?,?,NULL,?,?,?,?,?,?,?,?,NULL)').run(
    sibling,
    'p1',
    ids.root,
    'slug',
    f.repo,
    '',
    'Child session - 2026-12-11T15:31:00.000Z',
    '1.19.6',
    3300,
    3400
  )
  db.close()
}
// A CLI step that removes one subagent, as opencode does before it fails partway.
const removeAgent = (f: ReturnType<typeof fixture>) =>
  `new (require('node:sqlite').DatabaseSync)(${JSON.stringify(f.sql)}).prepare('DELETE FROM session WHERE id=?').run(${JSON.stringify(ids.agent)})`
const open = (d: Awaited<ReturnType<typeof deletion>>, id: string) =>
  d.post('/api/open', { provider: 'opencode', id })
const unavailable = [404, 'Session unavailable. Refresh the list.']

test('a partly failed opencode deletion drops the subagent it removed and keeps the survivors available', async () => {
  const f = fixture()
  addSibling(f)
  const d = await deletion(f, {
    script: removeAgent(f) + "\nconsole.error('Error: database is locked')\nprocess.exit(1)"
  })
  try {
    const failed = await d.remove(ids.root)
    assert.equal(failed.status, 400)
    assert.deepEqual(failed.value, {
      error: 'opencode could not delete the session. Error: database is locked',
      results: { [ids.root]: 'present', [ids.agent]: 'removed', [sibling]: 'present' }
    })
    // Another tab acts before the list refreshes.
    const gone = await open(d, ids.agent)
    assert.deepEqual([gone.status, gone.value.error], unavailable)
    for (const id of [ids.root, sibling]) assert.equal((await open(d, id)).status, 200)
    assert.deepEqual(d.launched, [ids.root, sibling])
    const listed = new Set((await d.catalog.refresh()).sessions.map((s) => s.id))
    assert.deepEqual([listed.has(ids.root), listed.has(sibling), listed.has(ids.agent)], [true, true, false])
  } finally {
    d.store.db.close()
    f.close()
  }
})

test('sessions an opencode deletion cannot confirm stay unavailable until a later scan lists them', async (t) => {
  const failures = [
    {
      name: 'unreadable database',
      // The CLI fails partway and leaves a database that cannot be read back.
      script: (
        f: ReturnType<typeof fixture>
      ) => `require('node:fs').renameSync(${JSON.stringify(f.sql)}, ${JSON.stringify(f.sql + '.aside')})
require('node:fs').writeFileSync(${JSON.stringify(f.sql)}, 'not a database')`,
      restore: (f: ReturnType<typeof fixture>) => renameSync(f.sql + '.aside', f.sql)
    },
    {
      name: 'unreachable database',
      // The database still exists, but the dashboard cannot reach its directory.
      script: (f: ReturnType<typeof fixture>) =>
        `require('node:fs').chmodSync(${JSON.stringify(dirname(f.sql))}, 0)`,
      restore: (f: ReturnType<typeof fixture>) => chmodSync(dirname(f.sql), 0o755)
    }
  ]
  for (const failure of failures) {
    if (failure.name === 'unreachable database' && process.getuid?.() === 0) {
      t.diagnostic('root ignores directory permissions, so the unreachable case is skipped')
      continue
    }
    const f = fixture()
    addSibling(f)
    const d = await deletion(f, {
      script: `${removeAgent(f)}
${failure.script(f)}
console.error('Error: disk I/O error')
process.exit(1)`
    })
    try {
      const failed = await d.remove(ids.root)
      assert.match(failed.value.error, /disk I\/O error/, failure.name)
      assert.deepEqual(
        failed.value.results,
        { [ids.root]: 'unknown', [ids.agent]: 'unknown', [sibling]: 'unknown' },
        failure.name
      )
      for (const id of [ids.root, ids.agent, sibling]) {
        const refused = await open(d, id)
        assert.deepEqual([refused.status, refused.value.error], unavailable, failure.name + ' ' + id)
      }
      assert.deepEqual(d.launched, [])
      failure.restore(f)
      await d.catalog.refresh()
      assert.equal((await open(d, sibling)).status, 200, failure.name)
      assert.equal((await open(d, ids.agent)).status, 404, failure.name)
    } finally {
      try {
        chmodSync(dirname(f.sql), 0o755)
      } catch {
        /* already restored */
      }
      d.store.db.close()
      f.close()
    }
  }
})

test('an opencode deletion evicts what it removed only after a scan already in flight finishes', async () => {
  const f = fixture()
  addSibling(f)
  const started = join(f.dir, 'cli-started')
  const proceed = join(f.dir, 'cli-proceed')
  // Scans pass straight through until the test holds one after it has read the database.
  let hold: { read: () => void; released: Promise<void> } | undefined
  const scan = async (paths: ScanPaths) => {
    const snapshot = await scanInventory(paths)
    if (hold) {
      hold.read()
      await hold.released
    }
    return snapshot
  }
  const d = await deletion(f, {
    scan,
    script: `const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(started)}, '')
while (!fs.existsSync(${JSON.stringify(proceed)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
${removeAgent(f)}
console.error('Error: interrupted')
process.exit(1)`
  })
  try {
    const response = d.remove(ids.root)
    for (let i = 0; i < 1000 && !existsSync(started); i++) await delay(10)
    assert.ok(existsSync(started), 'the delete CLI did not start')
    let release!: () => void
    const read = new Promise<void>((done) => {
      hold = { read: done, released: new Promise((resume) => (release = resume)) }
    })
    // This scan reads the subagent before the CLI removes it, and finishes only after the CLI has failed.
    const stale = d.catalog.refresh()
    await read
    writeFileSync(proceed, '')
    const early = await Promise.race([response.then(() => 'settled'), delay(500).then(() => 'waiting')])
    assert.equal(early, 'waiting')
    release()
    await stale
    const failed = await response
    assert.deepEqual(
      [failed.status, failed.value.results],
      [400, { [ids.root]: 'present', [ids.agent]: 'removed', [sibling]: 'present' }]
    )
    const gone = await open(d, ids.agent)
    assert.deepEqual([gone.status, gone.value.error], unavailable)
    assert.equal((await open(d, sibling)).status, 200)
  } finally {
    d.store.db.close()
    f.close()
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

test('opencode 2 deletion is refused before the CLI runs while a session’s opencode 1 row would remain', async () => {
  const f = fixture()
  const native = 'ses_d97000000001eeeeeeeeeeeeee'
  const nativeAgent = 'ses_d95000000001gggggggggggggg'
  const db = new DatabaseSync(f.sql)
  upgrade(db)
  // A session in both tables with no subagents, and two sessions only opencode 2 has.
  const columns = 'id, project_id, parent_id, slug, directory, title, version, time_created, time_updated'
  const copy = () =>
    db
      .prepare(`INSERT INTO session_v2 (${columns}) SELECT ${columns} FROM session WHERE id=?`)
      .run(ids.prompt)
  copy()
  const add = db.prepare(`INSERT INTO session_v2 (${columns}) VALUES (?,'p1',?,'slug',?,?,'2.5.1',5000,5100)`)
  add.run(native, null, f.repo, 'Native session')
  add.run(nativeAgent, native, f.repo, 'Native subagent')
  const record = (value: string | null) => {
    db.exec("DELETE FROM kv WHERE key='migration.v1-v2'")
    if (value !== null) db.prepare("INSERT INTO kv VALUES ('migration.v1-v2',?,1,1)").run(value)
  }
  const cursor = (id: string) => JSON.stringify({ phase: 'sessions', cursor: id })
  record(null)
  const d = await deletion(f, { table: 'session_v2' })
  try {
    // opencode 2 would delete only the session_v2 row. The confirmation could not call the opencode 1 row
    // stale while the record is invalid, and would find it still due to be copied before the copy reaches it.
    const cases: [string, string | null, RegExp][] = [
      ['invalid record', '{"phase":"sessions","cursor":5}', /is not valid/],
      ['copy not started', null, /has not finished copying this session/],
      ['cursor not reached', cursor(ids.root), /has not finished copying this session/]
    ]
    for (const [label, value, error] of cases) {
      record(value)
      const refused = await d.remove(ids.prompt)
      assert.deepEqual([refused.status, d.invoked()], [409, []], label)
      assert.match(
        refused.value.error,
        /^Delete is blocked because the sessions it would remove could not be checked\./
      )
      assert.match(refused.value.error, error, label)
      // The same session, once its copy is gone, could not be confirmed deleted.
      db.prepare('DELETE FROM session_v2 WHERE id=?').run(ids.prompt)
      if (value?.includes(':5')) assert.throws(() => sessionRecorded(f.sql, ids.prompt), error)
      else assert.equal(sessionRecorded(f.sql, ids.prompt), true, label)
      copy()
    }
    // Once the copy has passed it, the opencode 1 row is stale and the session deletes.
    record(cursor(ids.prompt))
    assert.equal((await d.remove(ids.prompt)).status, 200)
    assert.deepEqual(d.invoked(), [ids.prompt])
    const gone = async (id: string) => {
      const opened = await d.post('/api/open', { provider: 'opencode', id })
      assert.deepEqual([opened.status, d.launched], [404, []], id)
    }
    await gone(ids.prompt)
    // A session only opencode 2 has deletes even while the record is invalid, along with its subagent.
    record('{"phase":"sessions","cursor":5}')
    assert.equal((await d.remove(native)).status, 200)
    assert.deepEqual(d.invoked(), [ids.prompt, native])
    await gone(nativeAgent)
  } finally {
    db.close()
    d.store.db.close()
    f.close()
  }
})

test('opencode 2 deletion waits until the copy has reached every subagent', async () => {
  const f = fixture()
  const db = new DatabaseSync(f.sql)
  upgrade(db)
  // The copy runs newest ID first, so a subagent, newer than its parent, is copied after it.
  const columns = 'id, project_id, parent_id, slug, directory, title, version, time_created, time_updated'
  const copy = (id: string) =>
    db.prepare(`INSERT INTO session_v2 (${columns}) SELECT ${columns} FROM session WHERE id=?`).run(id)
  const cursor = (id: string) =>
    db
      .prepare("INSERT OR REPLACE INTO kv VALUES ('migration.v1-v2',?,1,1)")
      .run(JSON.stringify({ phase: 'sessions', cursor: id }))
  copy(ids.root)
  cursor(ids.root)
  const d = await deletion(f, { table: 'session_v2' })
  try {
    // opencode 2 would delete the parent and leave the subagent to be copied with a deleted parent.
    const refused = await d.remove(ids.root)
    assert.deepEqual([refused.status, d.invoked()], [409, []])
    assert.match(refused.value.error, /has not finished copying this session and its subagents/)
    // Once the copy has reached the subagent, deleting the parent removes both.
    copy(ids.agent)
    cursor(ids.agent)
    assert.equal((await d.remove(ids.root)).status, 200)
    assert.deepEqual(d.invoked(), [ids.root])
    for (const id of [ids.root, ids.agent]) {
      assert.equal(sessionRecorded(f.sql, id), false, id)
      const opened = await d.post('/api/open', { provider: 'opencode', id })
      assert.deepEqual([opened.status, d.launched], [404, []], id)
    }
  } finally {
    db.close()
    d.store.db.close()
    f.close()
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
        search: async () => ({ hits: [], skipped: 0 }),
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
          return { results: { [s.id]: 'removed' } }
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
    store.db.exec("UPDATE launches SET record=json_set(record, '$.state', 'ended')")
    // The confirmation names the subagents opencode would delete too, by title where the list has one.
    children = [ids.agent]
    const scope = await post('/api/delete-scope', { provider: 'opencode', id: ids.root })
    assert.equal(scope.status, 200)
    assert.deepEqual(scope.value.members, [{ id: ids.agent }])
    assert.equal(scope.value.title, 'Fix login')
    const removal = { provider: 'opencode', id: ids.root, confirm: true, revision: scope.value.revision }
    // A revision that does not cover the subagents, or one that misses a later subagent, is refused.
    const changed = [409, 'The session changed. Review it and confirm deletion again.']
    for (const [members, revision] of [
      [[ids.agent], tree.sessions[0].deleteRevision],
      [[ids.agent, ids.fork], removal.revision]
    ] as const) {
      children = [...members]
      const refused = await post('/api/delete', { ...removal, revision })
      assert.deepEqual([refused.status, refused.value.error], changed)
    }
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
