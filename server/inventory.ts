import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import type { Session } from '../shared/model.ts'
import { loadAliases, storeAlias } from './aliases.ts'
import { deleteLocalSession } from './delete.ts'
import { loadDirectories, storeDirectory } from './directories.ts'
import { loadForkParents, resolveLineage } from './forest.ts'
import { scanClaude } from './providers/claude/scan.ts'
import { scanCodex } from './providers/codex/db.ts'
import { scanOpencode, sessionDescendants, sessionRecorded } from './providers/opencode/scan.ts'

// opencode is the path of its SQLite database.
export type ScanPaths = {
  claude: string
  codex: string
  opencode?: string
  cache: string
  state?: string
  legacyCache?: string
}
export type Inventory = { sessions: Session[]; errors: string[]; scannedAt: number }
// A directory's project is the main worktree of its Git repository, or the directory itself outside one.
// The scan and New use this one rule, so a new session's first tab matches its later dashboard group.
export function projectRoot(cwd: string) {
  try {
    const result = execFileSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
      timeout: 2000
    })
    const first = result.split('\0', 1)[0]
    const root = first.startsWith('worktree ') && isAbsolute(first.slice(9)) ? first.slice(9) : cwd
    return { root, verified: true }
  } catch (e) {
    const diagnostic = String((e as { stderr?: string }).stderr ?? '')
    return { root: cwd, verified: diagnostic.includes('not a git repository') }
  }
}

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
  const choices = loadDirectories(paths.legacyCache, paths.state)
  const db = new DatabaseSync(paths.cache)
  try {
    db.exec(
      'CREATE TABLE IF NOT EXISTS claude_cache(path TEXT PRIMARY KEY, signature TEXT, metadata TEXT);' +
        'CREATE TABLE IF NOT EXISTS project_roots(cwd TEXT PRIMARY KEY, root TEXT NOT NULL)'
    )
    const errors: string[] = []
    const sessions: Session[] = []
    const roots = new Map<string, string>()
    const remember = db.prepare('INSERT OR REPLACE INTO project_roots(cwd,root) VALUES (?,?)')
    const known = db.prepare('SELECT root FROM project_roots WHERE cwd=?')
    function liveRoot(cwd: string) {
      const cached = roots.get(cwd)
      if (cached) return cached
      const previous = known.get(cwd)?.root
      const { root, verified } = projectRoot(cwd)
      if (!verified) {
        errors.push('Could not verify the Git project for ' + cwd)
        const fallback = typeof previous === 'string' ? previous : cwd
        roots.set(cwd, fallback)
        return fallback
      }
      roots.set(cwd, root)
      if (previous !== root) remember.run(cwd, root)
      return root
    }
    const names = ['Claude', 'Codex', 'opencode']
    const providers = await Promise.allSettled([
      scanClaude(paths.claude, db, errors),
      scanCodex(paths.codex, errors),
      paths.opencode ? scanOpencode(paths.opencode, errors) : []
    ])
    for (const [i, provider] of providers.entries()) {
      if (provider.status === 'rejected') {
        errors.push(names[i] + ': ' + String(provider.reason))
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
          const chosen = choices.get(assignmentKey(row))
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
    loadForkParents(paths.state, sessions)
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
  private scan: (paths: ScanPaths) => Promise<Inventory>
  constructor(paths: ScanPaths, scan = scanInWorker) {
    this.paths = paths
    this.scan = scan
  }
  refresh() {
    this.pending ??= this.scan(this.paths)
      .then((snapshot) => {
        if (this.paths.state) loadAliases(this.paths.state, snapshot.sessions)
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
  // The project the next scan will list a new session in this directory under.
  projectFor(directory: string) {
    return projectRoot(directory).root
  }
  // Other sessions the provider removes along with this one.
  deletedWith(session: Session): string[] {
    if (session.provider !== 'opencode') return []
    if (!this.paths.opencode) throw Error('The opencode database is unavailable.')
    return sessionDescendants(this.paths.opencode, session.id)
  }
  // Settles every affected row before the caller releases its locks, then reports the provider's own error.
  async deleteSession(session: Session, cli?: string, alongWith: string[] = []) {
    let failure: { error: unknown } | undefined
    try {
      await deleteLocalSession(session, this.paths, cli)
    } catch (error) {
      failure = { error }
    }
    // The provider can remove some of these sessions and still fail, so check each one either way. Drop each
    // one that is gone or unconfirmed, so no action reaches it until a later scan lists it again. One
    // confirmed to remain, such as a descendant opencode left behind, stays listed.
    const gone = new Set<string>()
    for (const id of [session.id, ...alongWith])
      if ((id === session.id && !failure) || !this.remains(session, id)) gone.add(id)
    // An older scan may already be in flight. Evict its stale rows before allowing another action.
    await this.pending?.catch(() => {})
    if (this.last)
      this.last.sessions = this.last.sessions.filter(
        (s) => s.provider !== session.provider || !gone.has(s.id)
      )
    if (failure) throw failure.error
  }
  // Whether a session a deletion covered certainly remains. Only opencode can remove more than the selected
  // session. A failed check, or a Codex thread after a failed delete, counts as unconfirmed.
  private remains(session: Session, id: string) {
    try {
      if (session.provider === 'opencode')
        return !!this.paths.opencode && sessionRecorded(this.paths.opencode, id)
      if (session.provider === 'claude') return !!session.transcriptPath && existsSync(session.transcriptPath)
    } catch {
      /* unconfirmed */
    }
    return false
  }
  setAlias(session: Session, alias: string) {
    if (!this.paths.state) throw Error('Alias storage is unavailable.')
    storeAlias(this.paths.state, session, alias)
    session.alias = alias || undefined
  }
  rememberDirectory(session: Session, directory: string) {
    if (!this.paths.state) throw Error('Directory storage is unavailable.')
    storeDirectory(this.paths.state, assignmentKey(session), directory)
  }
}
