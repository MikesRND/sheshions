import type { TreeFamily, TreeGroup } from './tree.ts'

// One block of the session table: a timeline divider or a project group.
export type Section = {
  key: string
  label?: string
  project?: string | null
  families: TreeFamily[]
  // Matching sessions in the whole section, and how many of them the limit hides.
  count: number
  hidden: number
  canCollapse: boolean
}
export const groupLimit = 3
export const groupKey = (project: string | null) => project ?? '\0unresolved'

const matching = (families: TreeFamily[]) =>
  families.reduce((n, family) => n + family.entries.filter((entry) => !entry.context).length, 0)

// Periods start at local midnight, so a day with a clock change still counts as one day.
function age(at: number, now: Date) {
  const daysAgo = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - n).getTime()
  return at >= daysAgo(0)
    ? 'Today'
    : at >= daysAgo(1)
      ? 'Yesterday'
      : at >= daysAgo(7)
        ? 'Previous 7 days'
        : at >= daysAgo(30)
          ? 'Previous 30 days'
          : 'Older'
}

// Families arrive newest first. A family moves to the top, whatever its age, when the provider confirms
// one of its matching sessions is running. A pending launch or an unverified lock does not count.
export function timeline(families: TreeFamily[], now = new Date()) {
  const confirmed = (family: TreeFamily) => family.sessions.filter((s) => s.presence?.state === 'running')
  const blocks = new Map<string, TreeFamily[]>([['Running', []]])
  for (const family of families) {
    const label = confirmed(family).length ? 'Running' : age(family.newest, now)
    const block = blocks.get(label) ?? []
    block.push(family)
    blocks.set(label, block)
  }
  return [...blocks]
    .filter(([, block]) => block.length)
    .map(
      ([label, block]): Section => ({
        key: label,
        label,
        families: block,
        // Running counts running sessions. An idle fork shown beside its running parent is not one.
        count:
          label === 'Running'
            ? block.reduce((n, family) => n + confirmed(family).length, 0)
            : matching(block),
        hidden: 0,
        canCollapse: false
      })
    )
}

// With a limit, each closed group shows its newest families. One extra family is not worth a button.
export function projectSections(groups: TreeGroup[], open: ReadonlySet<string>, limit?: number) {
  return groups.map(({ project = null, families }): Section => {
    const key = groupKey(project)
    const long = limit !== undefined && families.length > limit + 1
    const shown = long && !open.has(key) ? families.slice(0, limit) : families
    const count = matching(families)
    return { key, project, families: shown, count, hidden: count - matching(shown), canCollapse: long }
  })
}
