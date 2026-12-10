import { spawnSync } from 'node:child_process'
import { closeSync, constants, type Dirent, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DiscoveredSession } from '../../../shared/model.ts'
import { uuid } from '../../../shared/model.ts'

const conflict = 42

function exclusiveLocks() {
  const locks = new Set<string>()
  for (const line of readFileSync('/proc/locks', 'utf8').split('\n')) {
    // Waiting entries have "->" before FLOCK. Only a granted exclusive lock is a writer.
    const match = /^\d+:\s+FLOCK\s+\S+\s+WRITE\s+-?\d+\s+([\da-f]+:[\da-f]+:\d+)\s/.exec(line)
    if (match) locks.add(match[1])
  }
  return locks
}

function lockPath(home: string, id: string) {
  if (!uuid.test(id)) throw Error('Invalid Codex thread ID')
  return join(home, 'thread-writer-locks', id + '.lock')
}

export function visibleWriter(home: string, id: string, locks?: Set<string>): boolean {
  const file = lstatSync(lockPath(home, id), { bigint: true, throwIfNoEntry: false })
  if (!file) return false
  if (!file.isFile()) throw Error('Expected a regular Codex writer lock file')
  // Linux dev_t stores each of major and minor in two separate bit ranges.
  const major = ((file.dev >> 8n) & 0xfffn) | ((file.dev >> 32n) & 0xfffff000n)
  const minor = (file.dev & 0xffn) | ((file.dev >> 12n) & 0xffffff00n)
  const device = [major, minor].map((n) => n.toString(16).padStart(2, '0')).join(':')
  return (locks ?? exclusiveLocks()).has(device + ':' + file.ino)
}

// Launches also need to detect inherited and out-of-namespace locks missing from /proc/locks.
export function writerHoldsLock(home: string, id: string): boolean {
  const path = lockPath(home, id)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw e
  }
  // Pass an existing read-only fd. flock's pathname form can create a missing file.
  try {
    if (!fstatSync(fd).isFile()) throw Error('Expected a regular Codex writer lock file')
    const probe = spawnSync(
      'flock',
      ['--shared', '--nonblock', '--conflict-exit-code', String(conflict), '0'],
      {
        stdio: [fd, 'ignore', 'ignore'],
        timeout: 1000
      }
    )
    if (probe.error) throw probe.error
    if (probe.status === conflict) return true
    if (probe.status === 0) return false
    throw Error('flock exited with ' + (probe.signal ?? probe.status))
  } finally {
    closeSync(fd)
  }
}

export async function markRunningThreads(home: string, sessions: DiscoveredSession[], errors: string[]) {
  const directory = join(home, 'thread-writer-locks')
  let entries: Dirent[]
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') errors.push('Could not read Codex writer locks: ' + e)
    return
  }
  const byFile = new Map(sessions.map((s) => [s.id + '.lock', s]))
  let locks: Set<string> | undefined
  for (const entry of entries) {
    const session = byFile.get(entry.name)
    if (!session) continue
    try {
      locks ??= exclusiveLocks()
      if (visibleWriter(home, session.id, locks)) session.presence = { state: 'running', evidence: [] }
    } catch (e) {
      session.presence = { state: 'unknown', evidence: [] }
      errors.push('Could not check Codex writer lock for ' + session.id + ': ' + e)
    }
  }
}
