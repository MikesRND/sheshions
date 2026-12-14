import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  type BigIntStats,
  closeSync,
  constants,
  lstatSync,
  openSync,
  rmSync,
  statSync,
  unlinkSync
} from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { type Session, validSessionId } from '../shared/model.ts'
import { sessionRecorded } from './providers/opencode/scan.ts'

export function transcriptVersion(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('/')
}

// Bind the confirmation to the displayed copy if two Claude project buckets share an ID.
// Covers the other sessions the deletion removes too, so a confirmation covers no fewer than are deleted.
export function deleteRevision(s: Session, alongWith: string[] = []) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        s.provider,
        s.id,
        s.alias,
        s.title,
        s.transcriptPath,
        s.transcriptVersion,
        s.updatedAt,
        [...alongWith].sort()
      ])
    )
    .digest('hex')
}

export async function deleteLocalSession(
  session: Session,
  homes: { claude: string; codex: string; opencode?: string },
  cli?: string
) {
  if (!validSessionId(session.provider, session.id)) throw Error('Invalid session ID.')
  if (session.provider === 'codex') {
    if (!cli) throw Error('Codex CLI is unavailable.')
    await promisify(execFile)(cli, ['--no-daemon', 'delete', '--force', session.id], {
      cwd: homes.codex,
      env: { ...process.env, CODEX_HOME: homes.codex },
      timeout: 15000
    })
    return
  }
  if (session.provider === 'opencode') {
    if (!cli || !homes.opencode) throw Error('opencode CLI is unavailable.')
    // Running in the session's own directory avoids registering another opencode project.
    let cwd = dirname(homes.opencode)
    try {
      if (session.cwd && statSync(session.cwd).isDirectory()) cwd = session.cwd
    } catch {
      /* use the data directory */
    }
    // opencode also deletes the session's subagent sessions. Forks are separate sessions and remain.
    try {
      await promisify(execFile)(cli, ['session', 'delete', session.id], { cwd, timeout: 15000 })
    } catch (e) {
      // The CLI colors its error. Report its own message rather than the command line.
      const reason = stripVTControlCharacters(String((e as { stderr?: unknown }).stderr ?? '')).trim()
      throw Error(reason ? 'opencode could not delete the session. ' + reason : String(e))
    }
    // The CLI logs most removal failures and still reports success.
    if (sessionRecorded(homes.opencode, session.id)) throw Error('opencode did not delete the session.')
    return
  }
  const projects = join(homes.claude, 'projects')
  const parts = relative(projects, session.transcriptPath ?? '').split(sep)
  const [bucket, file] = parts
  if (parts.length !== 2 || !bucket || bucket === '..' || file !== session.id + '.jsonl')
    throw Error('Claude transcript is outside its project bucket.')
  // Pin both directories so a replaced bucket cannot redirect a deletion elsewhere.
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  const projectsFd = openSync(projects, flags)
  try {
    const bucketFd = openSync(join('/proc/self/fd', String(projectsFd), bucket), flags)
    try {
      const dir = join('/proc/self/fd', String(bucketFd))
      const transcript = join(dir, file)
      const info = lstatSync(transcript, { bigint: true })
      if (!info.isFile() || session.transcriptVersion !== transcriptVersion(info))
        throw Error('The Claude transcript changed. Refresh and confirm deletion again.')
      // Leave the transcript discoverable for a retry if removing companion files fails.
      rmSync(join(dir, session.id), { recursive: true, force: true })
      unlinkSync(transcript)
    } finally {
      closeSync(bucketFd)
    }
  } finally {
    closeSync(projectsFd)
  }
}
