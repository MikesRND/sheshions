import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  type Attempt,
  decode,
  type Evidence,
  encode,
  type Facts,
  type LaunchEvent,
  type Outcome,
  phase,
  prepared,
  type ShimRequest,
  step
} from '../server/launch-machine.ts'
import {
  type Action,
  Launches,
  type LaunchTarget,
  launchAdapter,
  type NewTarget,
  type Observation,
  type Target
} from '../server/launches.ts'
import type { ProcessId } from '../server/providers/claude/live.ts'
import { type Provider, validSessionId } from '../shared/model.ts'

const providers: Provider[] = ['claude', 'codex', 'opencode']
const ids: Record<Provider, string> = {
  claude: '11111111-1111-4111-8111-111111111111',
  codex: '22222222-2222-4222-8222-222222222222',
  opencode: 'ses_d9b0571f0ffeI2nTmQRvwt251Y'
}
const fresh: Record<Provider, string> = {
  claude: '33333333-3333-4333-8333-333333333333',
  codex: '44444444-4444-4444-8444-444444444444',
  opencode: 'ses_d9a4da1a5ffeFc9luGti25lS3Q'
}
// Valid IDs no other attempt holds.
const other: Record<Provider, string> = {
  claude: '55555555-5555-4555-8555-555555555555',
  codex: '66666666-6666-4666-8666-666666666666',
  opencode: 'ses_d9a4da1caffeTzulZB2o9V6aG4'
}
const owner = { pid: 10, boot: 'boot', start: '1' }
const child = { pid: 11, boot: 'boot', start: '2' }

function openTarget(provider: Provider): Target {
  return { provider, sessionId: ids[provider], cwd: '/tmp', cli: provider, title: 'Example' }
}
// A prepared New target: a named Codex thread or any opencode session, before or after it is bound.
function preparedTarget(provider: 'codex' | 'opencode', sessionId?: string): NewTarget {
  const base = { mode: 'new' as const, cwd: '/tmp', cli: provider, title: 'Example', requestId: 'r1' }
  return { ...base, provider, name: 'Named', fork: { parentId: ids[provider] }, sessionId }
}

type Shape =
  | 'pending'
  | 'new'
  | 'claimed'
  | 'preparing'
  | 'bound'
  | 'handed'
  | 'legacy'
  | 'started'
  | 'running'
  | 'uncertain'
  | 'ended'
// An attempt in one of the shapes the store keeps. `new` is a pending prepared target. `preparing` is a claim
// from before the ready field, `bound` a claim bound and waiting for the handoff, `handed` one past it, and
// `legacy` a bound claim from before the ready field.
function shaped(provider: Provider, shape: Shape): Attempt {
  const prep = ['new', 'preparing', 'bound', 'handed', 'legacy'].includes(shape)
  const id = shape === 'bound' || shape === 'handed' || shape === 'legacy' ? fresh[provider] : undefined
  const target: LaunchTarget = prep ? preparedTarget(provider as 'codex', id) : openTarget(provider)
  const a: Attempt = { id: 'a1', token: 't1', target, state: 'pending', boot: 'boot' }
  if (shape === 'pending' || shape === 'new') return a
  const claimed: Attempt = { ...a, state: 'claimed', owner, claim: 'c' }
  if (shape === 'claimed' || shape === 'preparing' || shape === 'legacy') return claimed
  if (prep) return { ...claimed, ready: shape === 'handed' }
  if (shape === 'uncertain' || shape === 'ended') return { ...claimed, state: shape }
  return { ...claimed, state: 'started', child, direct: false, registered: shape === 'running' }
}

type World = {
  owner?: boolean
  child?: boolean
  reporter?: boolean
  evidence?: Evidence
  blocked?: boolean
  boot?: string
}
// Each provider's own watch and survivor facts, with the probes answered by the row.
function facts(provider: Provider, world: World = {}) {
  const real = launchAdapter({} as Observation, provider)
  const checks: string[] = []
  const f: Facts = {
    watch: real.watch,
    survivorsVisible: real.survivorsVisible,
    boot: world.boot ?? 'boot',
    alive: (p) =>
      p.pid === owner.pid && p.start === owner.start
        ? (world.owner ?? true)
        : p.pid === child.pid
          ? (world.child ?? true)
          : (world.reporter ?? true),
    evidence: () => world.evidence ?? 'none',
    check: (_target, action) => {
      checks.push(action)
      return world.blocked ? 'blocked' : undefined
    }
  }
  return { f, checks }
}
const shim = (event: ShimRequest['event'], extra: Partial<ShimRequest> = {}): LaunchEvent => ({
  type: 'report',
  report: { event, token: 't1', claim: 'c', owner, ...extra }
})
const ask =
  (action: Action, expected?: string): ((p: Provider) => LaunchEvent) =>
  (p) => ({
    type: 'request',
    action,
    expected,
    target: openTarget(p)
  })

