import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveLineage } from '../server/forest.ts'
import type { Lineage, Session } from '../shared/model.ts'
import { conversationMatches, keyOf, sessionTree } from '../web/src/tree.ts'

function row(n: number, provider: Session['provider'] = 'claude'): Session {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0')
  return {
    provider,
    id,
    title: String(n),
    project: '/one',
    cwd: '/one',
    directoryExists: true,
    archived: false,
    agent: false,
    approximate: false,
    updatedAt: 100 - n,
    firstActivity: n
  }
}
function edge(parent: Session, child: Session, kind: Lineage['kind'] = 'fork', weak = false) {
  child.evidence ??= []
  child.evidence.push({
    parent: parent.id,
    child: child.id,
    source: weak ? 'copied-prefix' : 'derived-from',
    kind,
    confidence: weak ? 'candidate' : 'recorded'
  })
}

test('archived and SDK ancestors survive filters, including across projects and with colliding provider IDs', () => {
  const parent = row(1),
    middle = row(2),
    leaf = row(3),
    other = row(1, 'codex')
  parent.archived = true
  middle.agent = true
  leaf.project = '/two'
  edge(parent, middle)
  edge(middle, leaf)
  const sessions = [leaf, other, middle, parent]
  resolveLineage(sessions)
  const [group, ...others] = sessionTree(sessions, new Set([keyOf(leaf)]), new Set(), { project: '/two' })
  assert.equal(others.length, 0)
  assert.equal(group.project, '/two')
  assert.deepEqual(
    group.families
      .flatMap((f) => f.entries)
      .map((x) => [x.session.title, x.session.project, x.depth, x.context]),
    [
      ['1', '/one', 0, true],
      ['2', '/one', 1, true],
      ['3', '/two', 2, false]
    ]
  )
})

test('a continuation opens its last segment, can expand in order, and a second successor branches', () => {
  const a = row(1),
    b = row(2),
    c = row(3),
    d = row(4)
  edge(a, b, 'continuation')
  edge(b, c, 'continuation')
  edge(b, d, 'continuation')
  const sessions = [d, c, b, a]
  resolveLineage(sessions)
  const show = (expanded: Set<string>) =>
    sessionTree(sessions, new Set(sessions.map(keyOf)), expanded).flatMap((g) =>
      g.families.flatMap((f) => f.entries)
    )
  assert.deepEqual(
    show(new Set()).map((x) => [x.session.title, x.parts, x.depth]),
    [
      ['3', 3, 0],
      ['4', 1, 1]
    ]
  )
  assert.deepEqual(
    show(new Set([keyOf(a)])).map((x) => x.session.title),
    ['1', '2', '3', '4']
  )
})

test('fork wins over clear, weakest cycle edge is removed, and equal rank uses a stable parent ID', () => {
  const a = row(1),
    b = row(2),
    c = row(3),
    d = row(4)
  edge(a, b, 'continuation')
  edge(a, b)
  edge(b, c)
  edge(c, a, 'fork', true)
  edge(d, c)
  resolveLineage([c, d, a, b])
  assert.equal(a.parent, undefined)
  assert.equal(b.parent?.kind, 'fork')
  assert.equal(b.evidence?.length, 2)
  assert.equal(c.parent?.parent, b.id)
  assert.equal(c.parentTie, true)
})

// One inner list per family. A context row ends with an asterisk.
const titles = (groups: ReturnType<typeof sessionTree>) =>
  groups.map((g) => [
    g.project,
    g.families.map((f) => f.entries.map((x) => x.session.title + (x.context ? '*' : '')))
  ])

test('the timeline lists every project newest first and keeps each fork under its parent', () => {
  const a = row(1),
    b = row(2),
    fork = row(3),
    c = row(4)
  a.updatedAt = 10
  b.updatedAt = 30
  fork.updatedAt = 20
  c.updatedAt = 40
  b.project = '/two'
  c.project = '/three'
  edge(a, fork)
  const sessions = [a, b, fork, c]
  resolveLineage(sessions)
  const all = new Set(sessions.map(keyOf))
  const groups = sessionTree(sessions, all, new Set())
  assert.deepEqual(titles(groups), [[undefined, [['4'], ['2'], ['1', '3']]]])
  assert.deepEqual(
    groups[0].families.map((f) => f.newest),
    [40, 30, 20]
  )
  assert.deepEqual(sessionTree(sessions, new Set(), new Set()), [])
})

