import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  isProvider,
  type Provider,
  providerNames,
  providers,
  type SessionList,
  type SessionRow
} from '../../shared/model.ts'
import { DeleteSession } from './DeleteSession.tsx'
import { NewSession } from './NewSession.tsx'
import { ProjectSidebar } from './ProjectSidebar.tsx'
import { RenameSession } from './RenameSession.tsx'
import { groupLimit, projectSections, type Section, timeline } from './sections.ts'
import { conversationMatches, keyOf, projectName, sessionTree, type TreeEntry } from './tree.ts'
import { useConversationSearch } from './useConversationSearch.ts'
import { type View, ViewBar } from './ViewBar.tsx'
import './style.css'

type Action = 'open' | 'retry' | 'release'
const providerName = (s: SessionRow) => providerNames[s.provider]
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
// Today's sessions show a time so the order within a day is visible.
function updatedLabel(at: number, now = new Date()) {
  const when = new Date(at)
  if (when.toDateString() === now.toDateString()) return time.format(when)
  return (when.getFullYear() === now.getFullYear() ? day : date).format(when)
}
const viewKey = 'sheshions.view.v1'
function savedView(): View {
  try {
    return JSON.parse(localStorage.getItem(viewKey) || '{}').view === 'projects' ? 'projects' : 'recent'
  } catch {
    return 'recent'
  }
}
// Project groups opened with Show more stay open for this browser tab.
const openGroupsKey = 'sheshions.open-groups'
function savedOpenGroups() {
  try {
    const value = JSON.parse(sessionStorage.getItem(openGroupsKey) || '[]')
    return new Set<string>(Array.isArray(value) ? value.filter((key) => typeof key === 'string') : [])
  } catch {
    return new Set<string>()
  }
}
const defaultFilters: { sdk: boolean; subagents: boolean; archived: boolean; provider: Provider | 'all' } = {
  sdk: true,
  subagents: false,
  archived: false,
  provider: 'all'
}
const filterKey = 'sheshions.filters.v1'
function savedFilters(): typeof defaultFilters {
  try {
    const value = JSON.parse(localStorage.getItem(filterKey) || '{}')
    return {
      sdk: typeof value.sdk === 'boolean' ? value.sdk : true,
      subagents: value.subagents === true,
      archived: value.archived === true,
      provider: isProvider(value.provider) ? value.provider : ('all' as const)
    }
  } catch {
    return defaultFilters
  }
}
function stateLabel(s: SessionRow) {
  if (s.launch?.state === 'uncertain') return 'Check reservation'
  if (s.presence?.state === 'unknown')
    return { claude: 'Check registration', codex: 'Check writer lock', opencode: 'Check processes' }[
      s.provider
    ]
  if (s.presence?.state === 'running') return 'Running'
  if (s.launch?.state === 'started') return s.provider === 'claude' ? 'Starting' : 'Tab launched'
  if (s.launch?.state === 'pending' || s.launch?.state === 'claimed') return 'Starting'
  return ''
}