const visible = (p: Provider) => p !== 'claude'
// Only Codex and opencode prepare a session before the CLI opens it.
const prep: Provider[] = ['codex', 'opencode']
const blocked: World = { blocked: true }
const none: World = {}
const observe: LaunchEvent = { type: 'observe' }
const failedTab: LaunchEvent = { type: 'tab-failed', error: 'tab' }
const bindNew = (p: Provider) => shim('bind', { sessionId: fresh[p] })
// The store found another attempt under the ID.
const bindHeld = (p: Provider): LaunchEvent => ({
  type: 'report',
  report: { event: 'bind', token: 't1', claim: 'c', owner, sessionId: fresh[p] },
  held: true
})
const start = shim('started', { child })
const ended = (p: Provider, reason: string, otherwise: string) =>
  visible(p) ? 'ended end=' + reason : otherwise

// An expectation is a list of words. A state, or `same` for the very attempt given; `granted` or `refused`;
// `target`, `create`, `rekey` and `observe` when the outcome carries one, which it must not otherwise; `busy`
// for the provider's message for a starting or running CLI; `registered` and `unregistered`; and
// `reason=`, `error=`, `checks=`, `phase=`, `ready=` and `end=` for exact values. Every attempt the machine
// returns must have exactly the `end=` reason given, so each row that ends one names why.
type Expect = string | ((p: Provider) => string)
type Row = [
  name: string,
  from: Shape | 'none',
  event: LaunchEvent | ((p: Provider) => LaunchEvent),
  Expect,
  World?,
  Provider[]?
]
const rows: Row[] = [
  // Server events
  ['Open with nothing reserved', 'none', ask('open'), 'create checks=1'],
  ['Open blocked by the provider', 'none', ask('open'), 'reason=blocked', blocked],
  ['Open coalesces with a pending tab', 'pending', ask('open'), 'same checks=1'],
  ['Open while starting', 'started', ask('open'), 'same busy checks=0'],
  ['Open while running', 'running', ask('open'), 'same busy checks=0'],
  ['Open after the attempt ended', 'ended', ask('open'), 'same create'],
  ['Open while uncertain', 'uncertain', ask('open'), 'same checks=1'],
  ['Retry the named pending attempt', 'pending', ask('retry', 'a1'), 'superseded create'],
  ['Retry another attempt', 'pending', ask('retry', 'other'), 'same checks=0'],
  ['Retry after claim', 'claimed', ask('retry', 'a1'), 'same checks=0'],
  ['Release the named uncertain attempt', 'uncertain', ask('release', 'a1'), 'ended end=released checks=0'],
  ['Release another attempt', 'uncertain', ask('release', 'other'), 'same'],
  ['Release a claimed attempt', 'claimed', ask('release', 'a1'), 'same'],
  ['Windows Terminal fails', 'pending', failedTab, 'ended end=tab-failed error=tab'],
  ['A late tab failure after claim', 'claimed', failedTab, 'same'],
  // Shim events
  ['Claim runs the provider check', 'pending', shim('claim'), 'claimed granted target checks=1'],
  [
    'Claim refused by the check',
    'pending',
    shim('claim'),
    'ended end=refused refused error=blocked',
    blocked
  ],
  ['Claim replay runs the check again', 'claimed', shim('claim'), 'same granted target checks=1'],
  ['Claim replay refused by the check', 'claimed', shim('claim'), 'ended end=refused refused', blocked],
  [
    'A preparer claims without the check',
    'new',
    shim('claim'),
    'claimed phase=preparing ready=false granted target checks=0',
    blocked,
    prep
  ],
  ['Claim replay while preparing', 'preparing', shim('claim'), 'same granted target checks=0', blocked, prep],
  ['Claim replay after bind', 'bound', shim('claim'), 'same granted target checks=0', blocked, prep],
  ['Claim replay after start', 'started', shim('claim'), 'same granted target checks=0', blocked],
  ['A duplicate tab claims', 'claimed', shim('claim', { claim: 'other' }), 'same refused'],
  ['Another owner reports', 'started', shim('exit', { owner: { ...owner, start: 'x' } }), 'same refused'],
  [
    'A dead shim reports',
    'pending',
    shim('claim', { owner: { ...owner, pid: 99 } }),
    'same refused checks=0',
    { reporter: false }
  ],
  ['Claim after the attempt ended', 'ended', shim('claim'), 'same refused'],
  ['Start before claim', 'pending', start, 'same refused'],
  // A preparing claim from before the ready field gains it at bind.
  ['Bind a new ID', 'preparing', bindNew, 'claimed phase=bound ready=false granted rekey', none, prep],
  ['Bind an ID another attempt holds', 'preparing', bindHeld, 'same refused', none, prep],
  ['Bind the parent', 'preparing', (p) => shim('bind', { sessionId: ids[p] }), 'same refused', none, prep],
  ['Bind an invalid ID', 'preparing', shim('bind', { sessionId: 'x' }), 'same refused', none, prep],
  ['Bind replay', 'bound', bindNew, 'same granted', none, prep],
  ['Bind replay is not a second holder', 'bound', bindHeld, 'same granted', none, prep],
  ['Bind a second ID', 'bound', (p) => shim('bind', { sessionId: other[p] }), 'same refused', none, prep],
  ['Bind an Open attempt', 'claimed', bindNew, 'same refused'],
  [
    'Ready runs the provider check',
    'bound',
    shim('ready'),
    'claimed phase=claimed ready=true granted target checks=1',
    none,
    prep
  ],
  [
    'Ready refused by the check',
    'bound',
    shim('ready'),
    'ended end=refused refused error=blocked',
    blocked,
    prep
  ],
  ['Ready replay after the handoff', 'handed', shim('ready'), 'same granted target checks=1', none, prep],
  [
    'Ready for a bound claim from before the ready field',
    'legacy',
    shim('ready'),
    'claimed ready=true granted target checks=1',
    none,
    prep
  ],
  ['Ready before bind', 'preparing', shim('ready'), 'same refused', none, prep],
  ['Ready for an Open attempt', 'claimed', shim('ready'), 'same refused'],
  // The store saves an accepted start before it observes it, so the machine reads no probe here.
  ['Started', 'claimed', start, 'started unregistered granted observe', { evidence: 'target' }],
  ['Started before bind', 'preparing', start, 'same refused', none, prep],
  ['Started before ready', 'bound', start, 'same refused', none, prep],
  ['Started after the handoff', 'handed', start, 'started granted observe', none, prep],
  // It may already have passed ready, so its start is accepted.
  [
    'Started from a bound claim from before the ready field',
    'legacy',
    start,
    'started granted observe',
    none,
    prep
  ],
  ['Started without a child', 'claimed', shim('started'), 'same refused'],
  ['Started replay', 'started', start, 'same granted'],
  ['Exit before any child', 'claimed', shim('exit'), (p) => ended(p, 'exited', 'uncertain') + ' granted'],
  ['Spawn failure', 'claimed', shim('failed', { error: 'spawn' }), 'ended end=failed error=spawn granted'],
  [
    'Exit carrying a live child',
    'claimed',
    shim('exit', { child }),
    (p) => ended(p, 'exited', 'started') + ' granted'
  ],
  ['Exit after start', 'started', shim('exit'), (p) => ended(p, 'exited', 'same') + ' granted'],
  [
    'A failure report after start',
    'started',
    shim('failed', { error: 'x' }),
    (p) => ended(p, 'exited', 'started') + ' error=x granted'
  ],
  [
    'Exit after start, CLI gone',
    'started',
    shim('exit'),
    (p) => ended(p, 'exited', 'uncertain') + ' granted',
    { child: false }
  ],
  ['A preparer fails', 'preparing', shim('failed', { error: 'x' }), 'ended end=failed granted', none, prep],
  ['A bound preparer fails', 'bound', shim('failed', { error: 'x' }), 'ended end=failed granted', none, prep],
  // No CLI can have spawned, so a child named before the handoff is ignored.
  [
    'A child reported before the handoff',
    'bound',
    shim('exit', { child }),
    'ended end=exited granted',
    none,
    prep
  ],
  // Observations
  ['A new boot ends a pending tab', 'pending', observe, 'ended end=boot', { boot: 'next' }],
  ['A new boot ends a claim', 'claimed', observe, 'ended end=boot', { boot: 'next' }],
  ['A new boot ends a bound claim', 'bound', observe, 'ended end=boot', { boot: 'next' }, prep],
  ['A new boot ends a started CLI', 'started', observe, 'ended end=boot', { boot: 'next' }],
  ['A new boot ends an uncertain tab', 'uncertain', observe, 'ended end=boot', { boot: 'next' }],
  ['A new boot leaves an ended attempt', 'ended', observe, 'same', { boot: 'next' }],
  [
    'The owner of a claim is gone',
    'claimed',
    observe,
    (p) => ended(p, 'owner-lost', 'uncertain'),
    { owner: false }
  ],
  ['The owner of a preparer is gone', 'preparing', observe, 'ended end=owner-lost', { owner: false }, prep],
  ['The owner of a bound claim is gone', 'bound', observe, 'ended end=owner-lost', { owner: false }, prep],
  ['The owner is gone after the handoff', 'handed', observe, 'ended end=owner-lost', { owner: false }, prep],
  [
    'The shim is gone after start',
    'started',
    observe,
    (p) => (p === 'claude' ? 'same' : 'ended end=exited'),
    { owner: false }
  ],
  [
    'The CLI is gone after start',
    'started',
    observe,
    (p) => ({ claude: 'uncertain', codex: 'same', opencode: 'ended end=exited' })[p],
    { child: false }
  ],
  ['A running CLI is gone', 'running', observe, 'ended end=exited', { owner: false, child: false }],
  ['The provider shows the target', 'started', observe, 'started registered', { evidence: 'target' }],
  ['Another session before the target', 'started', observe, 'same', { evidence: 'released' }],
  ['The running CLI switched away', 'running', observe, 'ended end=switched', { evidence: 'released' }],
  ['An unknown probe changes nothing', 'running', observe, 'same', { evidence: 'unknown' }],
  ['Uncertain waits for Release', 'uncertain', observe, 'same', { owner: false, child: false }]
]

