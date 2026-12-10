import { spawnSync } from 'node:child_process'
import { closeSync, constants, type Dirent, fstatSync, openSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DiscoveredSession } from '../../../shared/model.ts'
import { uuid } from '../../../shared/model.ts'

const conflict = 42

export function writerHoldsLock(home: string, id: string): boolean {
  if (!uuid.test(id)) throw Error('Invalid Codex thread ID')
  const path = join(home, 'thread-writer-locks', id + '.lock')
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
  for (const entry of entries) {
    const session = byFile.get(entry.name)
    if (!session || !entry.isFile()) continue
    try {
      if (writerHoldsLock(home, session.id)) session.presence = { state: 'running', evidence: [] }
    } catch (e) {
      errors.push('Could not check Codex writer lock for ' + session.id + ': ' + e)
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') break // flock is unavailable
    }
  }
}
