import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Target } from '../server/launches.ts'
import { Launches, observeSessions } from '../server/launches.ts'
import { identify, sessionPresence } from '../server/providers/claude/live.ts'

const machine = readFileSync('/etc/machine-id', 'utf8').trim()
const boot = Number(/^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))![1]) * 1000
const earlier = boot - 60_000
const later = boot + 60_000
const sibling = 'linux:' + machine + ':pid:[0]'
const remote = 'linux:' + (machine === '0'.repeat(32) ? '1' : '0').repeat(32) + ':pid:[0]'

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'sheshions-boot-reg-'))
  mkdirSync(join(home, 'sessions'))
  const target: Target = {
    provider: 'claude',
    sessionId: 'fixture',
    cwd: home,
    cli: 'claude',
    title: 'fixture'
  }
  function write(pid: number, modified: number, fields: Record<string, unknown>) {
    const path = join(home, 'sessions', pid + '.json')
    writeFileSync(path, JSON.stringify({ sessionId: target.sessionId, pidDomain: sibling, pid, ...fields }))
    utimesSync(path, modified / 1000, modified / 1000)
  }
  return { home, target, write, close: () => rmSync(home, { recursive: true, force: true }) }
}

test('a same-machine foreign registration from before boot allows both Open and claim', () => {
  const f = fixture()
  const launches = new Launches(':memory:', observeSessions({ claude: f.home }))
  try {
    f.write(process.pid, earlier, { startedAt: earlier, updatedAt: earlier })
    assert.equal(sessionPresence(f.home, f.target.sessionId), 'absent')
    const { token } = launches.request(f.target)
    assert.ok(token)
    assert.equal(
      launches.report({ token, event: 'claim', claim: 'test', owner: identify(process.pid)! }).granted,
      true
    )
  } finally {
    launches.db.close()
    f.close()
  }
})

test('only old records from the same machine qualify and post-boot evidence wins', () => {
  const f = fixture()
  try {
    const cases = [
      { name: 'mtime only', modified: earlier, fields: {}, expected: 'absent' },
      { name: 'recent modification', modified: later, fields: { startedAt: earlier }, expected: 'unknown' },
      { name: 'recent start', modified: earlier, fields: { startedAt: later }, expected: 'unknown' },
      {
        name: 'recent update',
        modified: earlier,
        fields: { startedAt: earlier, updatedAt: later },
        expected: 'unknown'
      },
      { name: 'exact boot boundary', modified: boot, fields: { startedAt: earlier }, expected: 'unknown' },
      {
        name: 'other machine',
        modified: earlier,
        fields: { pidDomain: remote, startedAt: earlier },
        expected: 'unknown'
      },
      {
        name: 'unknown domain',
        modified: earlier,
        fields: { pidDomain: 'unrecognized' },
        expected: 'unknown'
      },
      { name: 'unrecognized date', modified: earlier, fields: { startedAt: 'bad' }, expected: 'unknown' }
    ]
    for (const item of cases) {
      f.write(process.pid, item.modified, item.fields)
      assert.equal(sessionPresence(f.home, f.target.sessionId), item.expected, item.name)
    }
  } finally {
    f.close()
  }
})

test('a stale registration cannot hide a second registration added after Open', () => {
  const f = fixture()
  const launches = new Launches(':memory:', observeSessions({ claude: f.home }))
  try {
    f.write(101, earlier, { startedAt: earlier })
    const { token } = launches.request(f.target)
    assert.ok(token)
    f.write(102, later, { startedAt: later })
    assert.equal(sessionPresence(f.home, f.target.sessionId), 'unknown')
    assert.equal(
      launches.report({ token, event: 'claim', claim: 'test', owner: identify(process.pid)! }).granted,
      false
    )
    assert.equal(launches.request(f.target).token, undefined)
  } finally {
    launches.db.close()
    f.close()
  }
})

test('a blocked Open identifies the registration file, timestamp and domain relationship', () => {
  const f = fixture()
  const launches = new Launches(':memory:', observeSessions({ claude: f.home }))
  try {
    for (const [pidDomain, scope] of [
      [sibling, 'another process namespace'],
      [remote, 'another machine']
    ]) {
      f.write(101, later, { pidDomain, startedAt: later })
      const reason = launches.request(f.target).reason ?? ''
      assert.ok(reason.includes(join(f.home, 'sessions/101.json')))
      assert.ok(reason.includes(new Date(later).toISOString()))
      assert.ok(reason.includes(scope))
    }
  } finally {
    launches.db.close()
    f.close()
  }
})