test('every launch transition, refusals included, matches the table for each provider', () => {
  for (const [name, shape, event, expect, world, only] of rows)
    for (const p of only ?? providers) {
      const from = shape === 'none' ? undefined : shaped(p, shape)
      const { f, checks } = facts(p, world)
      const e = typeof event === 'function' ? event(p) : event
      const out: Outcome = step(from, e, f)
      const words = (typeof expect === 'function' ? expect(p) : expect).split(' ')
      const label = `${name} (${p}): ${words.join(' ')}`
      const value = (key: string) => words.find((w) => w.startsWith(key + '='))?.slice(key.length + 1)
      const has = (word: string) => words.includes(word)
      if (has('same')) assert.equal(out.attempt, from, label)
      const state = words.find((w) =>
        ['pending', 'claimed', 'started', 'uncertain', 'ended', 'superseded'].includes(w)
      )
      if (state) assert.equal(out.attempt?.state, state, label)
      if (has('registered') || has('unregistered'))
        assert.equal(!!out.attempt?.registered, has('registered'), label)
      if (has('granted') || has('refused')) assert.equal(out.granted, has('granted'), label)
      assert.equal(!!out.observe, has('observe'), label)
      assert.equal(!!out.target, has('target'), label)
      assert.equal(!!out.create, has('create'), label)
      assert.equal(out.reason, has('busy') ? busy(p, shape === 'running') : value('reason'), label)
      if (value('error')) assert.equal(out.attempt?.error, value('error'), label)
      if (value('checks')) assert.equal(checks.length, Number(value('checks')), label)
      if (value('phase')) assert.equal(out.attempt && phase(out.attempt), value('phase'), label)
      if (value('ready')) assert.equal(String(out.attempt?.ready), value('ready'), label)
      assert.equal(out.attempt?.endReason, value('end'), label)
      const bound = e.type === 'report' ? e.report.sessionId : undefined
      assert.equal(out.rekey, has('rekey') ? bound : undefined, label)
      if (has('rekey')) assert.equal(out.attempt?.target.sessionId, bound, label)
      // The machine never changes the attempt it was given.
      if (from) assert.deepEqual(from, shaped(p, shape as Shape), label)
    }
})
const busy = (p: Provider, registered: boolean) =>
  p === 'opencode'
    ? 'opencode is already open'
    : p === 'codex'
      ? registered
        ? 'Codex is already open'
        : 'A dashboard tab has already started for this Codex session.'
      : registered
        ? 'Claude is already open'
        : 'Claude has started. Waiting for session registration.'

