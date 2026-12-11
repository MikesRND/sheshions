import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { projectName } from './tree.ts'

export type View = 'recent' | 'projects'
const fewest = 3

type Props = {
  view: View
  // undefined shows every project in the chosen view.
  project: string | null | undefined
  // Most recently used first.
  recent: string[]
  onChoose: (view: View) => void
  onProject: (project: string | null) => void
}

// One choice of page: every session by time, every project, or one project.
export function ViewBar({ view, project, recent, onChoose, onProject }: Props) {
  const row = useRef<HTMLFieldSetElement>(null)
  // A count belongs to one list of projects at one row width. Without a current count, every
  // candidate renders once so the ones on the first line can be counted.
  const [resizes, setResizes] = useState(0)
  const [fit, setFit] = useState<{ layout: string; count: number }>()
  const layout = resizes + '\n' + recent.join('\n')
  const count = fit?.layout === layout ? fit.count : undefined
  useEffect(() => {
    if (!row.current) return
    let width: number | undefined
    const observer = new ResizeObserver(([entry]) => {
      if (width !== undefined && entry.contentRect.width !== width) setResizes((n) => n + 1)
      width = entry.contentRect.width
    })
    observer.observe(row.current)
    return () => observer.disconnect()
  }, [])
  // Runs before the browser paints, so the uncounted row is never visible.
  useLayoutEffect(() => {
    if (count !== undefined || !row.current) return
    const first = row.current.firstElementChild
    const firstLine = first instanceof HTMLElement ? first.offsetTop : 0
    const fitting = [...row.current.querySelectorAll<HTMLElement>('[data-recent]')].filter(
      (button) => button.offsetTop === firstLine
    ).length
    setFit({ layout, count: Math.max(fewest, fitting) })
  })
  const projects: (string | null)[] = recent.slice(0, count ?? recent.length)
  // Keep a project chosen elsewhere visible beside the recent ones.
  if (project !== undefined && !projects.includes(project)) projects.push(project)
  return (
    <fieldset ref={row} className="segments viewbar" aria-label="View">
      <button
        type="button"
        aria-pressed={project === undefined && view === 'recent'}
        onClick={() => onChoose('recent')}
      >
        Recent sessions
      </button>
      <button
        type="button"
        aria-pressed={project === undefined && view === 'projects'}
        onClick={() => onChoose('projects')}
      >
        All projects
      </button>
      {projects.length > 0 && <span>Recent projects:</span>}
      {projects.map((path) => (
        <button
          type="button"
          key={path ?? '\0unresolved'}
          data-recent=""
          title={path ?? undefined}
          aria-pressed={project === path}
          onClick={() => onProject(path)}
        >
          {projectName(path)}
        </button>
      ))}
    </fieldset>
  )
}
