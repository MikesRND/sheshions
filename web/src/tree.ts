import type { ConversationHit, SessionRow } from '../../shared/model.ts'

export const keyOf = (s: SessionRow) => s.provider + '/' + s.id
export const projectName = (path: string | null) =>
  path === null ? 'Unresolved' : path.split('/').filter(Boolean).at(-1) || '/'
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
// A root session with its continuations and forks. It moves and is counted as one item.
// sessions holds every matching session, including continuation parts that a collapsed row hides.
export type TreeFamily = { newest: number; entries: TreeEntry[]; sessions: SessionRow[] }
// A group without a project is the single timeline across all projects.
export type TreeGroup = { project?: string | null; families: TreeFamily[] }

// Deduplicate only after visibility and project filters. A hidden parent must never
// swallow the only visible copy of a matching message.
export function conversationMatches(rows: SessionRow[], hits: ConversationHit[]) {
  const visible = new Set(rows.map(keyOf))
  const matches = new Map(hits.filter((hit) => visible.has(hit.key)).map((hit) => [hit.key, hit]))
  return new Map([...matches].filter(([, hit]) => !hit.inheritedFrom || !matches.has(hit.inheritedFrom)))
}

function compareProjects(a: string | null, b: string | null) {
  if (a === null || b === null) return (a === null ? 1 : 0) - (b === null ? 1 : 0)
  return (
    projectName(a).localeCompare(projectName(b), undefined, { numeric: true, sensitivity: 'base' }) ||
    a.localeCompare(b)
  )
}

export function sessionTree(
  all: SessionRow[],
  matches: Set<string>,
  expanded: Set<string>,
  { project, byProject = false }: { project?: string | null; byProject?: boolean } = {}
): TreeGroup[] {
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
  // A family sorts by the newest row it shows as a match. Context rows and hidden sessions do not move it.
  // A collapsed continuation shows its last part, so that part's time is the one the list displays.
  const newest = new Map<Chain, number>()
  function measure(chain: Chain): number {
    let value = -Infinity
    if (expanded.has(keyOf(chain.parts[0]))) {
      for (const s of chain.parts) if (matches.has(keyOf(s))) value = Math.max(value, s.updatedAt)
    } else if (chain.parts.some((s) => matches.has(keyOf(s)))) value = chain.parts.at(-1)!.updatedAt
    for (const child of chain.children) if (visible.has(child)) value = Math.max(value, measure(child))
    newest.set(chain, value)
    return value
  }
  const roots = chains.filter((chain) => !chain.parent && visible.has(chain))
  for (const root of roots) measure(root)
  const byNewest = (a: Chain, b: Chain) =>
    newest.get(b)! - newest.get(a)! || keyOf(a.parts[0]).localeCompare(keyOf(b.parts[0]))
  function visit(chain: Chain, items: TreeEntry[], sessions: SessionRow[], depth: number) {
    if (!visible.has(chain)) return
    sessions.push(...chain.parts.filter((s) => matches.has(keyOf(s))))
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
    for (const child of [...chain.children].sort(byNewest)) visit(child, items, sessions, depth + 1)
  }
  roots.sort(byNewest)
  // A family stays under its root's project, so a fork made in another project keeps its parent beside it.
  const groups = new Map<string | null | undefined, TreeFamily[]>()
  for (const root of roots) {
    const group = project !== undefined ? project : byProject ? root.parts[0].project : undefined
    const entries: TreeEntry[] = []
    const sessions: SessionRow[] = []
    visit(root, entries, sessions, 0)
    const families = groups.get(group) ?? []
    families.push({ newest: newest.get(root)!, entries, sessions })
    groups.set(group, families)
  }
  const result = [...groups].map(([group, families]) => ({ project: group, families }))
  if (project === undefined && byProject)
    result.sort((a, b) => compareProjects(a.project ?? null, b.project ?? null))
  return result
}