test('each provider adapter reads its own probes for evidence and the full check', () => {
  const calls: string[] = []
  let answer = 'absent'
  // Each probe records its call and answers with the value under test.
  const probe =
    <T,>(name: (...args: string[]) => string, value: () => T) =>
    (...args: string[]) => {
      calls.push(name(...args))
      return value()
    }
  const observe = {
    boot: 'boot',
    alive: () => true,
    registered: probe(
      () => 'registered',
      () => (answer === 'other' ? 'other' : answer === 'target' ? ids.claude : undefined)
    ),
    presence: probe(
      () => 'presence',
      () => answer
    ),
    codexPresence: probe(
      (_id, purpose) => 'codex ' + purpose,
      () => answer
    ),
    opencodePresence: probe(
      () => 'opencode',
      () => answer
    )
  } as unknown as Observation
  const evidence = (p: Provider, value: string) => {
    answer = value
    calls.length = 0
    return [launchAdapter(observe, p).evidence(shaped(p, 'started')), ...calls]
  }
  assert.deepEqual(evidence('claude', 'target'), ['target', 'registered'])
  assert.deepEqual(evidence('claude', 'other'), ['released', 'registered'])
  assert.deepEqual(evidence('claude', 'none'), ['none', 'registered'])
  assert.deepEqual(evidence('codex', 'running'), ['target', 'codex status'])
  assert.deepEqual(evidence('codex', 'absent'), ['released', 'codex status'])
  assert.deepEqual(evidence('codex', 'unknown'), ['unknown', 'codex status'])
  // opencode's own child names the target, so evidence needs no probe.
  assert.deepEqual(evidence('opencode', 'absent'), ['target'])
  const unbound = { ...shaped('codex', 'started'), target: preparedTarget('codex') }
  calls.length = 0
  assert.deepEqual([launchAdapter(observe, 'codex').evidence(unbound), ...calls], ['none'])
  const check = (p: Provider, value: string, action: 'Open' | 'Delete' = 'Open') => {
    answer = value
    calls.length = 0
    return [launchAdapter(observe, p).check(openTarget(p), action), ...calls]
  }
  assert.deepEqual(check('claude', 'running'), ['Claude is already open', 'presence'])
  assert.deepEqual(check('codex', 'running'), ['Codex is already open', 'codex launch'])
  assert.deepEqual(check('opencode', 'running'), ['opencode is already open', 'opencode'])
  assert.deepEqual(check('claude', 'absent'), [undefined, 'presence'])
  assert.match(
    String(check('claude', 'unknown', 'Delete')[0]),
    /^Delete is blocked .*another process namespace/
  )
  assert.match(String(check('codex', 'unknown')[0]), /^Open is blocked .*writer lock/)
  assert.match(String(check('opencode', 'unknown', 'Delete')[0]), /^Delete is blocked .*opencode processes/)
  // Fresh Codex and opencode sessions have nothing to check until they are bound.
  calls.length = 0
  assert.equal(launchAdapter(observe, 'opencode').check(preparedTarget('opencode'), 'Open'), undefined)
  assert.deepEqual(calls, [])
  const [claude, codex, opencode] = providers.map((p) => launchAdapter(observe, p))
  assert.deepEqual([claude.watch, codex.watch, opencode.watch], [['child'], ['owner'], ['owner', 'child']])
  assert.deepEqual(
    [claude.survivorsVisible, codex.survivorsVisible, opencode.survivorsVisible],
    [false, true, true]
  )
})

