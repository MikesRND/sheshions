import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { SessionList, SessionRow } from '../../shared/model.ts'
import { NewSession } from './NewSession.tsx'
import { RenameSession } from './RenameSession.tsx'
import { keyOf, sessionTree } from './tree.ts'
import './style.css'

type Action = 'open' | 'retry' | 'release'
const projectName = (path: string | null) =>
  path === null ? 'Unresolved' : path.split('/').filter(Boolean).at(-1) || '/'
const providerName = (s: SessionRow) => (s.provider === 'claude' ? 'Claude' : 'Codex')
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const defaultFilters = { sdk: true, subagents: false, archived: false, provider: 'all' }
const filterKey = 'sheshions.filters.v1'
function savedFilters() {
  try {
    const value = JSON.parse(localStorage.getItem(filterKey) || '{}')
    return {
      sdk: typeof value.sdk === 'boolean' ? value.sdk : true,
      subagents: value.subagents === true,
      archived: value.archived === true,
      provider: ['claude', 'codex'].includes(value.provider) ? String(value.provider) : 'all'
    }
  } catch {
    return defaultFilters
  }
}
function stateLabel(s: SessionRow) {
  if (s.launch?.state === 'uncertain') return 'Check reservation'
  if (s.presence?.state === 'unknown')
    return s.provider === 'codex' ? 'Check writer lock' : 'Check registration'
  if (s.presence?.state === 'running') return 'Running'
  if (s.launch?.state === 'started') return s.provider === 'codex' ? 'Tab launched' : 'Starting'
  if (s.launch?.state === 'pending' || s.launch?.state === 'claimed') return 'Starting'
  return ''
}

function App() {
  const [data, setData] = useState<SessionList>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [project, setProject] = useState<string | null | undefined>(undefined)
  const [creating, setCreating] = useState<{ parent?: SessionRow }>()
  const [filters, setFilters] = useState(savedFilters)
  const { sdk, subagents, archived, provider } = filters
  useEffect(() => {
    try {
      localStorage.setItem(filterKey, JSON.stringify(filters))
    } catch {
      /* Storage is optional. */
    }
  }, [filters])
  const [query, setQuery] = useState('')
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
  const filtered = rows.filter((s) => {
    if ((project !== undefined && s.project !== project) || (provider !== 'all' && s.provider !== provider))
      return false
    const corpus = [s.alias, s.title, s.provider, s.project ?? 'Unresolved', s.cwd, s.id]
      .join(' ')
      .toLowerCase()
    return terms.every((word) => corpus.includes(word))
  })
  const groups = sessionTree(data?.sessions ?? [], new Set(filtered.map(keyOf)), expanded, project)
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
  return (
    <div className="app">
      <aside>
        <div className="brand">
          <span className="mark" aria-hidden="true">
            ≋
          </span>
          Sheshions
        </div>
        <nav aria-label="Projects">
          <button
            type="button"
            className={'navrow all ' + (project === undefined ? 'chosen' : '')}
            onClick={() => setProject(undefined)}
          >
            <span>All sessions</span>
            <b>{rows.length}</b>
          </button>
          <h2>Projects</h2>
          {[...projects]
            .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
            .map(([p, n]) => (
              <button
                type="button"
                key={p ?? 'unresolved'}
                title={p ?? 'Unresolved'}
                aria-current={project === p ? 'page' : undefined}
                className={'navrow ' + (project === p ? 'chosen' : '')}
                onClick={() => setProject(p)}
              >
                <span className="folder" aria-hidden="true">
                  ▱
                </span>
                <span>
                  {projectName(p)}
                  {missingProjects.has(p) && ' (missing)'}
                </span>
                <b>{n}</b>
              </button>
            ))}
        </nav>
      </aside>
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
                : project && !missingProjects.has(project)
                  ? project
                  : ''
            }
            initialProvider={creating.parent?.provider ?? (provider === 'codex' ? 'codex' : 'claude')}
            parent={creating.parent}
            onClose={() => setCreating(undefined)}
            refresh={reload}
          />
        )}
        <div className="tools">
          <label className="search">
            <span aria-hidden="true">⌕</span>
            <input
              ref={search}
              aria-label="Search sessions"
              placeholder="Search sessions, projects, or IDs"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <kbd>/</kbd>
          </label>
          <div className="filterbar">
            <fieldset className="segments" aria-label="Provider">
              {['all', 'claude', 'codex'].map((p) => (
                <button
                  type="button"
                  key={p}
                  aria-pressed={provider === p}
                  onClick={() => setFilters({ ...filters, provider: p })}
                >
                  {p === 'all' ? 'All providers' : p === 'claude' ? 'Claude' : 'Codex'}
                </button>
              ))}
            </fieldset>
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
                  Include Codex subagents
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
        {data && !groups.size && <p className="empty">No sessions match this view.</p>}
        {[...groups].map(([p, items]) => (
          <section key={p ?? 'unresolved'} className="group">
            <div className="grouphead">
              <h2>
                {projectName(p)}
                {missingProjects.has(p) && ' (missing)'}
              </h2>
              <span>{items.length}</span>
              {p && <small title={p}>{p}</small>}
            </div>
            <ul>
              {items.map(({ session: s, depth, context, chainKey, parts, part, relation }) => {
                const key = keyOf(s),
                  label = stateLabel(s),
                  extra = extraAction(s)
                return (
                  <li key={key} className={context ? 'context' : undefined}>
                    <div className="row" style={{ '--depth': depth } as React.CSSProperties}>
                      {depth > 0 && (
                        <span className="branch" aria-hidden="true">
                          ↳
                        </span>
                      )}
                      {parts > 1 && (!part || part === 1) && (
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
                        <span className={'provider ' + s.provider}>{providerName(s)}</span>
                        {relation && relation !== 'Subagent' && (
                          <small className="relation">{relation}</small>
                        )}
                        {part && (
                          <small>
                            {part}/{parts}
                          </small>
                        )}
                        <strong>{s.alias ?? s.title}</strong>
                        {s.agent && (
                          <small className="source">{s.provider === 'claude' ? 'SDK' : 'Subagent'}</small>
                        )}
                        {context && (
                          <small className="source">{s.archived ? 'Archived parent' : 'Context'}</small>
                        )}
                      </button>
                      {label && <small className="status">{label}</small>}
                      <time
                        title={
                          (s.approximate ? 'Approximate · ' : '') +
                          (s.updatedAt ? new Date(s.updatedAt).toLocaleString() : 'Unknown')
                        }
                      >
                        {s.updatedAt ? date.format(s.updatedAt) : '—'}
                      </time>
                      <button
                        type="button"
                        className="open"
                        aria-label={'Open ' + (s.alias ?? s.title) + ' in terminal'}
                        disabled={!data?.canLaunch || !!busy || !!extra || s.launch?.state === 'claimed'}
                        onClick={() => void act(s, 'open')}
                      >
                        Open ↗
                      </button>
                    </div>
                    {detail === key && (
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
                      </dl>
                    )}
                    {detail === key && picker?.row === key && (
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
                    {((notice.row === key && notice.text) || s.launch?.error) && (
                      <p role="status" className="rowmsg">
                        {(notice.row === key && notice.text) || s.launch?.error}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          </section>
        ))}
        {data && <footer>Last refreshed {time.format(data.scannedAt)}</footer>}
      </main>
    </div>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
