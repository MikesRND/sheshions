import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react'
import { type ProjectBranch, projectTree } from './project-tree.ts'

function preference(key: string) {
  try {
    return JSON.parse(localStorage.getItem('sheshions.sidebar.' + key) ?? 'null')
  } catch {
    return null
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem('sheshions.sidebar.' + key, JSON.stringify(value))
  } catch {
    /* Preferences are optional. */
  }
}

function ResizableSidebar({ children }: { children: ReactNode }) {
  const [preferred, setPreferred] = useState<number | null>(() => {
    const saved = preference('width')
    return Number.isFinite(saved) ? saved : null
  })
  const [viewport, setViewport] = useState(() => document.documentElement.clientWidth)
  const drag = useRef<{ pointer: number; offset: number } | null>(null)
  const [preview, setPreview] = useState<number | null>(null)
  const min = 176
  const max = Math.max(min, viewport - 430)
  const clamp = (value: number) => Math.max(min, Math.min(max, Math.round(value)))
  const width = clamp(preview ?? preferred ?? (viewport <= 850 ? 185 : 240))
  useEffect(() => {
    const resize = () => setViewport(document.documentElement.clientWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  function commit(value: number) {
    const next = clamp(value)
    setPreferred(next)
    save('width', next)
  }
  function endDrag() {
    drag.current = null
    setPreview(null)
  }
  return (
    <>
      <aside id="project-sidebar" style={{ '--sidebar-width': width + 'px' } as CSSProperties}>
        {children}
      </aside>
      <hr
        className="sidebar-divider"
        tabIndex={0}
        aria-label="Projects sidebar width"
        aria-orientation="vertical"
        aria-controls="project-sidebar"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={width}
        aria-valuetext={width + ' pixels'}
        title="Resize sidebar"
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0) return
          e.preventDefault()
          e.currentTarget.focus()
          e.currentTarget.setPointerCapture(e.pointerId)
          drag.current = { pointer: e.pointerId, offset: e.clientX - width }
          setPreview(width)
        }}
        onPointerMove={(e) => {
          if (drag.current?.pointer === e.pointerId) setPreview(clamp(e.clientX - drag.current.offset))
        }}
        onPointerUp={(e) => {
          if (drag.current?.pointer !== e.pointerId) return
          commit(e.clientX - drag.current.offset)
          endDrag()
          e.currentTarget.releasePointerCapture(e.pointerId)
        }}
        onLostPointerCapture={endDrag}
        onKeyDown={(e) => {
          const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: min, End: max }[e.key]
          if (next === undefined) return
          e.preventDefault()
          commit(next)
        }}
      />
    </>
  )
}

type Props = {
  projects: ReadonlyMap<string | null, number>
  missing: ReadonlySet<string | null>
  selected: string | null | undefined
  onSelect: (path: string | null | undefined) => void
  total: number
}

export function ProjectSidebar({ projects, missing, selected, onSelect, total }: Props) {
  const [collapsed, setCollapsed] = useState(() => {
    const saved = preference('collapsed')
    return new Set<string>(Array.isArray(saved) ? saved.filter((p) => typeof p === 'string') : [])
  })
  function toggle(path: string) {
    const next = new Set(collapsed)
    if (!next.delete(path)) next.add(path)
    setCollapsed(next)
    save('collapsed', [...next])
  }
  function projectButton(path: string | null, label: string, count: number) {
    return (
      <button
        type="button"
        title={path ?? label}
        aria-current={selected === path ? 'page' : undefined}
        className={'navrow ' + (selected === path ? 'chosen' : '')}
        onClick={() => onSelect(path)}
      >
        <span>
          {label}
          {missing.has(path) && ' (missing)'}
        </span>
        <b>{count}</b>
      </button>
    )
  }
  function renderBranch(node: ProjectBranch) {
    const hasChildren = node.children.length > 0
    const open = !collapsed.has(node.path)
    const arrow = (
      <span className="path-arrow" aria-hidden="true">
        {open ? '▾' : '▸'}
      </span>
    )
    return (
      <li key={node.path}>
        <div className="path-row">
          {hasChildren && (
            <button
              type="button"
              className={node.count === undefined ? 'navrow path-group' : 'disclosure'}
              title={node.path}
              aria-label={(open ? 'Collapse ' : 'Expand ') + node.path}
              aria-expanded={open}
              onClick={() => toggle(node.path)}
            >
              {arrow}
              {node.count === undefined && <span>{node.label}</span>}
            </button>
          )}
          {node.count !== undefined && projectButton(node.path, node.label, node.count)}
        </div>
        {open && hasChildren && <ul>{node.children.map(renderBranch)}</ul>}
      </li>
    )
  }
  return (
    <ResizableSidebar>
      <div className="brand">
        <span className="mark" aria-hidden="true">
          ≋
        </span>
        Sheshions
      </div>
      <nav aria-label="Projects">
        <button
          type="button"
          className={'navrow all ' + (selected === undefined ? 'chosen' : '')}
          aria-current={selected === undefined ? 'page' : undefined}
          onClick={() => onSelect(undefined)}
        >
          <span>All sessions</span>
          <b>{total}</b>
        </button>
        <h2>Projects</h2>
        <ul className="project-paths">
          {projectTree(projects).map(renderBranch)}
          {projects.has(null) && (
            <li>
              <div className="path-row">{projectButton(null, 'Unresolved', projects.get(null)!)}</div>
            </li>
          )}
        </ul>
      </nav>
    </ResizableSidebar>
  )
}