test('every stored record shape decodes to its phase and new records read back unchanged', () => {
  const base = { id: 'a', token: 't', owner, claim: 'c' }
  const newCodex = (extra: object) => ({
    mode: 'new',
    provider: 'codex',
    cwd: '/',
    cli: 'codex',
    title: 'x',
    requestId: 'r',
    ...extra
  })
  const shapes: [string, object, string][] = [
    [
      'an unclaimed tab from before boot IDs were stored',
      { id: 'a', token: 't', state: 'pending', target: openTarget('claude') },
      'pending'
    ],
    ['an Open claim', { ...base, state: 'claimed', target: openTarget('codex') }, 'claimed'],
    [
      'a named Codex thread being created',
      { ...base, state: 'claimed', target: newCodex({ name: 'n' }) },
      'preparing'
    ],
    [
      'a Codex fork being created',
      { ...base, state: 'claimed', target: newCodex({ fork: { parentId: ids.codex } }) },
      'preparing'
    ],
    [
      'a bound claim without a ready field',
      { ...base, state: 'claimed', target: newCodex({ name: 'n', sessionId: fresh.codex }) },
      'claimed'
    ],
    [
      'a bound claim waiting for the handoff',
      { ...base, state: 'claimed', ready: false, target: newCodex({ name: 'n', sessionId: fresh.codex }) },
      'bound'
    ],
    [
      'a bound claim past the handoff',
      { ...base, state: 'claimed', ready: true, target: newCodex({ name: 'n', sessionId: fresh.codex }) },
      'claimed'
    ],
    [
      'a preparing claim with its ready field',
      { ...base, state: 'claimed', ready: false, target: newCodex({ name: 'n' }) },
      'preparing'
    ],
    [
      'an unnamed Codex thread, which is not prepared',
      { ...base, state: 'claimed', target: newCodex({}) },
      'claimed'
    ],
    [
      'a new Claude session with its own ID',
      { ...base, state: 'claimed', target: { ...newCodex({}), provider: 'claude', sessionId: fresh.claude } },
      'claimed'
    ],
    [
      'an opencode session being created',
      { ...base, state: 'claimed', target: { ...newCodex({}), provider: 'opencode' } },
      'preparing'
    ],
    ['a started CLI', { ...base, state: 'started', child, target: openTarget('claude') }, 'started'],
    [
      'a registered CLI',
      { ...base, state: 'started', child, registered: true, target: openTarget('claude') },
      'running'
    ],
    ['an uncertain tab', { ...base, state: 'uncertain', target: openTarget('claude') }, 'uncertain'],
    [
      'an ended tab with its error',
      { ...base, state: 'ended', error: 'x', target: openTarget('codex') },
      'ended'
    ],
    [
      'an ended tab with its reason',
      { ...base, state: 'ended', endReason: 'owner-lost', target: openTarget('codex') },
      'ended'
    ],
    [
      'a superseded tab',
      { id: 'a', token: 't', state: 'superseded', target: openTarget('codex') },
      'superseded'
    ],
    [
      'an old target with a Claude profile',
      { ...base, state: 'claimed', target: { ...openTarget('claude'), claudeConfigDir: '/p' } },
      'claimed'
    ]
  ]
  for (const [name, record, expected] of shapes) {
    const a = decode(JSON.stringify(record))
    assert.equal(phase(a), expected, name)
    assert.deepEqual(a, record, name)
    assert.deepEqual(decode(encode(a)), a, name)
  }
  assert.equal(prepared(newCodex({}) as LaunchTarget), false)
  // A record the store writes reads back as the same attempt.
  const store = new Launches(':memory:', {
    boot: 'b',
    alive: () => true,
    registered: () => undefined,
    presence: () => 'absent',
    codexPresence: () => 'absent',
    opencodePresence: () => 'absent'
  })
  try {
    store.request(openTarget('opencode'))
    const row = store.db.prepare('SELECT record FROM launches').get()!
    assert.equal(encode(decode(row.record)), row.record)
    assert.equal(phase(decode(row.record)), 'pending')
  } finally {
    store.db.close()
  }
})

