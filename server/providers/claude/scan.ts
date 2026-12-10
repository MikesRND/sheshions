import { createReadStream, type Dirent } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'
import type { DiscoveredSession } from '../../../shared/model.ts'
import { uuid } from '../../../shared/model.ts'
import { transcriptVersion } from '../../delete.ts'
import { type ClaudeEvidence, lineageReader } from './lineage.ts'
import { registrations } from './live.ts'

const parserVersion = 2

type Fields = {
  cwd?: string
  originalRoot?: string
  custom?: string
  ai?: string
  prompt?: string
  activity?: number
  agent?: boolean
  firstActivity?: number
  evidence?: ClaudeEvidence[]
}

async function* records(path: string) {
  const stream = createReadStream(path)
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      try {
        const row = JSON.parse(line)
        if (row && typeof row === 'object') yield row
      } catch {
        // A transcript may end in a partially written record.
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

const clean = (v: unknown, limit = 180) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, limit) : ''
const matchesBucket = (cwd: unknown, bucket: string) =>
  typeof cwd === 'string' && isAbsolute(cwd) && cwd.replace(/[^a-zA-Z0-9]/g, '-') === bucket

async function fields(path: string, id: string, bucket: string): Promise<Fields> {
  const result: Fields = {}
  const lineage = lineageReader(id)
  for await (const row of records(path)) {
    lineage.read(row)
    if (row.sessionId && row.sessionId !== id) continue
    if (matchesBucket(row.cwd, bucket)) result.cwd = row.cwd
    if (
      row.type === 'worktree-state' &&
      typeof row.worktreeSession?.originalCwd === 'string' &&
      isAbsolute(row.worktreeSession.originalCwd)
    )
      result.originalRoot = row.worktreeSession.originalCwd
    if (row.type === 'custom-title' && clean(row.customTitle)) result.custom = clean(row.customTitle, 512)
    if (row.type === 'ai-title' && clean(row.aiTitle)) result.ai = clean(row.aiTitle)
    if (['user', 'assistant', 'system'].includes(row.type) && typeof row.timestamp === 'string') {
      const when = Date.parse(row.timestamp)
      if (Number.isFinite(when)) {
        result.activity = when
        result.firstActivity ??= when
      }
    }
    if (typeof row.entrypoint === 'string' && result.agent === undefined)
      result.agent = row.entrypoint.startsWith('sdk-')
    if (row.type !== 'user' || row.isMeta || row.isSidechain || result.prompt) continue
    const content = row.message?.content
    const text = clean(Array.isArray(content) ? content.find((part) => part?.type === 'text')?.text : content)
    if (text && !/^<(?:local-command|command-|system-reminder|tool_result)/.test(text)) result.prompt = text
  }
  return { ...result, evidence: lineage.evidence() }
}

export async function scanClaude(
  home: string,
  db: DatabaseSync,
  errors: string[]
): Promise<DiscoveredSession[]> {
  const projects = join(home, 'projects')
  let folders: Dirent[]
  try {
    folders = await readdir(projects, { withFileTypes: true })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw e
  }
  const history = new Map<string, { cwd?: string; prompt?: string }>()
  try {
    for await (const row of records(join(home, 'history.jsonl'))) {
      if (!uuid.test(row.sessionId)) continue
      const entry = history.get(row.sessionId) ?? {}
      if (typeof row.project === 'string' && isAbsolute(row.project)) entry.cwd = row.project
      entry.prompt ||= clean(row.display)
      history.set(row.sessionId, entry)
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') errors.push('Claude history: ' + (e as Error).message)
  }
  const active = registrations(home)
  const latest = new Map<string, DiscoveredSession>()
  const select = db.prepare('SELECT signature, metadata FROM claude_cache WHERE path=?')
  const save = db.prepare('INSERT OR REPLACE INTO claude_cache(path,signature,metadata) VALUES (?,?,?)')
  for (const bucket of folders.filter((d) => d.isDirectory())) {
    const dir = join(projects, bucket.name)
    let files: Dirent[]
    try {
      files = await readdir(dir, { withFileTypes: true })
    } catch (e) {
      errors.push(String(e))
      continue
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue
      const id = file.name.slice(0, -6)
      if (!uuid.test(id)) continue
      const path = join(dir, file.name)
      try {
        const info = await stat(path, { bigint: true })
        const version = transcriptVersion(info)
        const signature = parserVersion + '/' + version
        const cache = select.get(path)
        let meta: Fields
        if (cache?.signature === signature) meta = JSON.parse(String(cache.metadata))
        else {
          meta = await fields(path, id, bucket.name)
          save.run(path, signature, JSON.stringify(meta))
        }
        let sidecar = ''
        try {
          sidecar = clean(
            JSON.parse(await readFile(join(dir, id, 'custom-title.json'), 'utf8')).customTitle,
            512
          )
        } catch (e) {
          if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== 'ENOENT')
            errors.push(String(e))
        }
        const hint = history.get(id)
        const session: DiscoveredSession = {
          provider: 'claude',
          transcriptPath: path,
          transcriptVersion: version,
          evidence: meta.evidence,
          firstActivity: meta.firstActivity,
          id,
          cwd: meta.cwd ?? hint?.cwd ?? null,
          title: sidecar || meta.custom || meta.ai || meta.prompt || hint?.prompt || 'Untitled session',
          updatedAt: meta.activity ?? Number(info.mtimeMs),
          approximate: meta.activity === undefined,
          originalRoot: meta.originalRoot,
          agent: meta.agent === true,
          archived: false,
          presence: active.get(id)
        }
        const prior = latest.get(id)
        if (!prior || session.updatedAt > prior.updatedAt) latest.set(id, session)
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(String(e))
      }
    }
  }
  return [...latest.values()]
}
