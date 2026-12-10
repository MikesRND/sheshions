import type { SessionRow } from '../../shared/model.ts'

export const keyOf = (s: SessionRow) => s.provider + '/' + s.id
type Chain = { parts: SessionRow[]; children: Chain[]; parent?: Chain; updated: number }
export type TreeEntry = {
  session: SessionRow
  depth: number
  context: boolean
  chainKey: string
  parts: number
  part?: number
  relation?: string
}

export function sessionTree(
  all: SessionRow[],
  matches: Set<string>,
  expanded: Set<string>,
  project?: string | null
) {
  const byId = new Map(all.map((s) => [keyOf(s), s]))
  const next = new Map<string, SessionRow>()
  // Continuation order follows the edges. At a split, the earliest successor stays on the main line.
  for (const s of [...all].sort(
    (a, b) => (a.firstActivity ?? Infinity) - (b.firstActivity ?? Infinity) || a.id.localeCompare(b.id)
  )) {
    if (s.parent?.kind !== 'continuation') continue
    const parent = s.provider + '/' + s.parent.parent
    if (byId.has(parent) && !next.has(parent)) next.set(parent, s)
  }
  const successors = new Set(next.values())
  const chains: Chain[] = []
  const chainOf = new Map<string, Chain>()
  for (const start of all) {
    if (successors.has(start)) continue
    const chain: Chain = { parts: [], children: [], updated: 0 }
    for (let s: SessionRow | undefined = start; s; s = next.get(keyOf(s))) {
      chain.parts.push(s)
      chain.updated = Math.max(chain.updated, s.updatedAt)
      chainOf.set(keyOf(s), chain)
    }
    chains.push(chain)
  }
  chains.sort((a, b) => b.updated - a.updated || keyOf(a.parts[0]).localeCompare(keyOf(b.parts[0])))
  for (const chain of chains) {
    const first = chain.parts[0]
    if (first.parent) chain.parent = chainOf.get(first.provider + '/' + first.parent.parent)
    chain.parent?.children.push(chain)
  }
  const visible = new Set<Chain>()
  for (const key of matches) {
    let chain = chainOf.get(key)
    while (chain && !visible.has(chain)) {
      visible.add(chain)
      chain = chain.parent
    }
  }
  const groups = new Map<string | null, TreeEntry[]>()
  function visit(chain: Chain, items: TreeEntry[], depth: number) {
    if (!visible.has(chain)) return
    const first = chain.parts[0],
      chainKey = keyOf(first)
    const isExpanded = expanded.has(chainKey)
    const parts = isExpanded ? chain.parts : [chain.parts.at(-1)!]
    const relation = !first.parent
      ? undefined
      : !chain.parent
        ? 'Parent unavailable'
        : first.parent.kind === 'fork'
          ? first.parent.confidence === 'candidate'
            ? 'Possible fork'
            : 'Fork'
          : first.parent.kind === 'continuation'
            ? 'Continuation'
            : 'Subagent'
    const context = !chain.parts.some((s) => matches.has(keyOf(s)))
    for (const [i, s] of parts.entries())
      items.push({
        session: s,
        chainKey,
        parts: chain.parts.length,
        part: isExpanded ? i + 1 : undefined,
        depth,
        relation: i === 0 ? relation : undefined,
        context: isExpanded ? !matches.has(keyOf(s)) : context
      })
    for (const child of chain.children) visit(child, items, depth + 1)
  }
  for (const root of chains) {
    if (root.parent || !visible.has(root)) continue
    const group = project === undefined ? root.parts[0].project : project
    const items = groups.get(group) ?? []
    visit(root, items, 0)
    groups.set(group, items)
  }
  return groups
}