test('a family sorts by its newest matching row, so hidden forks and context parents do not move it', () => {
  const parent = row(1),
    fork = row(2),
    other = row(3)
  parent.updatedAt = 10
  fork.updatedAt = 50
  other.updatedAt = 30
  edge(parent, fork)
  const sessions = [parent, fork, other]
  resolveLineage(sessions)
  const show = (...matching: Session[]) =>
    titles(sessionTree(sessions, new Set(matching.map(keyOf)), new Set()))
  // A filter hides the recent fork. Without it, the family would move above the other session.
  assert.deepEqual(show(parent, other), [[undefined, [['3'], ['1']]]])
  assert.deepEqual(show(parent, fork, other), [[undefined, [['1', '2'], ['3']]]])
  // Only the fork matches. Its parent shows as context and its own time does not count.
  parent.updatedAt = 90
  fork.updatedAt = 20
  assert.deepEqual(show(fork, other), [[undefined, [['3'], ['1*', '2']]]])
})

test('a collapsed continuation sorts by the part it displays, even when an earlier part is the match', () => {
  const first = row(1),
    last = row(2),
    other = row(3)
  first.updatedAt = 10
  last.updatedAt = 60
  other.updatedAt = 30
  edge(first, last, 'continuation')
  const sessions = [first, last, other]
  resolveLineage(sessions)
  const matching = new Set([keyOf(first), keyOf(other)])
  assert.deepEqual(titles(sessionTree(sessions, matching, new Set())), [[undefined, [['2'], ['3']]]])
  // The family still reports the matching part that the collapsed row hides.
  assert.deepEqual(
    sessionTree(sessions, matching, new Set())[0].families.map((f) => f.sessions.map((x) => x.title)),
    [['1'], ['3']]
  )
  assert.deepEqual(titles(sessionTree(sessions, matching, new Set([keyOf(first)]))), [
    [undefined, [['3'], ['1', '2*']]]
  ])
})

test('project groups follow display name, with families newest first in each', () => {
  const zeta = row(1),
    alpha = row(2),
    alphaNew = row(3),
    lost = row(4),
    nested = row(5)
  zeta.project = '/a/zeta'
  alpha.project = '/z/Alpha'
  alphaNew.project = '/z/Alpha'
  lost.project = null
  nested.project = '/b/alpha'
  zeta.updatedAt = 50
  alpha.updatedAt = 10
  alphaNew.updatedAt = 20
  lost.updatedAt = 40
  nested.updatedAt = 5
  const sessions = [zeta, alpha, alphaNew, lost, nested]
  resolveLineage(sessions)
  const all = new Set(sessions.map(keyOf))
  // Unresolved goes last and equal names fall back to the full path.
  assert.deepEqual(titles(sessionTree(sessions, all, new Set(), { byProject: true })), [
    ['/b/alpha', [['5']]],
    ['/z/Alpha', [['3'], ['2']]],
    ['/a/zeta', [['1']]],
    [null, [['4']]]
  ])
})

test('a fork made in another project stays under its root project and keeps its own project', () => {
  const parent = row(1),
    fork = row(2)
  fork.project = '/b'
  parent.project = '/a'
  edge(parent, fork)
  const sessions = [parent, fork]
  resolveLineage(sessions)
  const matching = new Set([keyOf(fork)])
  const [group] = sessionTree(sessions, matching, new Set(), { byProject: true })
  assert.equal(group.project, '/a')
  assert.deepEqual(
    group.families[0].entries.map((x) => [x.session.project, x.context]),
    [
      ['/a', true],
      ['/b', false]
    ]
  )
  // Selecting the fork's project shows the parent from the other project as context.
  assert.deepEqual(titles(sessionTree(sessions, matching, new Set(), { project: '/b' })), [
    ['/b', [['1*', '2']]]
  ])
})

test('conversation search retains inherited excerpts when their matching parent is filtered out', () => {
  const parent = row(1),
    fork = row(2),
    other = row(3)
  const hit = { key: keyOf(parent), role: 'user' as const, before: '', match: 'phrase', after: '' }
  const hits = [
    hit,
    { ...hit, key: keyOf(fork), inheritedFrom: keyOf(parent) },
    { ...hit, key: keyOf(other) }
  ]
  assert.deepEqual(
    [...conversationMatches([parent, fork, other], hits).keys()],
    [keyOf(parent), keyOf(other)]
  )
  assert.deepEqual([...conversationMatches([fork], hits).keys()], [keyOf(fork)])
  assert.deepEqual([...conversationMatches([parent, fork], hits.slice(1)).keys()], [keyOf(fork)])
})
