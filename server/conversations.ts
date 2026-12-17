import { createReadStream, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { createInterface } from 'node:readline'
import type { DatabaseSync } from 'node:sqlite'
import { createZstdDecompress } from 'node:zlib'
import type { Session } from '../shared/model.ts'
import { transcriptVersion } from './delete.ts'
import { sessionTable } from './providers/opencode/scan.ts'

export type Message = { role: 'user' | 'assistant'; text: string }

// Never stringify the whole record. Tools, reasoning, attachments and generated context
// live beside searchable text in all three formats.
function message(role: unknown, value: unknown): Message | undefined {
  if (role !== 'assistant' && role !== 'user') return
  if (typeof value !== 'string') return
  const text = value.trim()
  if (
    !text ||
    /^<(?:system-reminder|environment_context|permissions instructions|instructions|local-command|command-|tool_result|turn_aborted|user_instructions|developer_instructions|subagent_notification)/i.test(
      text
    )
  )
    return
  if (role === 'user' && /^# AGENTS\.md instructions for /i.test(text)) return
  return { role, text }
}

function blocks(role: unknown, content: unknown, type = 'text') {
  if (!Array.isArray(content)) return message(role, content)
  const text = content.flatMap((part) => {
    if (part?.type !== type || part.synthetic || part.ignored) return []
    return message(role, part.text)?.text ?? []
  })
  return message(role, text.join('\n'))
}

// Only open files the provider scanner found, inside that provider's store.
export function fileSource(session: Session, home: string) {
  let path = session.transcriptPath
  if (!path) throw Error('Missing transcript')
  if (session.provider === 'codex' && !path.endsWith('.zst') && !statSync(path, { throwIfNoEntry: false }))
    path += '.zst'
  path = realpathSync(path)
  const name = relative(realpathSync(home), path)
  const info = statSync(path, { bigint: true })
  if (!info.isFile() || !name || isAbsolute(name) || name === '..' || name.startsWith('..' + sep))
    throw Error('Unexpected transcript location')
  return { path, version: transcriptVersion(info) }
}

export async function readTranscript(session: Session, path: string): Promise<Message[]> {
  const raw = createReadStream(path)
  const input = path.endsWith('.zst') ? raw.pipe(createZstdDecompress()) : raw
  if (raw !== input) raw.on('error', (error) => input.destroy(error))
  const lines = createInterface({ input, crlfDelay: Infinity })
  const messages: Message[] = []
  const fallback = new Set<Message>()
  const events = new Set<Message['role']>()
  let header = false
  try {
    for await (const line of lines) {
      const row = parse(line)
      if (!row) {
        // A live transcript can end partway through a record.
        if (!header && session.provider === 'codex') throw Error('Invalid rollout header')
        continue
      }
      if (session.provider === 'claude') {
        if (
          (row.sessionId && row.sessionId !== session.id) ||
          row.isMeta ||
          row.isSidechain ||
          row.isCompactSummary ||
          row.isVisibleInTranscriptOnly ||
          row.toolUseResult ||
          row.message?.model === '<synthetic>'
        )
          continue
        const entry = blocks(row.type, row.message?.content)
        if (entry) messages.push(entry)
        continue
      }
      const item = row.payload
      if (!header) {
        if (row.type !== 'session_meta' || item?.id !== session.id) throw Error('Wrong rollout identity')
        header = true
      } else if (row.type === 'event_msg') {
        const role =
          item?.type === 'user_message' ? 'user' : item?.type === 'agent_message' ? 'assistant' : undefined
        const entry = message(role, item?.message)
        if (entry) {
          messages.push(entry)
          events.add(entry.role)
        }
      } else if (row.type === 'response_item' && item?.type === 'message') {
        const entry = blocks(item.role, item.content, item.role === 'user' ? 'input_text' : 'output_text')
        if (entry) {
          messages.push(entry)
          fallback.add(entry)
        }
      }
    }
    // New rollouts repeat the same exchange in both formats. Events omit injected instructions.
    return messages.filter((entry) => !fallback.has(entry) || !events.has(entry.role))
  } finally {
    lines.close()
    input.destroy()
    raw.destroy()
  }
}

function parse(value: unknown) {
  try {
    return JSON.parse(String(value))
  } catch {
    return undefined
  }
}

export function readOpencode(db: DatabaseSync, id: string) {
  const messages: Message[] = []
  const table = sessionTable(db, id)
  if (!table) throw Error('Session unavailable')
  if (table === 'session_v2') {
    for (const row of db
      .prepare(
        "SELECT type,data FROM session_message WHERE session_id=? AND type IN ('user','assistant') ORDER BY seq"
      )
      .iterate(id)) {
      const data = parse(row.data)
      if (!data || data.synthetic || data.ignored) continue
      const entry = blocks(row.type, data.content ?? data.text)
      if (entry) messages.push(entry)
    }
  } else {
    for (const row of db
      .prepare(`SELECT m.data AS info, p.data FROM message m JOIN part p ON p.message_id=m.id
      WHERE m.session_id=? ORDER BY m.time_created,m.id,p.id`)
      .iterate(id)) {
      const part = parse(row.data)
      if (part?.type !== 'text' || part.synthetic || part.ignored) continue
      const entry = message(parse(row.info)?.role, part.text)
      if (entry) messages.push(entry)
    }
  }
  return messages
}
