import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DiscoveredSession, Lineage } from '../../../shared/model.ts'
import { opencodeId } from '../../../shared/model.ts'
import { runningSessions } from './live.ts'

// opencode titles a session "New session - <ISO time>" until its first exchange names it. opencode 2
// leaves the title empty instead. A fork appends " (fork #N)" to its parent's title at the time of the fork.
const placeholder = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const forkTitle = /^(.*) \(fork #(\d+)\)$/
const clean = (v: unknown, limit: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, limit) : ''

type Table = 'session' | 'session_v2'
type Row = {
  id: string
  table: Table
  title: string
  cwd: string | null
  project?: string
  parent?: string
  // opencode 2 records the session a fork was made from.
  forkOf?: string
  created?: number
  updated: number
  archived: boolean
  root?: string
}

// The release channel's database, or OPENCODE_DB as an absolute path or a name in the data directory.
export function opencodeDatabase(data: string, override?: string) {
  if (!override) return join(data, 'opencode.db')
  return isAbsolute(override) ? override : join(data, override)
}

function open(database: string) {
  const db = new DatabaseSync(database, { readOnly: true })
  db.exec('PRAGMA busy_timeout=2000')
  return db
}

function columns(db: DatabaseSync, table: string) {
  return new Set(
    db
      .prepare('SELECT name FROM pragma_table_info(?)')
      .all(table)
      .map((c) => String(c.name))
  )
}

// opencode 2 keeps sessions in session_v2. It copies each opencode 1 session there under the same ID,
// newest ID first, records its progress in kv, and leaves the opencode 1 row behind. Once the copy has
// passed a row, that row is stale: its session_v2 copy is the session, or opencode 2 deleted it since.
const progressKey = 'migration.v1-v2'
type Progress = { pending: (id: string) => boolean; doubt?: string }

function copyProgress(db: DatabaseSync): Progress {
  const all = () => true
  const doubt = (detail: string) =>
    'opencode 2’s record of copying opencode 1 sessions (kv ' +
    progressKey +
    ') ' +
    detail +
    ', so it is unclear whether an opencode 1 session missing from session_v2 still exists.'
  let row: Record<string, unknown> | undefined
  try {
    row = db.prepare('SELECT value FROM kv WHERE key=?').get(progressKey)
  } catch (e) {
    return { pending: all, doubt: doubt('could not be read: ' + e) }
  }
  if (!row) return { pending: all } // opencode 2 has not started the copy.
  let state: { phase?: unknown; cursor?: unknown } | null | undefined
  try {
    state = JSON.parse(String(row.value))
  } catch {
    /* reported below */
  }
  // The states opencode 2 accepts. It starts the copy over from any other value.
  if (state?.phase === 'completed') return { pending: () => false }
  if (state?.phase === 'sessions' && state.cursor === undefined) return { pending: all }
  if (state?.phase === 'sessions' && typeof state.cursor === 'string') {
    const cursor = state.cursor
    return { pending: (id) => id < cursor }
  }
  return { pending: all, doubt: doubt('is not valid: ' + clean(String(row.value), 120)) }
}

function sessionTables(db: DatabaseSync) {
  const v1 = columns(db, 'session')
  const v2 = columns(db, 'session_v2')
  const progress: Progress = v1.size && v2.size ? copyProgress(db) : { pending: () => true }
  return { v1: v1.size ? v1 : undefined, v2: v2.size ? v2 : undefined, ...progress }
}

// A session the dashboard lists: its session_v2 row, or an opencode 1 row not yet copied. Only a missing
// database means none is recorded. One this cannot reach throws.
export function sessionRecorded(database: string, id: string) {
  if (!statSync(database, { throwIfNoEntry: false })) return false
  const db = open(database)
  try {
    return !!sessionTable(db, id)
  } finally {
    db.close()
  }
}

export function sessionTable(db: DatabaseSync, id: string): Table | undefined {
  const { v1, v2, pending, doubt } = sessionTables(db)
  if (v2 && db.prepare('SELECT 1 FROM session_v2 WHERE id=?').get(id)) return 'session_v2'
  if (!v1 || !db.prepare('SELECT 1 FROM session WHERE id=?').get(id)) return undefined
  if (doubt) throw Error(doubt)
  return pending(id) ? 'session' : undefined
}

// opencode session delete also removes every parent_id descendant of the session. Deletion must know
// that scope, so a database or schema this cannot read is an error rather than an empty list.
export function sessionDescendants(database: string, id: string): string[] {
  if (!existsSync(database)) throw Error('The opencode database is missing: ' + database)
  const db = open(database)
  try {
    const { v1, v2, pending, doubt } = sessionTables(db)
    if (!v1 && !v2) throw Error('The opencode database has no session table.')
    const children = new Map<string, string[]>()
    const copied = new Set<string>()
    // opencode 2 deletes only session_v2 rows. Deletion cannot confirm a session whose opencode 1 row would
    // remain: one in doubt, or one still due to be copied, which the copy would then bring back, perhaps as
    // a subagent of a parent already deleted.
    const blocked = new Set<string>()
    for (const [table, names] of [
      ['session_v2', v2],
      ['session', v1]
    ] as const) {
      if (!names) continue
      if (!names.has('parent_id')) throw Error('The opencode ' + table + ' table has no parent_id column.')
      for (const row of db.prepare(`SELECT id, parent_id FROM ${table}`).iterate()) {
        const child = String(row.id)
        if (table === 'session_v2') copied.add(child)
        else {
          if (doubt || (v2 && pending(child))) blocked.add(child)
          if (copied.has(child) || !pending(child)) continue
        }
        if (typeof row.parent_id !== 'string') continue
        const siblings = children.get(row.parent_id)
        if (siblings) siblings.push(child)
        else children.set(row.parent_id, [child])
      }
    }
    const found = new Set<string>()
    const queue = [id]
    while (queue.length) {
      for (const child of children.get(queue.pop()!) ?? []) {
        if (child === id || found.has(child)) continue
        found.add(child)
        queue.push(child)
      }
    }
    if (blocked.has(id) || [...found].some((child) => blocked.has(child)))
      throw Error(
        doubt ??
          'opencode 2 has not finished copying this session and its subagents from opencode 1. Deleting it now ' +
            'would leave them in the opencode 1 table, and opencode 2 would copy them back. Open opencode 2, ' +
            'let it finish copying, then delete the session.'
      )
    return [...found].filter((child) => opencodeId.test(child))
  } finally {
    db.close()
  }
}

export async function scanOpencode(database: string, errors: string[]): Promise<DiscoveredSession[]> {
  if (!existsSync(database)) return []
  const db = open(database)
  const rows: Row[] = []
  const result: DiscoveredSession[] = []
  try {
    const { v1, v2, pending, doubt } = sessionTables(db)
    if (!v1 && !v2) throw Error('Missing opencode session table')
    const project = columns(db, 'project')
    const copied = new Set<string>()
    // Sessions opencode 1 created: its rows, and their copies in session_v2.
    const legacy = new Set<string>()
    let uncertain = false
    for (const [table, names] of [
      ['session_v2', v2],
      ['session', v1]
    ] as const) {
      if (!names) continue
      for (const name of ['id', 'directory', 'title', 'time_updated'])
        if (!names.has(name)) throw Error('Missing opencode ' + table + '.' + name)
      const joined = names.has('project_id') && project.has('id') && project.has('worktree')
      const optional = ['time_created', 'parent_id', 'fork_session_id', 'project_id', 'time_archived'].map(
        (name) => (names.has(name) ? 's.' + name : 'NULL') + ' AS ' + name
      )
      const sql =
        'SELECT s.id AS id, s.directory AS directory, s.title AS title, s.time_updated AS time_updated, ' +
        optional.join(', ') +
        (joined
          ? `, p.worktree AS worktree FROM ${table} s LEFT JOIN project p ON p.id=s.project_id`
          : ` FROM ${table} s`)
      for (const row of db.prepare(sql).iterate()) {
        if (typeof row.id !== 'string' || !opencodeId.test(row.id)) continue
        if (table === 'session_v2') copied.add(row.id)
        else {
          legacy.add(row.id)
          if (copied.has(row.id) || !pending(row.id)) continue
          uncertain ||= !!doubt
        }
        const worktree = row.worktree
        rows.push({
          id: row.id,
          table,
          title: typeof row.title === 'string' ? row.title : '',
          cwd: typeof row.directory === 'string' && isAbsolute(row.directory) ? row.directory : null,
          project: typeof row.project_id === 'string' ? row.project_id : undefined,
          parent: typeof row.parent_id === 'string' ? row.parent_id : undefined,
          forkOf: typeof row.fork_session_id === 'string' ? row.fork_session_id : undefined,
          created: Number(row.time_created) || undefined,
          updated: Number(row.time_updated) || 0,
          archived: row.time_archived !== null && row.time_archived !== undefined,
          // Directories outside a repository share a "global" project rooted at /.
          root:
            typeof worktree === 'string' && isAbsolute(worktree) && worktree !== '/' ? worktree : undefined
        })
      }
    }
    if (uncertain && doubt) errors.push(doubt)
    // opencode 1 keeps prompts in message and part. opencode 2 keeps each prompt's text in session_message.
    const messages = columns(db, 'message')
    const parts = columns(db, 'part')
    const v1History =
      ['id', 'session_id', 'time_created', 'data'].every((c) => messages.has(c)) &&
      ['message_id', 'data'].every((c) => parts.has(c))
    const v2Messages = columns(db, 'session_message')
    const v2History = ['session_id', 'type', 'seq', 'time_created', 'data'].every((c) => v2Messages.has(c))
    const prompts = {
      session: v1History
        ? db.prepare(`SELECT p.data AS data FROM message m JOIN part p ON p.message_id=m.id
            WHERE m.session_id=? AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END='user'
            ORDER BY m.time_created, m.id, p.id LIMIT 50`)
        : undefined,
      session_v2: v2History
        ? db.prepare(
            "SELECT data FROM session_message WHERE session_id=? AND type='user' ORDER BY seq LIMIT 50"
          )
        : undefined
    }
    const opening = {
      session: v1History
        ? db.prepare('SELECT min(time_created) AS t FROM message WHERE session_id=?')
        : undefined,
      session_v2: v2History
        ? db.prepare('SELECT min(time_created) AS t FROM session_message WHERE session_id=?')
        : undefined
    }
    function firstPrompt(row: Row) {
      for (const message of prompts[row.table]?.iterate(row.id) ?? []) {
        try {
          const value = JSON.parse(String(message.data))
          const text =
            row.table === 'session'
              ? value?.type === 'text' && !value.synthetic && !value.ignored && value.text
              : !value?.synthetic && value?.text
          const prompt = clean(text, 180)
          if (prompt) return prompt
        } catch {
          /* skip a malformed message */
        }
      }
    }
    // Copied messages keep their original times, so a fork starts at the same moment as its parent.
    const firstMessage = (row: Row) => opening[row.table]?.get(row.id)?.t ?? null
    // opencode 2 records each fork's parent. Only a session from opencode 1 needs its title to find one.
    const byTitle = new Map<string, Row[]>()
    for (const row of rows) {
      if (!legacy.has(row.id)) continue
      const key = row.project + '\0' + row.title
      const same = byTitle.get(key)
      if (same) same.push(row)
      else byTitle.set(key, [row])
    }
    for (const row of rows) {
      const fork = forkTitle.exec(row.title)
      const base = fork?.[1] ?? row.title
      let title = row.title
      if (!base || placeholder.test(base)) {
        try {
          title = (firstPrompt(row) ?? 'Untitled session') + (fork ? ' (fork #' + fork[2] + ')' : '')
        } catch (e) {
          errors.push('Could not read the first opencode prompt for ' + row.id + ': ' + e)
        }
      }
      const evidence: Lineage[] = []
      const session: DiscoveredSession = {
        provider: 'opencode',
        id: row.id,
        title: clean(title, 512) || 'Untitled session',
        cwd: row.cwd,
        originalRoot: row.root,
        firstActivity: row.created,
        updatedAt: row.updated,
        approximate: false,
        archived: row.archived,
        agent: !!row.parent,
        evidence
      }
      if (row.parent && opencodeId.test(row.parent))
        evidence.push({
          parent: row.parent,
          child: row.id,
          kind: 'subagent',
          source: 'parent_id',
          confidence: 'recorded'
        })
      if (row.forkOf && opencodeId.test(row.forkOf))
        evidence.push({
          parent: row.forkOf,
          child: row.id,
          kind: 'fork',
          source: 'fork_session_id',
          confidence: 'recorded'
        })
      else if (fork && legacy.has(row.id)) {
        const n = Number(fork[2])
        const expected = n > 1 ? base + ' (fork #' + (n - 1) + ')' : base
        let candidates = (byTitle.get(row.project + '\0' + expected) ?? []).filter(
          (c) => c.id !== row.id && (c.created ?? 0) <= (row.created ?? Infinity)
        )
        if (candidates.length > 1) {
          try {
            const start = firstMessage(row)
            candidates = start === null ? [] : candidates.filter((c) => firstMessage(c) === start)
          } catch (e) {
            candidates = []
            errors.push('Could not compare opencode fork candidates for ' + row.id + ': ' + e)
          }
        }
        if (candidates.length === 1)
          evidence.push({
            parent: candidates[0].id,
            child: row.id,
            kind: 'fork',
            source: 'fork-title',
            confidence: 'candidate'
          })
      }
      result.push(session)
    }
  } finally {
    db.close()
  }
  try {
    const running = runningSessions()
    for (const session of result)
      if (running.has(session.id)) session.presence = { state: 'running', evidence: [] }
  } catch (e) {
    errors.push('Could not check running opencode processes: ' + e)
  }
  return result
}
