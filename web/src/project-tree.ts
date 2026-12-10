export type ProjectBranch = {
  path: string
  label: string
  count?: number
  children: ProjectBranch[]
}

export function projectTree(projects: ReadonlyMap<string | null, number>): ProjectBranch[] {
  const root: ProjectBranch = { path: '/', label: '/', children: [] }
  const branches = new Map([[root.path, root]])
  function branch(path: string): ProjectBranch {
    const existing = branches.get(path)
    if (existing) return existing
    const slash = path.lastIndexOf('/')
    const parent = branch(path.slice(0, slash) || '/')
    const node = { path, label: path.slice(slash + 1) || '/', children: [] }
    branches.set(path, node)
    parent.children.push(node)
    return node
  }
  for (const [path, count] of projects) {
    if (path !== null) branch(path).count = count
  }
  function compact(node: ProjectBranch, label: string): ProjectBranch {
    // Compact directory-only chains. Each selectable project keeps its own row.
    while (node.count === undefined && node.children.length === 1 && node.children[0].count === undefined) {
      node = node.children[0]
      label += (label.endsWith('/') ? '' : '/') + node.label
    }
    const children = node.children.sort((a, b) => a.label.localeCompare(b.label))
    return { ...node, label, children: children.map((child) => compact(child, child.label)) }
  }
  if (root.count !== undefined) return [compact(root, '/')]
  return root.children
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((child) => compact(child, '/' + child.label))
}
