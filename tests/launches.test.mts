import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { environmentForCli, pathFingerprint, targetForShim, terminalArgs } from '../server/launcher.ts'
import type { NewTarget, ShimRequest, Target } from '../server/launches.ts'
import { Launches } from '../server/launches.ts'
import { identify, isAlive, registeredSession, sessionPresence } from '../server/providers/claude/live.ts'
import { outcome } from '../web/src/launch-status.ts'

const target: Target = {
  provider: 'claude',
  sessionId: '11111111-1111-4111-8111-111111111111',
  title: 'example; "one"',
  cwd: '/tmp/project ; with spaces',
  cli: '/usr/bin/claude'
}
const owner = { pid: 10, boot: 'boot', start: '1' }
const child = { pid: 11, boot: 'boot', start: '2' }
function setup(path = ':memory:', boot = 'boot') {
  const living = new Map([
    [owner.pid, owner.start],
    [child.pid, child.start]
  ])
  const sessions = new Map<number, string>()
  const store = new Launches(path, {
    boot,
    alive: (id) => id.boot === boot && living.get(id.pid) === id.start,
    registered: (id) => sessions.get(id.pid),
    presence: (id) =>
      [...sessions.entries()].some(([pid, sid]) => sid === id && living.has(pid)) ? 'running' : 'absent',
    codexPresence: () => 'absent',
    opencodePresence: () => 'absent'
  })
  const launch = (t = target) => {
    const { token } = store.request(t)
    assert.ok(token)
    return token
  }
  function report(token: string, event: ShimRequest['event'], extra: Partial<ShimRequest> = {}) {
    return store.report({ token, event, owner, claim: 'first-shim', ...extra })
  }
  return { store, living, sessions, launch, report }
}

