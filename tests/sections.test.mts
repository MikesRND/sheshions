import assert from 'node:assert/strict'
import test from 'node:test'
import type { SessionRow } from '../shared/model.ts'
import { groupKey, projectSections, timeline } from '../web/src/sections.ts'
import type { TreeEntry, TreeFamily } from '../web/src/tree.ts'

const now = new Date(2026, 11, 11, 9, 0)
const at = (daysAgo: number, hour = 8) => new Date(2026, 11, 11 - daysAgo, hour).getTime()
function entry(title: string, updatedAt: number, context = false): TreeEntry {
  const session: SessionRow = {
    provider: 'claude',
    id: title,
    title,
    project: '/one',
    cwd: '/one',
    directoryExists: true,
    archived: false,
    agent: false,
    approximate: false,
    updatedAt
  }
  return { session, depth: 0, context, chainKey: title, parts: 1 }
}
const family = (title: string, newest: number, ...rest: TreeEntry[]): TreeFamily => {
  const entries = [entry(title, newest), ...rest]
  return { newest, entries, sessions: entries.filter((x) => !x.context).map((x) => x.session) }
}
const running = (target: TreeEntry) => {
  target.session.presence = { state: 'running', evidence: [] }
}
const shape = (sections: ReturnType<typeof timeline>) =>
  sections.map((s) => [s.label ?? s.project, s.families.map((f) => f.entries[0].session.title), s.count])

test('the timeline divides families by day and moves a family with a running session to the top', () => {
  const idle = family('idle but running', at(45), entry('fork', at(50)))
  running(idle.entries[0])
  // A running parent shown only as context does not move its family.
  const context = family('fork of running', at(60), entry('parent', at(1), true))
  running(context.entries[1])
  const families = [
    family('today', at(0)),
    family('late yesterday', at(1, 23)),
    family('yesterday', at(1, 1)),
    family('week', at(7, 1)),
    family('month', at(30)),
    idle,
    family('older', at(31)),
    context
  ]
  assert.deepEqual(shape(timeline(families, now)), [
    // The family shows two rows. Only the running one counts.
    ['Running', ['idle but running'], 1],
    ['Today', ['today'], 1],
    ['Yesterday', ['late yesterday', 'yesterday'], 2],
    ['Previous 7 days', ['week'], 1],
    ['Previous 30 days', ['month'], 1],
    ['Older', ['older', 'fork of running'], 2]
  ])
  assert.deepEqual(timeline([], now), [])
})

test('Running counts only confirmed sessions, including a part hidden in a collapsed continuation', () => {
  const pending = family('pending launch', at(0))
  pending.entries[0].session.launch = { state: 'pending' }
  const unverified = family('unverified lock', at(0))
  unverified.entries[0].session.presence = { state: 'unknown', evidence: [] }
  const confirmed = family('confirmed', at(2))
  running(confirmed.entries[0])
  // The collapsed row shows the last part. An earlier matching part is the one running.
  const collapsed = family('last part', at(3))
  const earlier = entry('earlier part', at(9))
  running(earlier)
  collapsed.sessions.push(earlier.session)
  assert.deepEqual(shape(timeline([pending, unverified, confirmed, collapsed], now)), [
    ['Running', ['confirmed', 'last part'], 2],
    ['Today', ['pending launch', 'unverified lock'], 2]
  ])
})

test('periods follow local calendar days across a clock change', () => {
  const zone = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    // Clocks go back on November 1, 2026, so that day lasts 25 hours.
    const monday = new Date(2026, 10, 2, 9, 0)
    const families = [
      family('early Sunday', new Date(2026, 10, 1, 0, 30).getTime()),
      family('late Saturday', new Date(2026, 9, 31, 23, 30).getTime())
    ]
    assert.deepEqual(shape(timeline(families, monday)), [
      ['Yesterday', ['early Sunday'], 1],
      ['Previous 7 days', ['late Saturday'], 1]
    ])
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
})

test('a long project shows its newest families until opened, and counts only matching sessions', () => {
  const five = [1, 2, 3, 4, 5].map((n) => family('s' + n, at(n), entry('context' + n, at(n), true)))
  five[4].entries.push(entry('fork', at(9)))
  const groups = [
    { project: '/long', families: five },
    { project: '/four', families: five.slice(0, 4) },
    { project: null, families: five }
  ]
  const closed = projectSections(groups, new Set(), 3)
  assert.deepEqual(
    closed.map((s) => [s.project, s.families.length, s.count, s.hidden, s.canCollapse]),
    [
      ['/long', 3, 6, 3, true],
      // One family past the limit is shown instead of a button.
      ['/four', 4, 4, 0, false],
      [null, 3, 6, 3, true]
    ]
  )
  const opened = projectSections(groups, new Set([groupKey('/long')]), 3)
  assert.deepEqual(
    opened.map((s) => [s.families.length, s.hidden, s.canCollapse]),
    [
      [5, 0, true],
      [4, 0, false],
      [3, 3, true]
    ]
  )
  // A search or a selected project passes no limit.
  assert.deepEqual(
    projectSections(groups, new Set()).map((s) => [s.families.length, s.hidden, s.canCollapse]),
    [
      [5, 0, false],
      [4, 0, false],
      [5, 0, false]
    ]
  )
})
