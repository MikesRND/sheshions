import { readdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DiscoveredSession } from '../../../shared/model.ts'
import { uuid } from '../../../shared/model.ts'
import { markRunningThreads } from './live.ts'
import { rolloutParents } from './rollout.ts'

// Codex keeps its threads in the newest state database.
function newestState(files: string[]) {
  const names = files.filter((n) => /^state_\d+\.sqlite$/.test(n))
  names.sort((a, b) => Number(b.slice(6, -7)) - Number(a.slice(6, -7)))
  return names[0] as string | undefined
}

// Whether the newest state database still has the thread. A database this cannot read throws.
export function threadRecorded(home: string, id: string) {
  let files: string[]
  try {
    files = readdirSync(home)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
  const name = newestState(files)
  if (!name) return false
  const db = new DatabaseSync(join(home, name), { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
    return !!db.prepare('SELECT 1 FROM threads WHERE id=?').get(id)
  } finally {
    db.close()
  }
}

export async function scanCodex(home: string, errors: string[]): Promise<DiscoveredSession[]> {
  let files: string[]
  try {
    files = await readdir(home)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  const name = newestState(files)
  if (!name) return []
  const result: DiscoveredSession[] = []
  const paths = new Map<string, string>()
  const db = new DatabaseSync(join(home, name), { readOnly: true })
  try {
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(threads)')
        .all()
        .map((c) => c.name)
    )
    for (const name of ['id', 'rollout_path', 'cwd'])
      if (!columns.has(name)) throw Error('Missing Codex threads.' + name)
    const fields = [
      'id',
      'rollout_path',
      'cwd',
      'name',
      'title',
      'first_user_message',
      'updated_at_ms',
      'updated_at',
      'created_at',
      'created_at_ms',
      'attached_thread_parent_id',
      'thread_source',
      'source',
      'archived'
    ].filter((k) => columns.has(k))
    for (const row of db.prepare('SELECT ' + fields.join(',') + ' FROM threads').iterate()) {
      if (
        typeof row.id !== 'string' ||
        !uuid.test(row.id) ||
        typeof row.rollout_path !== 'string' ||
        !isAbsolute(row.rollout_path)
      )
        continue
      const path = relative(home, row.rollout_path)
      if (!path || path === '..' || path.startsWith('..' + sep)) continue
      let subagent: { other?: string } | undefined
      if (typeof row.source === 'string' && row.source.startsWith('{')) {
        try {
          subagent = JSON.parse(row.source)?.subagent
        } catch {
          /* older string sources */
        }
      }
      if (row.thread_source === 'guardian_review' || subagent?.other === 'guardian') continue
      paths.set(row.id, row.rollout_path)
      const label = [row.name, row.title, row.first_user_message].find(
        (v) => typeof v === 'string' && v.trim()
      )
      result.push({
        provider: 'codex',
        id: row.id,
        firstActivity: Number(row.created_at_ms ?? Number(row.created_at ?? 0) * 1000) || undefined,
        attachedTo:
          typeof row.attached_thread_parent_id === 'string' ? row.attached_thread_parent_id : undefined,
        cwd: typeof row.cwd === 'string' && isAbsolute(row.cwd) ? row.cwd : null,
        title:
          typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, 512) : 'Untitled session',
        updatedAt: Number(row.updated_at_ms ?? Number(row.updated_at ?? row.created_at ?? 0) * 1000),
        approximate: !row.updated_at_ms,
        agent: row.thread_source === 'subagent' || (!columns.has('thread_source') && !!subagent),
        archived: !!row.archived
      })
    }
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get()) {
      const agents = new Map(result.filter((row) => row.agent).map((row) => [row.id, row]))
      for (const edge of db
        .prepare('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges')
        .iterate()) {
        const child = agents.get(String(edge.child_thread_id))
        if (child && typeof edge.parent_thread_id === 'string' && uuid.test(edge.parent_thread_id)) {
          child.evidence ??= []
          child.evidence.push({
            parent: edge.parent_thread_id,
            child: child.id,
            kind: 'subagent',
            source: 'thread_spawn_edges',
            confidence: 'recorded'
          })
        }
      }
    }
  } finally {
    db.close()
  }
  for (const row of result) {
    try {
      row.evidence = [
        ...(row.evidence ?? []),
        ...(await rolloutParents(paths.get(row.id)!, row.id, row.agent))
      ]
    } catch (e) {
      errors.push('Could not read rollout header for ' + row.id + ': ' + e)
    }
  }
  await markRunningThreads(home, result, errors)
  return result
}