test('ordinary Open coalesces until claim; Retry only supersedes the named pending attempt', () => {
  const { store, launch, report } = setup()
  const first = launch()
  const id = store.status(target).id
  assert.equal(store.request(target).token, undefined)
  const second = store.request(target, 'retry', id).token!
  assert.ok(second)
  assert.equal(store.request(target, 'retry', id).token, undefined)
  assert.equal(report(first, 'claim').granted, false)
  assert.equal(report(second, 'claim').granted, true)
  assert.equal(store.status(target).count, 2)
})
test('same-shim replay returns the same grant; a duplicate tab and its reports are refused', () => {
  const { launch, report, store } = setup()
  const token = launch()
  assert.deepEqual(report(token, 'claim'), report(token, 'claim'))
  assert.equal(report(token, 'claim', { claim: 'duplicate' }).granted, false)
  assert.equal(report(token, 'failed', { claim: 'duplicate' }).granted, false)
  assert.equal(store.status(target).state, 'claimed')
})
test('Claude stays reserved from spawn through registration and owner loss, then reopens after exit', () => {
  const { store, living, sessions, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  report(token, 'started', { child, direct: true })
  assert.deepEqual(store.request(target), { reason: 'Claude has started. Waiting for session registration.' })
  living.delete(owner.pid)
  assert.equal(store.request(target).token, undefined)
  sessions.set(child.pid, target.sessionId)
  assert.equal(store.status(target).registered, true)
  assert.deepEqual(store.request(target), { reason: 'Claude is already open' })
  living.delete(child.pid)
  assert.notEqual(launch(), token)
})
test('branching releases the original session; Open checks the new active session independently', () => {
  const { store, sessions, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  report(token, 'started', { child })
  sessions.set(child.pid, 'provisional-id')
  assert.equal(store.request(target).token, undefined)
  sessions.set(child.pid, target.sessionId)
  assert.equal(store.status(target).registered, true)
  sessions.set(child.pid, 'branch-id')
  assert.ok(store.request(target).token)
  assert.equal(store.request({ ...target, sessionId: 'branch-id' }).reason, 'Claude is already open')
})
test('a target registered by the start report can branch before any status poll', () => {
  const { store, sessions, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  sessions.set(child.pid, target.sessionId)
  report(token, 'started', { child, direct: true })
  sessions.set(child.pid, 'branch-id')
  assert.ok(store.request(target).token)
})
test('refresh observes registration for every active launch without a per-row status request', () => {
  const { store, living, sessions, launch, report } = setup()
  const second = { ...target, sessionId: 'second-session' }
  const otherChild = { ...child, pid: 12 }
  living.set(otherChild.pid, otherChild.start)
  for (const [session, process] of [
    [target, child],
    [second, otherChild]
  ] as const) {
    const token = launch(session)
    report(token, 'claim')
    report(token, 'started', { child: process, direct: true })
  }
  sessions.set(child.pid, target.sessionId)
  sessions.set(otherChild.pid, second.sessionId)
  store.refreshActive()
  sessions.set(child.pid, 'new-branch')
  sessions.set(otherChild.pid, 'another-branch')
  assert.ok(store.request(target).token)
  assert.ok(store.request(second).token)
})
test('Claude opened outside the dashboard while the tab was pending wins the reservation', () => {
  const { store, sessions, launch, report } = setup()
  const token = launch()
  sessions.set(child.pid, target.sessionId)
  assert.equal(report(token, 'claim').granted, false)
  assert.equal(store.status(target).state, 'ended')
  assert.equal(store.request(target).token, undefined)
})
test('exit after a lost Claude start report keeps an uncertain reservation', () => {
  const { store, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  report(token, 'exit')
  assert.equal(store.status(target).state, 'uncertain')
  assert.equal(store.request(target).token, undefined)
})
test('an exit carrying the missing start evidence releases only a verified child that is gone', () => {
  for (const direct of [true, false]) {
    const { store, living, launch, report } = setup()
    const token = launch()
    report(token, 'claim')
    living.delete(child.pid)
    report(token, 'exit', { child, direct })
    assert.equal(store.status(target).state, direct ? 'ended' : 'uncertain')
  }
})
test('an exit report carrying a still-live child keeps the reservation', () => {
  const { store, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  report(token, 'exit', { child, direct: true })
  assert.equal(store.status(target).state, 'started')
  assert.equal(store.request(target).token, undefined)
})
test('a lost start report and dead owner require explicit release; stale releases are ignored', () => {
  const { store, living, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  living.set(owner.pid, 'new-process')
  assert.equal(store.status(target).state, 'uncertain')
  assert.equal(store.request(target).token, undefined)
  store.request(target, 'release', 'stale')
  assert.equal(store.status(target).state, 'uncertain')
  store.request(target, 'release', store.status(target).id)
  assert.ok(launch())
})
test('unverified wrapper exiting before registration leaves the session reserved', () => {
  const { store, living, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  report(token, 'started', { child, direct: false })
  living.delete(child.pid)
  report(token, 'exit')
  assert.equal(store.status(target).state, 'uncertain')
})
test('spawn failures and Windows launch errors permit a fresh Open but never revive old tokens', () => {
  const { store, launch, report } = setup()
  const first = launch()
  store.launchFailed(first, 'terminal failed')
  assert.equal(report(first, 'claim').granted, false)
  const second = launch()
  report(second, 'claim')
  report(second, 'failed', { error: 'spawn failed' })
  assert.equal(store.status(target).error, 'spawn failed')
  assert.ok(launch())
})
test('Codex holds the tab through startup and releases the original thread after its observed lock clears', () => {
  const { store, launch, report } = setup()
  const t = { ...target, provider: 'codex' as const }
  const first = launch(t)
  report(first, 'claim')
  report(first, 'started', { child })
  assert.equal(store.request(t).token, undefined)
  store.observe.codexPresence = () => 'running'
  assert.deepEqual(store.request(t), { reason: 'Codex is already open' })
  store.observe.codexPresence = () => 'unknown'
  assert.equal(store.request(t).token, undefined)
  store.observe.codexPresence = () => 'absent'
  assert.ok(store.request(t).token)
  report(first, 'exit')
  assert.equal(store.status(t).state, 'pending')
})
test('Codex status refreshes only observe locks while Open and shim claim check for all writers', () => {
  const { store, launch, report } = setup()
  const t = { ...target, provider: 'codex' as const }
  const purposes: string[] = []
  store.observe.codexPresence = (_id, purpose) => {
    purposes.push(purpose)
    return 'absent'
  }
  const token = launch(t)
  report(token, 'claim')
  assert.deepEqual(purposes, ['launch', 'launch'])
  purposes.length = 0
  report(token, 'started', { child })
  store.refreshActive()
  store.status(t)
  assert.deepEqual(purposes, ['status', 'status', 'status'])
})
test('a dashboard tab exiting does not permit Open while another Codex terminal still uses the thread', () => {
  const { store, launch, report } = setup()
  const t = { ...target, provider: 'codex' as const }
  const token = launch(t)
  report(token, 'claim')
  store.observe.codexPresence = () => 'running'
  report(token, 'started', { child })
  report(token, 'exit', { child })
  assert.equal(store.status(t).state, 'ended')
  assert.deepEqual(store.request(t), { reason: 'Codex is already open' })
  store.observe.codexPresence = () => 'absent'
  assert.ok(store.request(t).token)
})
test('an external Codex attachment between a lost claim reply and its retry refuses the shim', () => {
  const { store, launch, report } = setup()
  const t = { ...target, provider: 'codex' as const }
  const token = launch(t)
  assert.equal(report(token, 'claim').granted, true)
  store.observe.codexPresence = () => 'running'
  assert.equal(report(token, 'claim').granted, false)
  assert.equal(store.status(t).state, 'ended')
})
test('restart retains the owning claim and child reservation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-store-'))
  try {
    const path = join(dir, 'state.sqlite')
    let f = setup(path)
    const token = f.launch()
    f.report(token, 'claim')
    f.store.db.close()
    f = setup(path)
    assert.equal(f.report(token, 'claim').granted, true)
    f.report(token, 'started', { child, direct: true })
    f.store.db.close()
    f = setup(path)
    f.living.delete(owner.pid)
    assert.equal(f.store.request(target).token, undefined)
    assert.equal(f.store.status(target).state, 'started')
    f.store.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('restarting the server retains pending and uncertain attempts on the same boot', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-restart-'))
  try {
    const path = join(dir, 'state.sqlite')
    let f = setup(path)
    const token = f.launch()
    f.store.db.close()
    f = setup(path)
    assert.equal(f.store.status(target).state, 'pending')
    assert.equal(f.store.request(target).token, undefined)
    assert.equal(f.report(token, 'claim').granted, true)
    f.living.delete(owner.pid)
    assert.equal(f.store.status(target).state, 'uncertain')
    f.store.db.close()
    f = setup(path)
    assert.equal(f.store.status(target).state, 'uncertain')
    assert.equal(f.store.request(target).token, undefined)
    f.store.db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('a new boot ends old reservations including an unclaimed token and legacy owned records', () => {
  for (const state of ['pending', 'claimed', 'started', 'uncertain']) {
    const dir = mkdtempSync(join(tmpdir(), 'sheshions-boot-'))
    try {
      const path = join(dir, 'state.sqlite')
      let f = setup(path)
      const token = f.launch()
      if (state !== 'pending') f.report(token, 'claim')
      if (state === 'started') f.report(token, 'started', { child, direct: false })
      if (state === 'uncertain') f.living.delete(owner.pid)
      assert.equal(f.store.status(target).state, state)
      if (state !== 'pending') f.store.db.exec("UPDATE launches SET record=json_remove(record,'$.boot')")
      f.store.db.close()
      f = setup(path, 'new-boot')
      assert.equal(f.report(token, 'claim', { owner: { ...owner, boot: 'new-boot' } }).granted, false)
      assert.equal(f.store.status(target).state, 'ended')
      assert.ok(f.launch())
      f.store.db.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
test('only the shim sees the project path; title and bootstrap arguments survive terminal parsing', () => {
  const args = terminalArgs(target, target.sessionId, 'Ubuntu', '/usr/bin/node', '/opt/a b/shim.ts')
  assert.equal(args.includes(target.cwd), false)
  assert.ok(args.every((arg) => !arg.includes(';') && !arg.includes('"')))
  // The tab shows the folder name, but never the full working directory.
  assert.equal(args[4], 'project with spaces:example one 11111111')
  assert.equal(args[10], '~')
  assert.throws(() => terminalArgs(target, target.sessionId, 'bad;distro', '/node', '/shim'))
})

test('an old saved target uses the dashboard’s default Claude profile and PATH in a fresh tab', () => {
  const oldTarget = { ...target, claudeConfigDir: '/example/.claude' }
  const dashboard = { PATH: '/dashboard/bin:/usr/bin' }
  const tab = { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/somewhere/else', TERM: 'xterm-256color' }
  const granted = JSON.parse(JSON.stringify(targetForShim(oldTarget, dashboard)))
  const env = environmentForCli(granted, tab)
  assert.deepEqual(env, { PATH: dashboard.PATH, TERM: tab.TERM })
  assert.equal(pathFingerprint(env), pathFingerprint(dashboard))
  assert.equal(tab.CLAUDE_CONFIG_DIR, '/somewhere/else')
})

test('a dashboard using a custom Claude profile passes it to Claude', () => {
  const dashboard = { PATH: '/usr/bin', CLAUDE_CONFIG_DIR: '/example/custom-profile' }
  const granted = targetForShim(target, dashboard)
  assert.deepEqual(environmentForCli(granted, {}), dashboard)
})

test('a PID registration follows the live Linux process and ignores reused PIDs and key files', () => {
  const home = mkdtempSync(join(tmpdir(), 'sheshions-registration-'))
  try {
    const me = identify(process.pid)!
    assert.equal(isAlive(me), true)
    assert.equal(isAlive({ ...me, boot: 'previous-boot' }), false)
    const sessions = join(home, 'sessions')
    mkdirSync(sessions)
    mkdirSync(join(sessions, me.pid + '.key'))
    const path = join(sessions, me.pid + '.json')
    const row = { pid: me.pid, procStart: Number(me.start), sessionId: target.sessionId }
    writeFileSync(path, JSON.stringify(row))
    assert.equal(registeredSession(home, me), target.sessionId)
    assert.equal(sessionPresence(home, target.sessionId), 'running')
    const pidDomain =
      'linux:' + readFileSync('/etc/machine-id', 'utf8').trim() + ':' + readlinkSync('/proc/self/ns/pid')
    writeFileSync(path, JSON.stringify({ ...row, pidDomain, kind: 'bg' }))
    assert.equal(sessionPresence(home, target.sessionId), 'running')
    assert.equal(registeredSession(home, me), target.sessionId)
    writeFileSync(path, JSON.stringify({ ...row, procStart: row.procStart - 1 }))
    assert.equal(sessionPresence(home, target.sessionId), 'absent')
    writeFileSync(path, JSON.stringify({ ...row, pidDomain: 'foreign-namespace' }))
    assert.equal(registeredSession(home, me), undefined)
    assert.equal(sessionPresence(home, target.sessionId), 'unknown')
    // This PID has no entry in local /proc. Its registration still belongs to the other domain.
    const pid = 1_000_000_000
    rmSync(path)
    writeFileSync(
      join(sessions, pid + '.json'),
      JSON.stringify({ ...row, pid, pidDomain: 'foreign-namespace' })
    )
    assert.equal(sessionPresence(home, target.sessionId), 'unknown')
    assert.equal(sessionPresence(home, 'other'), 'absent')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
test('a foreign registration prevents Open and also prevents a pending shim from spawning', () => {
  const { store, launch, report } = setup()
  const token = launch()
  store.observe.presence = () => 'unknown'
  assert.equal(report(token, 'claim').granted, false)
  assert.equal(store.status(target).state, 'ended')
  const open = store.request(target)
  assert.match(open.reason ?? '', /another process namespace/)
  assert.equal(open.token, undefined)
})

test('the server observes registration after startup while the browser is idle', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { store, sessions, launch, report } = setup()
  try {
    const token = launch()
    report(token, 'claim')
    report(token, 'started', { child, direct: true })
    sessions.set(child.pid, target.sessionId)
    t.mock.timers.tick(1600)
    sessions.set(child.pid, 'branch-after-idle')
    assert.ok(store.request(target).token)
  } finally {
    store.db.close()
  }
})

test('a start report is stored before a registration read that fails', () => {
  const { store, sessions, launch, report } = setup()
  const token = launch()
  report(token, 'claim')
  const registered = store.observe.registered
  store.observe.registered = () => {
    throw Object.assign(Error('permission denied'), { code: 'EACCES' })
  }
  const started = { child, direct: true, pathFingerprint: 'path' }
  assert.throws(() => report(token, 'started', started), /permission denied/)
  const row = store.db.prepare('SELECT record FROM launches WHERE token=?').get(token)!
  const stored = JSON.parse(String(row.record))
  assert.deepEqual(
    [stored.state, stored.child, stored.direct, stored.pathFingerprint],
    ['started', child, true, 'path']
  )
  // Once the registration reads again, the stored child is the one observed.
  store.observe.registered = registered
  sessions.set(child.pid, target.sessionId)
  assert.equal(store.status(target).registered, true)
  assert.deepEqual(store.request(target), { reason: 'Claude is already open' })
})

test('a prepared launch is bound and handed off in order, and never under an ID another attempt holds', () => {
  const { store, launch, report } = setup()
  const parent = '22222222-2222-4222-8222-222222222222'
  const created = '33333333-3333-4333-8333-333333333333'
  const held = '44444444-4444-4444-8444-444444444444'
  const fork: NewTarget = {
    mode: 'new',
    provider: 'codex',
    cwd: '/tmp',
    cli: 'codex',
    title: 'Fork',
    requestId: '55555555-5555-4555-8555-555555555555',
    fork: { parentId: parent }
  }
  const stored = () => store.newSessionStatus(fork.requestId)!
  const record = (token: string) =>
    JSON.parse(String(store.db.prepare('SELECT record FROM launches WHERE token=?').get(token)!.record))
  // An ended Open attempt keeps its row, so the ID still counts as held.
  const other = launch({ ...target, provider: 'codex', sessionId: held })
  store.launchFailed(other, 'Windows Terminal failed')
  const token = store.newSession(fork)
  assert.equal(report(token, 'claim').granted, true)
  assert.deepEqual([stored().phase, record(token).ready], ['preparing', false])
  const before = record(token)
  assert.equal(report(token, 'bind', { sessionId: held }).granted, false)
  assert.deepEqual(record(token), before)
  assert.equal(report(token, 'bind', { sessionId: created }).granted, true)
  assert.equal(report(token, 'bind', { sessionId: created }).granted, true, 'a replay is granted')
  assert.deepEqual([stored().phase, stored().sessionId, record(token).ready], ['bound', created, false])
  assert.equal(report(token, 'started', { child }).granted, false, 'the handoff comes first')
  assert.equal(stored().phase, 'bound')
  assert.equal(report(token, 'ready').granted, true)
  assert.deepEqual([stored().phase, record(token).ready], ['claimed', true])
  assert.equal(report(token, 'started', { child }).granted, true)
  assert.equal(stored().phase, 'started')
})
test('a fork whose shim is lost after bind ends with its owner and still names the child', () => {
  const { store, living, report } = setup()
  const created = 'ses_d9a4da1a5ffeFc9luGti25lS3Q'
  const fork: NewTarget = {
    mode: 'new',
    provider: 'opencode',
    cwd: '/tmp',
    cli: 'opencode',
    title: 'Fork',
    requestId: '66666666-6666-4666-8666-666666666666',
    fork: { parentId: 'ses_d9b0571f0ffeI2nTmQRvwt251Y' }
  }
  const token = store.newSession(fork)
  report(token, 'claim')
  report(token, 'bind', { sessionId: created })
  living.delete(owner.pid)
  const reply = store.newSessionStatus(fork.requestId)!
  assert.deepEqual(
    (({ state, phase, endReason, sessionId }) => ({ state, phase, endReason, sessionId }))(reply),
    { state: 'ended', phase: 'ended', endReason: 'owner-lost', sessionId: created }
  )
  // The New dialog names the child it can open.
  assert.equal(
    outcome(reply, true),
    'opencode created ' +
      created +
      ', but the tab closed before the dashboard saw it open. Open it from the list.'
  )
  // The child is free to open.
  assert.ok(
    store.request({ provider: 'opencode', sessionId: created, cwd: '/tmp', cli: 'opencode', title: 'x' })
      .token
  )
})
test('the New dialog keeps a failed fork’s error and names the child it may have created', () => {
  const { store, report } = setup()
  const recovery = (id: string) => ' If the child is listed, use Open on ' + id + '.'
  const base = { mode: 'new' as const, cwd: '/tmp', title: 'Fork' }
  // A Claude fork's CLI exits with an error before the shim could identify it.
  const claude: NewTarget = {
    ...base,
    provider: 'claude',
    cli: 'claude',
    sessionId: '77777777-7777-4777-8777-777777777777',
    requestId: '88888888-8888-4888-8888-888888888888',
    fork: { parentId: target.sessionId }
  }
  const first = store.newSession(claude)
  report(first, 'claim')
  report(first, 'exit', { error: 'The fork CLI exited with status 1.' })
  const exited = store.newSessionStatus(claude.requestId)!
  assert.equal(exited.phase, 'uncertain')
  assert.equal(outcome(exited, true), 'The fork CLI exited with status 1.' + recovery(claude.sessionId!))
  // A Codex fork is created, then its handoff check finds another writer.
  const created = '99999999-9999-4999-8999-999999999999'
  const codex: NewTarget = {
    ...base,
    provider: 'codex',
    cli: 'codex',
    requestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    fork: { parentId: '22222222-2222-4222-8222-222222222222' }
  }
  const second = store.newSession(codex)
  report(second, 'claim')
  report(second, 'bind', { sessionId: created })
  store.observe.codexPresence = () => 'running'
  assert.equal(report(second, 'ready').granted, false)
  const refused = store.newSessionStatus(codex.requestId)!
  assert.deepEqual([refused.phase, refused.endReason, refused.sessionId], ['ended', 'refused', created])
  assert.ok(refused.error)
  assert.equal(outcome(refused, true), refused.error + recovery(created))
})
test('Codex Open uses the same configured home as the catalog', () => {
  const codex = { ...target, provider: 'codex' as const }
  const tab = { PATH: '/bin', CODEX_HOME: '/other/profile' }
  assert.equal(
    environmentForCli(targetForShim(codex, { PATH: '/bin', CODEX_HOME: '/catalog/profile' }), tab).CODEX_HOME,
    '/catalog/profile'
  )
  assert.equal(environmentForCli(targetForShim(codex, { PATH: '/bin' }), tab).CODEX_HOME, undefined)
})
