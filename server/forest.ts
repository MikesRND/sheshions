import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { type Lineage, providers, type Session, validSessionId } from '../shared/model.ts'

// The explicit source survives CLI transcripts that only carry a copied grandparent marker.
export function loadForkParents(state: string | undefined, sessions: Session[]) {
  if (!state || !existsSync(state)) return
  const db = new DatabaseSync(state, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
    if (!db.prepare("SELECT 1 FROM pragma_table_info('launches') WHERE name='record'").get()) return
    const byId = new Map(sessions.map((s) => [s.provider + '/' + s.id, s]))
    for (const row of db
      .prepare(`
      SELECT provider, session_id, json_extract(record, '$.target.fork.parentId') AS parent
      FROM launches WHERE json_extract(record, '$.target.fork.parentId') IS NOT NULL
    `)
      .iterate()) {
      const child = byId.get(row.provider + '/' + row.session_id)
      if (child && typeof row.parent === 'string') {
        child.evidence ??= []
        child.evidence.push({
          parent: row.parent,
          child: child.id,
          kind: 'fork',
          source: 'Dashboard fork',
          confidence: 'recorded'
        })
      }
    }
  } finally {
    db.close()
  }
}

function rank(e: Lineage) {
  if (e.source === 'Dashboard fork') return -1
  if (e.source === 'thread_spawn_edges') return 0
  if (e.kind === 'subagent') return 1
  if (e.confidence === 'candidate') return e.source === 'forkedFrom' ? 5 : 6
  if (e.kind === 'fork') return 2
  return e.source === 'continued-in' ? 4 : 3
}

export function resolveLineage(sessions: Session[]) {
  for (const provider of providers) {
    const rows = sessions.filter((s) => s.provider === provider)
    const byId = new Map(rows.map((s) => [s.id, s]))
    const edges = rows
      .flatMap((s) => s.evidence ?? [])
      .filter(
        (e) => validSessionId(provider, e.parent) && validSessionId(provider, e.child) && e.parent !== e.child
      )
    for (const s of rows) {
      delete s.parent
      delete s.parentTie
      delete s.evidence
    }
    edges.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.parent.localeCompare(b.parent) ||
        a.child.localeCompare(b.child) ||
        a.source.localeCompare(b.source) ||
        (a.line ?? 0) - (b.line ?? 0)
    )
    for (const edge of edges) {
      const row = byId.get(edge.child)
      const owner = row ?? byId.get(edge.parent)
      if (owner) {
        owner.evidence ??= []
        owner.evidence.push(edge)
      }
      if (!row || row.parent) continue
      // Stronger edges are already in the forest. Skip an edge that would close a cycle.
      let ancestor: string | undefined = edge.parent
      while (ancestor && ancestor !== row.id) ancestor = byId.get(ancestor)?.parent?.parent
      if (!ancestor) row.parent = edge
    }
    for (const row of rows) {
      const chosen = row.parent
      if (
        chosen &&
        row.evidence?.some(
          (e) => e.child === row.id && e.parent !== chosen.parent && rank(e) === rank(chosen)
        )
      )
        row.parentTie = true
    }
  }
}