function App() {
  const [data, setData] = useState<SessionList>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [project, setProject] = useState<string | null | undefined>(undefined)
  const [creating, setCreating] = useState<{ parent?: SessionRow; project?: string }>()
  const [filters, setFilters] = useState(savedFilters)
  const { sdk, subagents, archived, provider } = filters
  useEffect(() => {
    try {
      localStorage.setItem(filterKey, JSON.stringify(filters))
    } catch {
      /* Storage is optional. */
    }
  }, [filters])
  const [view, setView] = useState(savedView)
  const [openGroups, setOpenGroups] = useState(savedOpenGroups)
  useEffect(() => {
    try {
      localStorage.setItem(viewKey, JSON.stringify({ view }))
      sessionStorage.setItem(openGroupsKey, JSON.stringify([...openGroups]))
    } catch {
      /* Storage is optional. */
    }
  }, [view, openGroups])
  const [query, setQuery] = useState('')
  const conversations = useConversationSearch(data)
  const [detail, setDetail] = useState('')
  const [expanded, setExpanded] = useState(new Set<string>())
  const [busy, setBusy] = useState('')
  const [notice, setNotice] = useState({ row: '', text: '' })
  const [picker, setPicker] = useState<{ row: string; action: Action; path: string; remember: boolean }>()
  const search = useRef<HTMLInputElement>(null)
  const focusReplacement = useCallback((field: HTMLInputElement | null) => field?.focus(), [])
  const generation = useRef(0)
  const reload = useCallback(async () => {
    const seq = ++generation.current
    setLoading(true)
    try {
      const response = await fetch('/api/tree')
      if (!response.ok) throw Error('Could not read the session list (' + response.status + ')')
      const next: SessionList = await response.json()
      if (seq === generation.current) {
        setData(next)
        setError('')
      }
    } catch (e) {
      if (seq === generation.current) setError(String(e))
    } finally {
      if (seq === generation.current) setLoading(false)
    }
  }, [])
  useEffect(() => {
    void reload()
    const focus = () => {
      void reload()
    }
    const shortcut = (ev: KeyboardEvent) => {
      if (ev.key === '/' && !(ev.target instanceof HTMLInputElement)) {
        ev.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('focus', focus)
    window.addEventListener('keydown', shortcut)
    return () => {
      window.removeEventListener('focus', focus)
      window.removeEventListener('keydown', shortcut)
    }
  }, [reload])
  const rows = (data?.sessions ?? []).filter(
    (s) => (!s.agent || (s.provider === 'claude' ? sdk : subagents)) && (archived || !s.archived)
  )
  const projects = new Map<string | null, number>()
  for (const s of rows) projects.set(s.project, (projects.get(s.project) ?? 0) + 1)
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const eligible = rows.filter(
    (s) => (project === undefined || s.project === project) && (provider === 'all' || s.provider === provider)
  )
  const excerpts = conversationMatches(eligible, conversations.results?.hits ?? [])
  const filtered = eligible.filter((s) => {
    if (conversations.active) return excerpts.has(keyOf(s))
    const corpus = [s.alias, s.title, s.provider, s.project ?? 'Unresolved', s.cwd, s.id]
      .join(' ')
      .toLowerCase()
    return terms.every((word) => corpus.includes(word))
  })
  // A selected project uses the grouped layout with its heading. All sessions follows the chosen view.
  const grouped = project !== undefined || view === 'projects'
  const columns = 6
  // Always expose the actual matching part during a conversation search.
  const openParts = conversations.active ? new Set(data?.sessions.map(keyOf)) : expanded
  const groups = sessionTree(data?.sessions ?? [], new Set(filtered.map(keyOf)), openParts, {
    project,
    byProject: view === 'projects'
  })
  // A search or a selected project lists every match. Otherwise each project starts with its newest few.
  const sections = grouped
    ? projectSections(groups, openGroups, project === undefined && !terms.length ? groupLimit : undefined)
    : timeline(groups[0]?.families ?? [])
  const latest = new Map<string, number>()
  for (const s of rows)
    if (s.project && s.projectExists !== false)
      latest.set(s.project, Math.max(latest.get(s.project) ?? 0, s.updatedAt))
  const recentProjects = [...latest]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([path]) => path)
  function toggleGroup(key: string) {
    setOpenGroups((previous) => {
      const next = new Set(previous)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }
  const missingProjects = new Set(
    data?.sessions.filter((s) => s.project && s.projectExists === false).map((s) => s.project)
  )
  function toggleParts(key: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  async function act(s: SessionRow, action: Action, choice?: { path: string; remember: boolean }) {
    if (
      action === 'release' &&
      !confirm('Release this reservation only if you have confirmed Claude has exited. Continue?')
    )
      return
    const row = keyOf(s)
    setBusy(row)
    setDetail(row)
    setNotice({ row, text: '' })
    try {
      const res = await fetch('/api/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
        body: JSON.stringify({
          provider: s.provider,
          id: s.id,
          attemptId: s.launch?.id,
          action,
          replacementDirectory: choice?.path,
          originalDirectory: s.cwd,
          rememberDirectory: choice?.remember
        })
      })
      const result = await res.json()
      if (result.chooseDirectory) {
        setPicker({ row, action, path: result.confirmDirectory ?? '', remember: false })
        return
      }
      if (res.ok) setPicker(undefined)
      const text = result.error || (action === 'release' ? 'Reservation checked.' : '')
      setNotice({ row, text })
      await reload()
    } catch (e) {
      setNotice({ row, text: String(e) })
    } finally {
      setBusy('')
    }
  }

  function extraAction(s: SessionRow) {
    const state = s.launch?.state
    if (state === 'uncertain') return { action: 'release' as const, label: 'Release reservation…' }
    if (state === 'pending') return { action: 'retry' as const, label: 'Retry pending launch' }
  }
  function sectionHeading({ label, project: p = null, count }: Section) {
    if (label)
      return (
        <tr className="divider-row">
          <th scope="rowgroup" colSpan={columns}>
            {label} <span className="group-count">{count}</span>
          </th>
        </tr>
      )
    const name = projectName(p)
    return (
      <tr className="group-row">
        <th scope="rowgroup" colSpan={columns - 1}>
          <div className="group-label">
            <span className="group-name">
              {name}
              {missingProjects.has(p) && ' (missing)'}
            </span>
            <span className="group-count">{count}</span>
            {p && <small title={p}>{p}</small>}
          </div>
        </th>
        <td className="col-open">
          {p !== null && !missingProjects.has(p) && data?.canLaunch && (
            <button
              type="button"
              className="group-new"
              aria-label={'New session in ' + name}
              onClick={() => setCreating({ project: p })}
            >
              New<span className="wide"> session</span>
            </button>
          )}
        </td>
      </tr>
    )
  }

  // heading is the project of the row's group, or undefined in the timeline.
  function sessionRows(
    { session: s, depth, context, chainKey, parts, part, relation }: TreeEntry,
    heading?: string | null
  ) {
    const key = keyOf(s),
      excerpt = excerpts.get(key),
      label = stateLabel(s),
      extra = extraAction(s),
      message = (notice.row === key && notice.text) || s.launch?.error
    return (
      <React.Fragment key={key}>
        <tr className={context ? 'session-row context' : 'session-row'}>
          <td className="col-project">
            {(heading === undefined || s.project !== heading) && (
              <button
                type="button"
                className="project-link"
                title={s.project ?? 'Unresolved'}
                onClick={() => setProject(s.project)}
              >
                <span className="visually-hidden">Show project </span>
                {projectName(s.project)}
                {missingProjects.has(s.project) && ' (missing)'}
              </button>
            )}
          </td>
          <td className="col-session">
            <div className="cell" style={{ '--depth': depth } as React.CSSProperties}>
              {depth > 0 && (
                <span className="branch" aria-hidden="true">
                  ↳
                </span>
              )}
              {!conversations.active && parts > 1 && (!part || part === 1) && (
                <button
                  type="button"
                  className="parts"
                  aria-expanded={!!part}
                  onClick={() => toggleParts(chainKey)}
                >
                  {part ? '▾' : '▸'} {parts} parts
                </button>
              )}
              <button
                type="button"
                className="session"
                aria-expanded={detail === key}
                onClick={() => setDetail(detail === key ? '' : key)}
              >
                <span className={'provider compact ' + s.provider}>{providerName(s)}</span>
                {relation && relation !== 'Subagent' && <small className="relation">{relation}</small>}
                {part && parts > 1 && (
                  <small>
                    {part}/{parts}
                  </small>
                )}
                <strong>{s.alias ?? s.title}</strong>
                {s.agent && <small className="source">{s.provider === 'claude' ? 'SDK' : 'Subagent'}</small>}
                {context && <small className="source">{s.archived ? 'Archived parent' : 'Context'}</small>}
                {heading !== undefined && s.project !== heading && (
                  <small className="source project-tag" title={s.project ?? 'Unresolved'}>
                    {projectName(s.project)}
                  </small>
                )}
              </button>
            </div>
            {excerpt && (
              <p className="excerpt">
                <span>{excerpt.role === 'user' ? 'You' : providerName(s)}</span> {excerpt.before}
                <mark>{excerpt.match}</mark>
                {excerpt.after}
              </p>
            )}
          </td>
          <td className="col-provider">
            <span className={'provider ' + s.provider}>{providerName(s)}</span>
          </td>
          <td className="col-status">{label && <small className="status">{label}</small>}</td>
          <td className="col-updated">
            <time
              dateTime={s.updatedAt ? new Date(s.updatedAt).toISOString() : undefined}
              title={
                (s.approximate ? 'Approximate · ' : '') +
                (s.updatedAt ? new Date(s.updatedAt).toLocaleString() : 'Unknown')
              }
            >
              {s.updatedAt ? updatedLabel(s.updatedAt) : '—'}
            </time>
          </td>
          <td className="col-open">
            <button
              type="button"
              className="open"
              aria-label={'Open ' + (s.alias ?? s.title) + ' in terminal'}
              disabled={!data?.canLaunch || !!busy || !!extra || s.launch?.state === 'claimed'}
              onClick={() => void act(s, 'open')}
            >
              Open ↗
            </button>
          </td>
        </tr>
        {detail === key && (
          <tr className="detail-row">
            <td colSpan={columns}>
              <dl>
                {data?.canLaunch && (
                  <>
                    <dt>Branch</dt>
                    <dd>
                      <button type="button" onClick={() => setCreating({ parent: s })}>
                        Fork session…
                      </button>
                    </dd>
                  </>
                )}
                {data?.canRename && (
                  <>
                    <dt>Dashboard name</dt>
                    <dd>
                      <RenameSession session={s} onSaved={reload} />
                    </dd>
                  </>
                )}
                {s.alias && (
                  <>
                    <dt>Provider title</dt>
                    <dd>{s.title}</dd>
                  </>
                )}
                <dt>Session ID</dt>
                <dd>{s.id}</dd>
                {s.parent && (
                  <>
                    <dt>Display parent</dt>
                    <dd>
                      {s.parent.parent}
                      {s.parentTie && ' (equal evidence rank, ordered by ID)'}
                    </dd>
                  </>
                )}
                {s.evidence?.map((e) => (
                  <React.Fragment key={JSON.stringify(e)}>
                    <dt>Lineage</dt>
                    <dd>
                      {e.kind} · {e.source} · {e.confidence} · {e.parent} → {e.child}
                    </dd>
                  </React.Fragment>
                ))}
                {s.attachedTo && (
                  <>
                    <dt>Attached to</dt>
                    <dd>{s.attachedTo}</dd>
                  </>
                )}
                <dt>Working directory</dt>
                <dd>
                  {s.cwd || 'Unknown'}
                  {s.cwd && !s.directoryExists && ' (unavailable)'}
                </dd>
                {s.agent && (
                  <>
                    <dt>Source</dt>
                    <dd>{s.provider === 'claude' ? 'Programmatic' : 'Subagent'}</dd>
                  </>
                )}
                {extra && (
                  <>
                    <dt>Launch</dt>
                    <dd>
                      <button
                        type="button"
                        disabled={!data?.canLaunch || !!busy}
                        onClick={() => void act(s, extra.action)}
                      >
                        {extra.label}
                      </button>
                    </dd>
                  </>
                )}
                {s.archived && (
                  <>
                    <dt>Archive</dt>
                    <dd>Archived</dd>
                  </>
                )}
                {s.presence?.evidence.map((e) => (
                  <React.Fragment key={e.path}>
                    <dt>Registration</dt>
                    <dd>
                      {e.scope} · {e.path} · modified {new Date(e.modifiedAt).toISOString()}
                    </dd>
                  </React.Fragment>
                ))}
                {data?.canDelete && s.deleteRevision && (
                  <>
                    <dt>History</dt>
                    <dd>
                      <DeleteSession
                        session={s}
                        refresh={reload}
                        onDeleted={() => {
                          setData(
                            (current) =>
                              current && {
                                ...current,
                                sessions: current.sessions.filter((row) => keyOf(row) !== keyOf(s))
                              }
                          )
                          setDetail('')
                        }}
                      />
                    </dd>
                  </>
                )}
              </dl>
              {picker?.row === key && (
                <form
                  className="recovery"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void act(s, picker.action, picker)
                  }}
                >
                  <label>
                    Replacement directory
                    <input
                      ref={focusReplacement}
                      required
                      list="project-directories"
                      placeholder="/absolute/WSL/path"
                      value={picker.path}
                      onChange={(e) => setPicker({ ...picker, path: e.target.value })}
                    />
                  </label>
                  <small>This session will use the checkout in the selected directory.</small>
                  <label>
                    <input
                      type="checkbox"
                      checked={picker.remember}
                      onChange={(e) => setPicker({ ...picker, remember: e.target.checked })}
                    />{' '}
                    {s.cwd
                      ? 'Remember for sessions with this original directory'
                      : 'Remember for this session'}
                  </label>
                  <div>
                    <button type="submit" disabled={!!busy || !data?.canLaunch}>
                      Open here
                    </button>{' '}
                    <button type="button" onClick={() => setPicker(undefined)}>
                      Cancel
                    </button>
                  </div>
                </form>
              )}
            </td>
          </tr>
        )}
        {message && (
          <tr className="message-row">
            <td colSpan={columns}>
              <p role="status" className="rowmsg">
                {message}
              </p>
            </td>
          </tr>
        )}
      </React.Fragment>
    )
  }
  return (
    <div className="app">
      <ProjectSidebar
        projects={projects}
        missing={missingProjects}
        selected={project}
        onSelect={setProject}
        total={rows.length}
      />
      <main>
        <datalist id="project-directories">
          {[...new Set(data?.sessions.flatMap((s) => (s.project && s.projectExists ? [s.project] : [])))]
            .sort()
            .map((path) => (
              <option key={path} value={path} />
            ))}
        </datalist>
        <header>
          <div>
            <h1>{project === undefined ? 'Session library' : projectName(project)}</h1>
            <p>
              {project ||
                (data
                  ? rows.length + ' sessions across ' + projects.size + ' project groups'
                  : 'Reading local session stores…')}
            </p>
          </div>
          <div className="actions">
            <button type="button" disabled={!data?.canLaunch} onClick={() => setCreating({})}>
              New session
            </button>
            <button type="button" className="refresh" disabled={loading} onClick={() => void reload()}>
              {loading ? 'Refreshing…' : '↻  Refresh'}
            </button>
          </div>
        </header>
        {creating && (
          <NewSession
            initialProject={
              creating.parent
                ? (creating.parent.directoryExists && creating.parent.cwd) ||
                  creating.parent.replacementDirectory ||
                  (creating.parent.projectExists && creating.parent.project) ||
                  ''
                : (creating.project ?? (project && !missingProjects.has(project) ? project : ''))
            }
            initialProvider={creating.parent?.provider ?? (provider === 'all' ? 'claude' : provider)}
            parent={creating.parent}
            onClose={() => setCreating(undefined)}
            refresh={reload}
          />
        )}
        <div className="tools">
          <search>
            <form
              className="search"
              onSubmit={(e) => {
                e.preventDefault()
                if (!conversations.pending) conversations.submit(query)
              }}
            >
              <span aria-hidden="true">⌕</span>
              <input
                ref={search}
                aria-label="Search sessions"
                placeholder="Search sessions, projects, IDs or messages"
                value={query}
                onChange={(e) => {
                  conversations.clear()
                  setQuery(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    if (!conversations.active) setQuery('')
                    conversations.clear()
                  }
                }}
              />
              {query.trim() ? (
                conversations.active && !conversations.error ? (
                  <button
                    type="button"
                    onClick={() => {
                      conversations.clear()
                      setQuery('')
                      search.current?.focus()
                    }}
                  >
                    Back to sessions
                  </button>
                ) : (
                  <button type="submit" disabled={!data}>
                    Search conversations
                  </button>
                )
              ) : (
                <kbd>/</kbd>
              )}
            </form>
          </search>
          {conversations.active && (
            <p className="search-status" role="status">
              {conversations.pending
                ? 'Searching local conversations…'
                : conversations.error ||
                  `${filtered.length} matching ${filtered.length === 1 ? 'session' : 'sessions'} in this view`}
              {!!conversations.results?.skipped &&
                ` · Unreadable conversations: ${conversations.results.skipped}`}
            </p>
          )}
          <ViewBar
            view={view}
            project={project}
            recent={recentProjects}
            onChoose={(choice) => {
              setView(choice)
              setProject(undefined)
            }}
            onProject={setProject}
          />
          <div className="filterbar">
            <fieldset className="segments" aria-label="Provider">
              {(['all', ...providers] as const).map((p) => (
                <button
                  type="button"
                  key={p}
                  aria-pressed={provider === p}
                  onClick={() => setFilters({ ...filters, provider: p })}
                >
                  {p === 'all' ? 'All providers' : providerNames[p]}
                </button>
              ))}
            </fieldset>
            <div className="view-options">
              <details className="filters">
                <summary>Filters{!sdk || subagents || archived ? ' •' : ''}</summary>
                <div>
                  <label>
                    <input
                      type="checkbox"
                      checked={sdk}
                      onChange={(e) => setFilters({ ...filters, sdk: e.target.checked })}
                    />{' '}
                    Include Claude SDK sessions
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={subagents}
                      onChange={(e) => setFilters({ ...filters, subagents: e.target.checked })}
                    />{' '}
                    Include Codex and opencode subagents
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={archived}
                      onChange={(e) => setFilters({ ...filters, archived: e.target.checked })}
                    />{' '}
                    Include archived sessions
                  </label>
                </div>
              </details>
            </div>
          </div>
        </div>
        {error && (
          <p className="notice" role="alert">
            {error}
          </p>
        )}
        {!!data?.errors.length && (
          <details className="notice">
            <summary>Some sessions could not be read</summary>
            {[...new Set(data.errors)].map((e) => (
              <p key={e}>{e}</p>
            ))}
          </details>
        )}
        {data && !data?.canLaunch && (
          <p className="notice">
            {!data.canRename && 'Read-only view. '}Terminal launching is unavailable in this dashboard.
          </p>
        )}
        {data && !sections.length && !conversations.pending && !conversations.error && (
          <p className="empty">
            {conversations.active
              ? 'No matching messages. Try a shorter phrase or change your filters.'
              : 'No sessions match this view.'}
          </p>
        )}
        {!!sections.length && (
          <div className="sessions-wrap">
            <table className={grouped ? 'sessions grouped' : 'sessions'}>
              <thead>
                <tr>
                  <th scope="col" className="col-project">
                    <span>Project</span>
                  </th>
                  <th scope="col" className="col-session">
                    Session
                  </th>
                  <th scope="col" className="col-provider">
                    <span>Provider</span>
                  </th>
                  <th scope="col" className="col-status">
                    <span>Status</span>
                  </th>
                  <th scope="col" className="col-updated">
                    <span>Updated</span>
                  </th>
                  <th scope="col" className="col-open">
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              {sections.map((section) => (
                <tbody key={section.key}>
                  {sectionHeading(section)}
                  {section.families.flatMap((family) =>
                    family.entries.map((entry) =>
                      sessionRows(entry, section.label ? undefined : section.project)
                    )
                  )}
                  {section.canCollapse && (
                    <tr className="more-row">
                      <td className="col-project" />
                      <td colSpan={columns - 1}>
                        <button
                          type="button"
                          className="more"
                          aria-expanded={!section.hidden}
                          onClick={() => toggleGroup(section.key)}
                        >
                          {section.hidden ? 'Show ' + section.hidden + ' more' : 'Show fewer'}
                        </button>
                      </td>
                    </tr>
                  )}
                </tbody>
              ))}
            </table>
          </div>
        )}
        {data && <footer>Last refreshed {time.format(data.scannedAt)}</footer>}
      </main>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
