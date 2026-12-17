import { createHash } from 'node:crypto'
import { on } from 'node:events'
import { statSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import type { ConversationHit, Session } from '../shared/model.ts'
import { fileSource, type Message, readOpencode, readTranscript } from './conversations.ts'
import { transcriptVersion } from './delete.ts'
import type { ScanPaths } from './inventory.ts'

const paths: ScanPaths = workerData
const db = new DatabaseSync(':memory:')
db.exec(`PRAGMA temp_store=MEMORY;
CREATE VIRTUAL TABLE messages USING fts5(session UNINDEXED,role UNINDEXED,prefix UNINDEXED,body,
  tokenize='trigram',detail=none)`)
const insert = db.prepare('INSERT INTO messages(rowid,session,role,prefix,body) VALUES (?,?,?,?,?)')
const remove = db.prepare('DELETE FROM messages WHERE rowid BETWEEN ? AND ?')
const get = db.prepare('SELECT session,role,prefix,body FROM messages WHERE rowid=?')
const prefix = db.prepare('SELECT prefix FROM messages WHERE rowid=?')
// Contiguous ranges keep replacement proportional to the size of the changed session.
const indexed = new Map<string, { version: string; start: number; end: number }>()
let next = 1
const keyOf = (s: Session) => s.provider + '/' + s.id

function drop(key: string) {
  const range = indexed.get(key)
  if (!range) return
  remove.run(range.start, range.end)
  indexed.delete(key)
}

function replace(key: string, version: string, messages: Message[]) {
  const start = next
  const hash = createHash('sha256')
  db.exec('BEGIN')
  try {
    drop(key)
    for (const { role, text } of messages) {
      // The same message after different histories is a distinct hit, even on a fork.
      hash.update(JSON.stringify([role, text]))
      insert.run(next++, key, role, hash.copy().digest('hex').slice(0, 32), text)
    }
    db.exec('COMMIT')
    indexed.set(key, { start, end: next - 1, version })
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function databaseVersion(path: string) {
  const wal = statSync(path + '-wal', { bigint: true, throwIfNoEntry: false })
  return transcriptVersion(statSync(path, { bigint: true })) + (wal ? ':' + transcriptVersion(wal) : '')
}

async function sync(sessions: Session[]) {
  const keep = new Set(sessions.map(keyOf))
  for (const key of indexed.keys()) if (!keep.has(key)) drop(key)
  let skipped = 0
  let opencode: DatabaseSync | undefined
  let revision: string | undefined
  try {
    for (const s of sessions) {
      const key = keyOf(s)
      let version: string
      let rows: Message[]
      try {
        if (s.provider === 'opencode') {
          if (!paths.opencode) throw Error('Missing database')
          revision ??= databaseVersion(paths.opencode)
          version = revision
          if (indexed.get(key)?.version === version) continue
          opencode ??= new DatabaseSync(paths.opencode, { readOnly: true })
          rows = readOpencode(opencode, s.id)
        } else {
          const source = fileSource(s, paths[s.provider])
          version = source.version
          if (indexed.get(key)?.version === version) continue
          rows = await readTranscript(s, source.path)
        }
      } catch {
        drop(key)
        skipped++
        continue
      }
      replace(key, version, rows)
    }
  } finally {
    opencode?.close()
  }
  return skipped
}

function search(sessions: Session[], term: string) {
  const parents = new Map<string, string>()
  for (const s of sessions) {
    if (s.parent?.kind === 'fork' && s.parent.confidence === 'recorded' && !s.parentTie)
      parents.set(keyOf(s), s.provider + '/' + s.parent.parent)
  }
  // LIKE can use the compact trigram index. Its two wildcard characters must be literal here.
  const wildcard = /[%_]/.test(term)
  const condition = wildcard ? 'instr(lower(body),lower(?))' : 'body LIKE ?'
  const matches = db.prepare(`SELECT max(rowid) AS id FROM messages WHERE ${condition} GROUP BY session`)
  const hits: ConversationHit[] = []
  const fold = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase())
  const needle = fold(term)
  for (const { id } of matches.iterate(wildcard ? term : '%' + term + '%')) {
    const row = get.get(id)!
    const key = String(row.session)
    const text = String(row.body)
    const at = fold(text).indexOf(needle)
    if (at < 0) continue
    const end = at + term.length
    const hit: ConversationHit = {
      key,
      role: row.role === 'user' ? 'user' : 'assistant',
      before: (at > 70 ? '…' : '') + text.slice(Math.max(0, at - 70), at),
      match: text.slice(at, end),
      after: text.slice(end, end + 100) + (text.length > end + 100 ? '…' : '')
    }
    const parent = parents.get(key)
    const range = parent && indexed.get(parent)
    if (range) {
      const other = range.start + Number(id) - indexed.get(key)!.start
      if (other <= range.end && row.prefix === prefix.get(other)?.prefix) hit.inheritedFrom = parent
    }
    hits.push(hit)
  }
  return hits
}

if (parentPort) {
  for await (const [{ sessions, term }] of on(parentPort, 'message')) {
    const skipped = await sync(sessions)
    parentPort.postMessage({ skipped, hits: search(sessions, term) })
  }
}
