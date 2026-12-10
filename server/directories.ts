import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export function loadDirectories(...files: (string | undefined)[]) {
  const choices = new Map<string, string>()
  for (const file of files) {
    if (!file || !existsSync(file)) continue
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout=2000')
      if (
        db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='directory_assignments'").get()
      ) {
        for (const row of db.prepare('SELECT key, directory FROM directory_assignments').iterate())
          choices.set(String(row.key), String(row.directory))
      }
    } finally {
      db.close()
    }
  }
  return choices
}

function openChoices(file: string) {
  const db = new DatabaseSync(file)
  try {
    db.exec(`PRAGMA busy_timeout=2000;
      CREATE TABLE IF NOT EXISTS directory_assignments(key TEXT PRIMARY KEY, directory TEXT NOT NULL)`)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

export function storeDirectory(file: string, key: string, directory: string) {
  const db = openChoices(file)
  try {
    db.prepare('INSERT OR REPLACE INTO directory_assignments(key,directory) VALUES (?,?)').run(key, directory)
  } finally {
    db.close()
  }
}

export function migrateDirectories(cache: string, state: string) {
  const legacy = loadDirectories(cache)
  if (!legacy.size) return
  const db = openChoices(state)
  try {
    db.exec('BEGIN IMMEDIATE')
    const insert = db.prepare('INSERT OR IGNORE INTO directory_assignments(key,directory) VALUES (?,?)')
    for (const [key, directory] of legacy) insert.run(key, directory)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}
