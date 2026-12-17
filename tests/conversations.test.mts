import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { fileSource, readOpencode, readTranscript } from '../server/conversations.ts'
import type { Session } from '../shared/model.ts'

const session: Session = {
  provider: 'claude',
  id: 'test',
  title: 'test',
  cwd: null,
  project: null,
  directoryExists: false,
  updatedAt: 0,
  approximate: false,
  agent: false,
  archived: false
}
const user = { role: 'user', text: 'Where is it?' }
const answer = { role: 'assistant', text: 'See server/api.ts' }
const hidden = { type: 'text', text: 'internal', synthetic: true }
const content = [
  { type: 'thinking', thinking: 'private' },
  { type: 'tool_result', content: 'private' },
  hidden,
  { type: 'text', text: answer.text }
]
const lines = (records: unknown[]) => records.map((row) => JSON.stringify(row)).join('\n') + '\n{"partial"'

test('Claude reads only visible text for the selected copy, tolerating malformed and live records', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'search-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'session.jsonl')
  const prompt = { type: 'user', message: { content: user.text } }
  writeFileSync(
    path,
    lines([
      { ...prompt, sessionId: 'other' },
      { ...prompt, isMeta: true },
      { ...prompt, isSidechain: true },
      { ...prompt, isCompactSummary: true },
      { type: 'system', message: { content: 'private' } },
      { type: 'user', message: { content: '<system-reminder>not a prompt' } },
      prompt,
      { type: 'assistant', message: { content } }
    ])
  )
  assert.deepEqual(await readTranscript(session, path), [user, answer])
  symlinkSync('/etc/hosts', join(dir, 'outside'))
  assert.throws(() => fileSource({ ...session, transcriptPath: join(dir, 'outside') }, dir), /location/)
})

test('Codex validates identity and prefers event text to duplicated or injected rollout records', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'search-codex-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const codex = { ...session, provider: 'codex' as const, transcriptPath: join(dir, 'rollout.jsonl') }
  const response = (role: string, text: string) => ({
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }]
    }
  })
  const rows: unknown[] = [
    { type: 'session_meta', payload: { id: session.id } },
    response('developer', 'private'),
    response('user', '<environment_context>private'),
    response('user', user.text),
    response('assistant', answer.text),
    { type: 'response_item', payload: { type: 'reasoning', text: 'private' } }
  ]
  writeFileSync(codex.transcriptPath + '.zst', zstdCompressSync(lines(rows)))
  const { path } = fileSource(codex, dir)
  assert.deepEqual(await readTranscript(codex, path), [user, answer])
  await assert.rejects(readTranscript({ ...codex, id: 'other' }, path), /identity/)
  rows.splice(1, 0, { type: 'event_msg', payload: { type: 'user_message', message: user.text } })
  writeFileSync(
    codex.transcriptPath,
    lines([...rows, { type: 'event_msg', payload: { type: 'agent_message', message: answer.text } }])
  )
  assert.deepEqual(await readTranscript(codex, fileSource(codex, dir).path), [user, answer])
})

test('opencode switches to the migrated conversation, never combining the two copies', (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE session(id); INSERT INTO session VALUES ('s');
 CREATE TABLE message(id,session_id,time_created,data); CREATE TABLE part(id,message_id,data);
 INSERT INTO message VALUES ('m','s',1,'{"role":"user"}');
 INSERT INTO part VALUES (1,'m','{"type":"text","text":"old"}'),(2,'m','{"type":"tool","text":"secret"}'),(3,'m','{"type":"text","text":"hidden","ignored":true}');`)
  assert.deepEqual(readOpencode(db, 's'), [{ role: 'user', text: 'old' }])
  db.exec(`CREATE TABLE session_v2(id); INSERT INTO session_v2 VALUES ('s');
 CREATE TABLE session_message(session_id,type,seq,data);
 CREATE TABLE kv(key,value); INSERT INTO kv VALUES ('migration.v1-v2','{"phase":"completed"}');`)
  const add = db.prepare("INSERT INTO session_message VALUES ('s',?,?,?)")
  add.run('assistant', 4, JSON.stringify({ content }))
  add.run('user', 1, JSON.stringify(user))
  add.run('tool', 2, JSON.stringify(user))
  add.run('user', 3, JSON.stringify(hidden))
  assert.deepEqual(readOpencode(db, 's'), [user, answer])
  db.exec('DELETE FROM session_v2')
  assert.throws(() => readOpencode(db, 's'), /unavailable/)
})
