import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { Session } from '../shared/model.ts'
import { loadAliases, storeAlias } from './aliases.ts'
import { resolveLineage } from './forest.ts'
import { scanClaude } from './providers/claude/scan.ts'
import { scanCodex } from './providers/codex/db.ts'

export type ScanPaths = { claude: string; codex: string; cache: string }
export type Inventory = { sessions: Session[]; errors: string[]; scannedAt: number }
export function directoryExists(path: unknown): path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return false
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}
function assignmentKey(session: Pick<Session, 'cwd' | 'provider' | 'id'>) {
  return session.cwd ? 'directory:' + session.cwd : session.provider + ':' + session.id
}

export async function scanInventory(paths: ScanPaths): Promise<Inventory> {
  const db = new DatabaseSync(paths.cache)
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS claude_cache(path TEXT PRIMARY KEY, signature TEXT, metadata TEXT);' +
        'CREATE TABLE IF NOT EXISTS project_roots(cwd TEXT PRIMARY KEY, root TEXT NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS directory_assignments(key TEXT PRIMARY KEY, directory TEXT NOT NULL)'
    )
    const errors: string[] = []
    const sessions: Session[] = []
    const roots = new Map<string, string>()
    const remember = db.prepare('INSERT OR REPLACE INTO project_roots(cwd,root) VALUES (?,?)')
    const known = db.prepare('SELECT root FROM project_roots WHERE cwd=?')
    const assignment = db.prepare('SELECT directory FROM directory_assignments WHERE key=?')
    function liveRoot(cwd: string) {
      const cached = roots.get(cwd)
      if (cached) return cached
      const previous = known.get(cwd)?.root
      let root = cwd
      try {
        const result = execFileSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
          timeout: 2000
        })
        const first = result.split('\0', 1)[0]
        if (first.startsWith('worktree ') && isAbsolute(first.slice(9))) root = first.slice(9)
      } catch (e) {
        const diagnostic = String((e as { stderr?: string }).stderr ?? '')
        if (!diagnostic.includes('not a git repository')) {
          errors.push('Could not verify the Git project for ' + cwd)
          root = typeof previous === 'string' ? previous : cwd
          roots.set(cwd, root)
          return root
        }
      }
      roots.set(cwd, root)
      if (previous !== root) remember.run(cwd, root)
      return root
    }
    const providers = await Promise.allSettled([
      scanClaude(paths.claude, db, errors),
      scanCodex(paths.codex, errors)
    ])
    for (const [i, provider] of providers.entries()) {
      if (provider.status === 'rejected') {
        errors.push((i === 0 ? 'Claude' : 'Codex') + ': ' + String(provider.reason))
        continue
      }
      for (const { originalRoot, ...row } of provider.value) {
        let project: string | null = null
        let replacementDirectory: string | undefined
        const exists = directoryExists(row.cwd)
        if (exists && row.cwd) project = liveRoot(row.cwd)
        else {
          const saved = row.cwd && known.get(row.cwd)?.root
          const marker = (row.cwd ?? '').indexOf('/.claude/worktrees/')
          const inferred = row.cwd && marker > 0 ? row.cwd.slice(0, marker) : null
          const chosen = assignment.get(assignmentKey(row))?.directory
          if (directoryExists(chosen)) replacementDirectory = chosen
          project =
            replacementDirectory ?? (typeof saved === 'string' ? saved : originalRoot || inferred || row.cwd)
          if (directoryExists(project)) project = liveRoot(project)
        }
        sessions.push({
          ...row,
          project,
          projectExists: directoryExists(project),
          directoryExists: exists,
          replacementDirectory
        })
      }
    }
    resolveLineage(sessions)
    sessions.sort(
      (a, b) => b.updatedAt - a.updatedAt || a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id)
    )
    return { sessions, errors, scannedAt: Date.now() }
  } finally {
    db.close()
  }
}

if (!isMainThread && parentPort && workerData?.scan) {
  parentPort.postMessage(await scanInventory(workerData.scan))
}

export function scanInWorker(paths: ScanPaths): Promise<Inventory> {
  return new Promise((ok, fail) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { scan: paths } })
    worker.once('message', ok)
    worker.once('error', fail)
    worker.once('exit', (code) => {
      if (code !== 0) fail(Error('Session scan exited with status ' + code))
    })
  })
}

export class Catalog {
  private last?: Inventory
  private pending?: Promise<Inventory>
  private paths: ScanPaths
  private aliasFile?: string
  constructor(paths: ScanPaths, aliasFile?: string) {
    this.paths = paths
    this.aliasFile = aliasFile
  }
  refresh() {
    this.pending ??= scanInWorker(this.paths)
      .then((snapshot) => {
        if (this.aliasFile) loadAliases(this.aliasFile, snapshot.sessions)
        this.last = snapshot
        return snapshot
      })
      .finally(() => {
        this.pending = undefined
      })
    return this.pending
  }
  find(provider: string, id: string) {
    return this.last?.sessions.find((s) => s.provider === provider && s.id === id)
  }
  setAlias(session: Session, alias: string) {
    if (!this.aliasFile) throw Error('Alias storage is unavailable.')
    storeAlias(this.aliasFile, session, alias)
    session.alias = alias || undefined
  }
  rememberDirectory(session: Session, directory: string) {
    const db = new DatabaseSync(this.paths.cache)
    try {
      db.prepare('INSERT OR REPLACE INTO directory_assignments(key,directory) VALUES (?,?)').run(
        assignmentKey(session),
        directory
      )
    } finally {
      db.close()
    }
  }
}
