import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { claudeLineage } from '../server/providers/claude/lineage.ts'

const dir = new URL('./fixtures/claude_home/', import.meta.url)
const [a, b, c, d, e] = readdirSync(dir)
  .sort()
  .map((name) => name.replace(/\.jsonl$/, ''))
const rows = (id: string) =>
  readFileSync(new URL(id + '.jsonl', dir), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))

test('the SDK fork and a later --fork-session contain the same ancestor marker', () => {
  assert.deepEqual(claudeLineage(a, rows(a)), [])
  for (const id of [b, e]) {
    assert.deepEqual(claudeLineage(id, rows(id)), [
      { parent: a, child: id, kind: 'fork', source: 'forkedFrom', confidence: 'candidate', line: 1 }
    ])
  }
})

test('native /branch identifies its immediate parent and a copied command cannot claim a later child', () => {
  const recovered = claudeLineage(c, rows(c)).filter((edge) => edge.confidence === 'recorded')
  assert.deepEqual(recovered, [
    { parent: b, child: c, kind: 'fork', source: 'branch-command', confidence: 'recorded', line: 2 }
  ])
  const copy = rows(c).map((r) => ({ ...r, sessionId: e }))
  assert.equal(
    claudeLineage(e, copy).some((edge) => edge.source === 'branch-command'),
    false
  )
})

test('/clear without a predecessor ID yields no edge', () => {
  assert.deepEqual(claudeLineage(d, rows(d)), [])
})

test('undated fork and clear evidence survives together, and continued-in points forward', () => {
  const edges = claudeLineage(b, [
    { sessionId: a },
    { sessionId: c },
    {
      type: 'derived-from',
      sessionId: b,
      sessions: [
        { type: 'claude_code_session', via: 'clear', id: a },
        { type: 'claude_code_session', via: 'fork', id: a }
      ]
    },
    { type: 'continued-in', sessionId: b, continuedInSessionId: d },
    { type: 'continued-in', sessionId: a, continuedInSessionId: e }
  ])
  assert.deepEqual(
    edges.map(({ parent, child, kind, source }) => [parent, child, kind, source]),
    [
      [c, b, 'fork', 'copied-prefix'],
      [a, b, 'continuation', 'derived-from'],
      [a, b, 'fork', 'derived-from'],
      [b, d, 'continuation', 'continued-in']
    ]
  )
})
