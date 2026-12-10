import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveLineage } from '../server/forest.ts'
import type { Lineage, Session } from '../shared/model.ts'
import { keyOf, sessionTree } from '../web/src/tree.ts'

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
  const result = sessionTree(sessions, new Set([keyOf(leaf)]), new Set(), '/two').get('/two')!
  assert.deepEqual(
    result.map((x) => [x.session.title, x.depth, x.context]),
    [
      ['1', 0, true],
      ['2', 1, true],
      ['3', 2, false]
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
    sessionTree(sessions, new Set(sessions.map(keyOf)), expanded).get('/one')!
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