// A small seeded generator, so a failure names the seed that reproduces it.
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

test('seeded interleavings keep the launch invariants after every step', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (let seed = 1; seed <= 40; seed++) interleave(seed, () => t.mock.timers.tick(1600))
})

type Stored = { key: string; record: string; a: Attempt }
// Drives the real store with random events: Open, Retry, Release, New, tab failures, shim reports from the
// right tab and from duplicate or stale ones, process deaths, provider evidence, observations, timers, a
// database reopen and a new boot. Invariants 1-7 are checked after every step, and every attempt that ends
// gives its reason.
function interleave(seed: number, tick: () => void) {
  const next = random(seed)
  const pick = <T,>(list: T[]) => list[Math.floor(next() * list.length)]
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-machine-'))
  const path = join(dir, 'launches.sqlite')
  const log: string[] = []
  let boot = 'boot-0'
  let pid = 100
  const living = new Map<number, string>()
  const registrations = new Map<number, string>()
  const codexLocks = new Set<string>()
  const externalOpencode = new Set<string>()
  const opencodeChildren = new Map<number, ProcessId & { session: string }>()
  const checks: string[] = []
  const isAlive = (p: ProcessId) => p.boot === boot && living.get(p.pid) === p.start
  const spawn = (): ProcessId => {
    const p = { pid: ++pid, boot, start: 's' + pid }
    living.set(p.pid, p.start)
    return p
  }
  const observation = (): Observation => ({
    boot,
    alive: isAlive,
    registered: (p) => registrations.get(p.pid),
    presence: (id) => {
      const running = [...registrations].some(([p, s]) => s === id && living.has(p))
      checks.push(running ? 'running' : 'absent')
      return running ? 'running' : 'absent'
    },
    codexPresence: (id, purpose) => {
      const held = codexLocks.has(id) ? 'running' : 'absent'
      if (purpose === 'launch') checks.push(held)
      return held
    },
    opencodePresence: (id) => {
      const running =
        externalOpencode.has(id) || [...opencodeChildren.values()].some((c) => c.session === id && isAlive(c))
      checks.push(running ? 'running' : 'absent')
      return running ? 'running' : 'absent'
    }
  })
  // The test database needs no durability, and syncing every write would dominate the run.
  const open = () => {
    const opened = new Launches(path, observation())
    opened.db.exec('PRAGMA synchronous=OFF')
    return opened
  }
  let store = open()
  let counter = 0
  const id = (p: Provider) =>
    p === 'opencode'
      ? 'ses_' + (++counter).toString(16).padStart(12, '0') + 'AbCdEfGhIjKlMn'
      : '00000000-0000-4000-8000-' + (++counter).toString(16).padStart(12, '0')
  const resume = (provider: Provider, sessionId: string): Target => ({
    provider,
    sessionId,
    cwd: '/',
    cli: provider,
    title: 'Open'
  })
  const targets = new Map<string, Target>(providers.map((p) => [p + '/' + ids[p], openTarget(p)]))
  const requests: string[] = []
  const tokens: string[] = []
  type Tab = { token: string; claim: string; owner: ProcessId; child?: ProcessId }
  const tabs: Tab[] = []
  const snapshot = () =>
    new Map(
      store.db
        .prepare('SELECT provider, session_id, token, record FROM launches')
        .all()
        .map((r) => [
          String(r.token),
          { key: r.provider + '/' + r.session_id, record: String(r.record), a: decode(r.record) } as Stored
        ])
    )
  const live = (a: Attempt) => a.state !== 'ended' && a.state !== 'superseded'
  const observeAll = () => {
    store.refreshActive()
    for (const key of new Set([...snapshot().values()].map((r) => r.key))) {
      const [provider, sessionId] = [key.slice(0, key.indexOf('/')), key.slice(key.indexOf('/') + 1)]
      store.status({ provider: provider as Provider, sessionId, cwd: '/', cli: '', title: '' })
    }
    for (const r of requests) store.newSessionStatus(r)
  }
  type Done = { report?: ShimRequest; reply?: { granted: boolean }; bootChanged?: boolean }
  const report = (tab: Tab, event: ShimRequest['event'], extra: Partial<ShimRequest> = {}): Done => {
    const req = { token: tab.token, claim: tab.claim, owner: tab.owner, event, ...extra }
    return { report: req, reply: store.report(req) }
  }
  const attempt = (token: string) => snapshot().get(token)?.a
  // Mostly the tabs still in play, so attempts get past their claim.
  const pickTab = () => {
    const active = tabs.filter((tab) => {
      const a = attempt(tab.token)
      return a && live(a)
    })
    return active.length && next() < 0.85 ? pick(active) : tabs.length ? pick(tabs) : undefined
  }
  const flip = (set: Set<string>, value: string) => (set.has(value) ? set.delete(value) : set.add(value))
  // Each action with its weight.
  const actions: [number, () => Done | undefined][] = [
    [
      3,
      () => {
        const { token } = store.request(pick([...targets.values()]))
        if (token) tokens.push(token)
        return {}
      }
    ],
    [
      1,
      () => {
        const target = pick([...targets.values()])
        const { token } = store.request(target, 'retry', next() < 0.8 ? store.status(target).id : 'stale')
        if (token) tokens.push(token)
        return {}
      }
    ],
    [
      1,
      () => {
        const target = pick([...targets.values()])
        store.request(target, 'release', next() < 0.8 ? store.status(target).id : 'stale')
        return {}
      }
    ],
    [
      3,
      () => {
        const provider = pick(providers)
        const requestId = '99999999-9999-4999-8999-' + (++counter).toString(16).padStart(12, '0')
        const base = { mode: 'new' as const, cwd: '/', cli: provider, title: 'New', requestId }
        const target: NewTarget =
          provider === 'claude'
            ? { ...base, provider, sessionId: id('claude') }
            : provider === 'codex'
              ? { ...base, provider, ...pick([{ name: 'Named' }, { fork: { parentId: ids.codex } }, {}]) }
              : { ...base, provider }
        if (target.sessionId)
          targets.set(provider + '/' + target.sessionId, resume(provider, target.sessionId))
        requests.push(requestId)
        tokens.push(store.newSession(target))
        return {}
      }
    ],
    [
      0.5,
      () => {
        if (tokens.length) store.launchFailed(pick(tokens), 'Windows Terminal failed')
        return {}
      }
    ],
    [
      5,
      () => {
        if (!tokens.length) return
        const pending = tokens.filter((token) => attempt(token)?.state === 'pending')
        const token = pending.length && next() < 0.8 ? pick(pending) : pick(tokens)
        const mine = tabs.filter((tab) => tab.token === token)
        const tab =
          mine.length && next() < 0.8 ? pick(mine) : { token, claim: 'c' + ++counter, owner: spawn() }
        if (!tabs.includes(tab)) tabs.push(tab)
        return report(tab, 'claim')
      }
    ],
    [
      3,
      () => {
        const tab = pickTab()
        const a = tab && attempt(tab.token)
        if (!tab || !a) return
        const provider = a.target.provider
        // A fresh ID, a replay, an ID other attempts hold, the parent, or an invalid ID.
        const choice = next()
        const held = [...targets.values()].filter((t) => t.provider === provider)
        const sessionId =
          choice < 0.5
            ? id(provider)
            : choice < 0.65 && a.target.sessionId
              ? a.target.sessionId
              : choice < 0.85
                ? pick(held).sessionId
                : choice < 0.95
                  ? ids[provider]
                  : 'x'
        const done = report(tab, 'bind', { sessionId })
        const bound = attempt(tab.token)!.target
        if (bound.sessionId) targets.set(provider + '/' + bound.sessionId, resume(provider, bound.sessionId))
        return done
      }
    ],
    [
      3,
      () => {
        const tab = pickTab()
        return tab && report(tab, 'ready')
      }
    ],
    [
      4,
      () => {
        const tab = pickTab()
        if (!tab) return
        tab.child ??= spawn()
        const a = attempt(tab.token)
        if (a?.target.provider === 'opencode' && a.target.sessionId)
          opencodeChildren.set(tab.child.pid, { ...tab.child, session: a.target.sessionId })
        return report(tab, 'started', { child: tab.child, direct: next() < 0.5 })
      }
    ],
    [
      2,
      () => {
        const tab = pickTab()
        return (
          tab &&
          report(tab, pick(['exit', 'failed'] as const), {
            child: next() < 0.5 ? tab.child : undefined,
            error: next() < 0.3 ? 'failed' : undefined
          })
        )
      }
    ],
    [
      2,
      () => {
        // A duplicate or stale tab, or a report with the wrong nonce.
        const tab = pickTab()
        if (!tab) return
        const event = pick(['claim', 'bind', 'ready', 'started', 'exit', 'failed'] as const)
        const owner = next() < 0.5 ? spawn() : tab.owner
        return report({ ...tab, claim: next() < 0.5 ? 'wrong' : tab.claim, owner }, event, {
          child: tab.child
        })
      }
    ],
    [
      1.5,
      () => {
        const processes = [...living.keys()]
        if (processes.length) living.delete(pick(processes))
        return {}
      }
    ],
    [
      3,
      () => {
        // Provider evidence: a Claude registration, a Codex writer lock or another opencode process.
        const tab = pickTab()
        const a = tab && attempt(tab.token)
        const choice = next()
        if (tab?.child && a?.target.provider === 'claude' && choice < 0.5)
          registrations.set(
            tab.child.pid,
            next() < 0.7 && a.target.sessionId ? a.target.sessionId : id('claude')
          )
        else if (a?.target.provider === 'codex' && a.target.sessionId && choice < 0.8)
          flip(codexLocks, a.target.sessionId)
        else {
          const one = pick([...targets.values()].filter((t) => t.provider !== 'claude'))
          flip(one.provider === 'codex' ? codexLocks : externalOpencode, one.sessionId)
        }
        return {}
      }
    ],
    [
      3,
      () => {
        const choice = next()
        if (choice < 0.25) store.refreshActive()
        else if (choice < 0.5) store.status(pick([...targets.values()]))
        else if (choice < 0.65 && requests.length) store.newSessionStatus(pick(requests))
        else if (choice < 0.8) store.deletionBlockReason(pick([...targets.values()]))
        else tick()
        return {}
      }
    ],
    [
      0.5,
      () => {
        store.db.close()
        store = open()
        return {}
      }
    ],
    [
      0.3,
      () => {
        store.db.close()
        boot = 'boot-' + ++counter
        store = open()
        observeAll()
        return { bootChanged: true }
      }
    ]
  ]
  const total = actions.reduce((sum, [weight]) => sum + weight, 0)
  const choose = () => {
    let roll = next() * total
    for (let i = 0; i < actions.length; i++) {
      roll -= actions[i][0]
      if (roll < 0) return i
    }
    return actions.length - 1
  }
  try {
    for (let i = 0; i < 150; i++) {
      const before = snapshot()
      checks.length = 0
      const choice = choose()
      const done = actions[choice][1]()
      if (!done) continue
      log.push(choice + (done.report ? ' ' + done.report.event + ' ' + done.report.token.slice(0, 4) : ''))
      const after = snapshot()
      const where = `seed ${seed}, step ${i}: ${log.slice(-6).join(' | ')}`
      // 1. At most one live attempt per provider and session key.
      const keys = [...after.values()].filter((r) => live(r.a)).map((r) => r.key)
      assert.equal(new Set(keys).size, keys.length, '1 ' + where)
      for (const [token, now] of after) {
        const was = before.get(token)
        if (!was) {
          assert.equal(now.a.state, 'pending', 'new attempts start pending ' + where)
          continue
        }
        // Retry explains a superseded attempt. Every other end has its reason.
        if (now.a.state !== was.a.state && !live(now.a))
          assert.equal(!!now.a.endReason, now.a.state === 'ended', 'end reason ' + where)
        // 1. A bind never rekeys an attempt to an ID another attempt is stored under.
        if (now.key !== was.key)
          for (const [other, r] of before) assert.ok(other === token || r.key !== now.key, '1 bind ' + where)
        // 2. Ended and superseded are terminal.
        if (!live(was.a)) assert.equal(now.record, was.record, '2 ' + where)
        // 3. After claim, a report from another tab changes nothing.
        const req = done.report
        if (
          req?.token === token &&
          was.a.owner &&
          (req.claim !== was.a.claim ||
            req.owner.pid !== was.a.owner.pid ||
            req.owner.start !== was.a.owner.start)
        )
          assert.equal(now.record, was.record, '3 ' + where)
        // 4. A CLI starts only from a claim past any handoff, and a claim of an unprepared target or a ready
        // ran the check. Every prepared claim here is new, so each one records its handoff.
        if (now.a.state === 'started' && was.a.state !== 'started') {
          assert.equal(phase(was.a), 'claimed', '4 ' + where)
          if (prepared(was.a.target)) assert.equal(was.a.ready, true, '4 handoff ' + where)
        }
        if (req?.token === token && done.reply?.granted) {
          // A fresh Codex thread has no ID yet, so its check has nothing to probe.
          const claimedNow = req.event === 'claim' && was.a.state === 'pending' && !prepared(was.a.target)
          if ((claimedNow || req.event === 'ready') && was.a.target.sessionId)
            assert.equal(checks.at(-1), 'absent', '4 check ' + where)
        }
        // 5. The session key changes at most once, from the request to a valid new ID while preparing.
        if (now.key !== was.key) {
          assert.equal(phase(was.a), 'preparing', '5 ' + where)
          assert.equal(
            was.key,
            was.a.target.provider + '/new:' + (was.a.target as NewTarget).requestId,
            '5 ' + where
          )
          assert.notEqual(now.a.target.sessionId, (was.a.target as NewTarget).fork?.parentId, '5 ' + where)
          assert.ok(validSessionId(now.a.target.provider, now.a.target.sessionId), '5 ' + where)
        }
        // 6. Uncertain happens only where survivors are invisible, and only after spawning was allowed.
        if (now.a.state === 'uncertain' && was.a.state !== 'uncertain') {
          assert.equal(now.a.target.provider, 'claude', '6 ' + where)
          assert.ok(['claimed', 'started'].includes(phase(was.a)), '6 ' + where)
        }
      }
      // 7. After a new boot, every attempt from an earlier boot has ended once observed.
      if (done.bootChanged)
        for (const r of after.values())
          if (live(r.a)) assert.equal(r.a.owner?.boot ?? r.a.boot, boot, '7 ' + where)
    }
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
