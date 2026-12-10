import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { Session } from '../shared/model.ts'

export function loadAliases(path: string, sessions: Session[]) {
  if (!existsSync(path)) return
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    // Existing dashboards may have a launch database but no saved aliases yet.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_aliases'").get()) return
    const aliases = new Map(
      db
        .prepare('SELECT provider, session_id, alias FROM session_aliases')
        .all()
        .map((row) => [row.provider + '/' + row.session_id, String(row.alias)])
    )
    for (const session of sessions) session.alias = aliases.get(session.provider + '/' + session.id)
  } finally {
    db.close()
  }
}

export function storeAlias(path: string, session: Session, alias: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS session_aliases (
        provider TEXT NOT NULL, session_id TEXT NOT NULL, alias TEXT NOT NULL, PRIMARY KEY(provider, session_id)
      )`)
    if (alias) {
      db.prepare('INSERT OR REPLACE INTO session_aliases (provider, session_id, alias) VALUES (?, ?, ?)').run(
        session.provider,
        session.id,
        alias
      )
    } else {
      db.prepare('DELETE FROM session_aliases WHERE provider=? AND session_id=?').run(
        session.provider,
        session.id
      )
    }
  } finally {
    db.close()
  }
}
