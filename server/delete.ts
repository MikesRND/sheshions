import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { type BigIntStats, closeSync, constants, lstatSync, openSync, rmSync, unlinkSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import { type Session, uuid } from '../shared/model.ts'

export function transcriptVersion(info: BigIntStats) {
  return [info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('/')
}

// Bind the confirmation to the displayed copy if two Claude project buckets share an ID.
export function deleteRevision(s: Session) {
  return createHash('sha256')
    .update(
      JSON.stringify([s.provider, s.id, s.alias, s.title, s.transcriptPath, s.transcriptVersion, s.updatedAt])
    )
    .digest('hex')
}

export async function deleteLocalSession(
  session: Session,
  homes: { claude: string; codex: string },
  codexCli?: string
) {
  if (!uuid.test(session.id)) throw Error('Invalid session ID.')
  if (session.provider === 'codex') {
    if (!codexCli) throw Error('Codex CLI is unavailable.')
    await promisify(execFile)(codexCli, ['--no-daemon', 'delete', '--force', session.id], {
      cwd: homes.codex,
      env: { ...process.env, CODEX_HOME: homes.codex },
      timeout: 15000
    })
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
