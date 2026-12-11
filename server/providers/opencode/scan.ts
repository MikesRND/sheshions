import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DiscoveredSession } from '../../../shared/model.ts'
import { opencodeId } from '../../../shared/model.ts'
import { runningSessions } from './live.ts'

// opencode titles a session "New session - <ISO time>" until its first exchange names it.
// A fork appends " (fork #N)" to its parent's title at the time of the fork.
const placeholder = /^(?:New|Child) session - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const forkTitle = /^(.*) \(fork #(\d+)\)$/
const clean = (v: unknown, limit: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, limit) : ''

type Row = {
  id: string
  title: string
  cwd: string | null
  project?: string
  parent?: string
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

export function sessionRecorded(database: string, id: string) {
  if (!existsSync(database)) return false
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
    return !!db.prepare('SELECT 1 FROM session WHERE id=?').get(id)
  } finally {
    db.close()
  }
}

// opencode session delete also removes every parent_id descendant of the session. Deletion must know
// that scope, so a database or schema this cannot read is an error rather than an empty list.
export function sessionDescendants(database: string, id: string): string[] {
  if (!existsSync(database)) throw Error('The opencode database is missing: ' + database)
  const db = new DatabaseSync(database, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
    if (!db.prepare("SELECT 1 FROM pragma_table_info('session') WHERE name='parent_id'").get())
      throw Error('The opencode session table has no parent_id column.')
    return db
      .prepare(
        `WITH RECURSIVE tree(id) AS (SELECT id FROM session WHERE parent_id=?
          UNION SELECT s.id FROM session s JOIN tree t ON s.parent_id=t.id)
        SELECT id FROM tree WHERE id<>?`
      )
      .all(id, id)
      .map((row) => String(row.id))
      .filter((child) => opencodeId.test(child))
  } finally {
    db.close()
  }
}

export async function scanOpencode(database: string, errors: string[]): Promise<DiscoveredSession[]> {
  if (!existsSync(database)) return []
  const db = new DatabaseSync(database, { readOnly: true })
  const rows: Row[] = []
  const result: DiscoveredSession[] = []
  try {
    db.exec('PRAGMA busy_timeout=2000')
    const columns = (table: string) =>
      new Set(
        db
          .prepare('SELECT name FROM pragma_table_info(?)')
          .all(table)
          .map((c) => String(c.name))
      )
    const session = columns('session')
    for (const name of ['id', 'directory', 'title', 'time_updated'])
      if (!session.has(name)) throw Error('Missing opencode session.' + name)
    const project = columns('project')
    const joined = session.has('project_id') && project.has('id') && project.has('worktree')
    const optional = ['time_created', 'parent_id', 'project_id', 'time_archived'].map(
      (name) => (session.has(name) ? 's.' + name : 'NULL') + ' AS ' + name
    )
    const sql =
      'SELECT s.id AS id, s.directory AS directory, s.title AS title, s.time_updated AS time_updated, ' +
      optional.join(', ') +
      (joined
        ? ', p.worktree AS worktree FROM session s LEFT JOIN project p ON p.id=s.project_id'
        : ' FROM session s')
    for (const row of db.prepare(sql).iterate()) {
      if (typeof row.id !== 'string' || !opencodeId.test(row.id)) continue
      const worktree = row.worktree
      rows.push({
        id: row.id,
        title: typeof row.title === 'string' ? row.title : '',
        cwd: typeof row.directory === 'string' && isAbsolute(row.directory) ? row.directory : null,
        project: typeof row.project_id === 'string' ? row.project_id : undefined,
        parent: typeof row.parent_id === 'string' ? row.parent_id : undefined,
        created: Number(row.time_created) || undefined,
        updated: Number(row.time_updated) || 0,
        archived: row.time_archived !== null && row.time_archived !== undefined,
        // Directories outside a repository share a "global" project rooted at /.
        root: typeof worktree === 'string' && isAbsolute(worktree) && worktree !== '/' ? worktree : undefined
      })
    }
    const messages = columns('message')
    const parts = columns('part')
    const history =
      ['id', 'session_id', 'time_created', 'data'].every((c) => messages.has(c)) &&
      ['message_id', 'data'].every((c) => parts.has(c))
    const prompts = history
      ? db.prepare(`SELECT p.data AS data FROM message m JOIN part p ON p.message_id=m.id
          WHERE m.session_id=? AND CASE WHEN json_valid(m.data) THEN json_extract(m.data, '$.role') END='user'
          ORDER BY m.time_created, m.id, p.id LIMIT 50`)
      : undefined
    const opening = history
      ? db.prepare('SELECT min(time_created) AS t FROM message WHERE session_id=?')
      : undefined
    function firstPrompt(id: string) {
      for (const part of prompts?.iterate(id) ?? []) {
        try {
          const value = JSON.parse(String(part.data))
          const text = value?.type === 'text' && !value.synthetic && !value.ignored && clean(value.text, 180)
          if (text) return text
        } catch {
          /* skip a malformed part */
        }
      }
    }
    // Copied messages keep their original times, so a fork starts at the same moment as its parent.
    const firstMessage = (id: string) => opening?.get(id)?.t ?? null
    const byTitle = new Map<string, Row[]>()
    for (const row of rows) {
      const key = row.project + '\0' + row.title
      byTitle.set(key, [...(byTitle.get(key) ?? []), row])
    }
    for (const row of rows) {
      const fork = forkTitle.exec(row.title)
      const base = fork?.[1] ?? row.title
      let title = row.title
      if (placeholder.test(base)) {
        try {
          title = (firstPrompt(row.id) ?? 'Untitled session') + (fork ? ' (fork #' + fork[2] + ')' : '')
        } catch (e) {
          errors.push('Could not read the first opencode prompt for ' + row.id + ': ' + e)
        }
      }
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
        evidence: []
      }
      if (row.parent && opencodeId.test(row.parent))
        session.evidence!.push({
          parent: row.parent,
          child: row.id,
          kind: 'subagent',
          source: 'parent_id',
          confidence: 'recorded'
        })
      if (fork) {
        const n = Number(fork[2])
        const expected = n > 1 ? base + ' (fork #' + (n - 1) + ')' : base
        let candidates = (byTitle.get(row.project + '\0' + expected) ?? []).filter(
          (c) => c.id !== row.id && (c.created ?? 0) <= (row.created ?? Infinity)
        )
        if (candidates.length > 1) {
          try {
            const start = firstMessage(row.id)
            candidates = start === null ? [] : candidates.filter((c) => firstMessage(c.id) === start)
          } catch (e) {
            candidates = []
            errors.push('Could not compare opencode fork candidates for ' + row.id + ': ' + e)
          }
        }
        if (candidates.length === 1)
          session.evidence!.push({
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
