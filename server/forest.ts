import { type Lineage, type Session, uuid } from '../shared/model.ts'

function rank(e: Lineage) {
  if (e.source === 'thread_spawn_edges') return 0
  if (e.kind === 'subagent') return 1
  if (e.confidence === 'candidate') return e.source === 'forkedFrom' ? 5 : 6
  if (e.kind === 'fork') return 2
  return e.source === 'continued-in' ? 4 : 3
}

export function resolveLineage(sessions: Session[]) {
  for (const provider of ['claude', 'codex']) {
    const rows = sessions.filter((s) => s.provider === provider)
    const byId = new Map(rows.map((s) => [s.id, s]))
    const edges = rows
      .flatMap((s) => s.evidence ?? [])
      .filter((e) => uuid.test(e.parent) && uuid.test(e.child) && e.parent !== e.child)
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
