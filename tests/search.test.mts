import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { ConversationSearch } from '../server/search.ts'
import type { Session } from '../shared/model.ts'

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'search-index-'))
  const paths = { claude: dir, codex: dir, opencode: join(dir, 'opencode.db'), cache: ':memory:' }
  const search = new ConversationSearch(paths)
  t.after(() => {
    search.clear()
    rmSync(dir, { recursive: true, force: true })
  })
  function write(id: string, ...messages: string[]): Session {
    const transcriptPath = join(dir, id + '.jsonl')
    writeFileSync(
      transcriptPath,
      messages
        .map((content, i) => JSON.stringify({ type: i % 2 ? 'assistant' : 'user', message: { content } }))
        .join('\n')
    )
    return {
      provider: 'claude',
      id,
      title: id,
      transcriptPath,
      cwd: null,
      project: null,
      directoryExists: false,
      updatedAt: 0,
      approximate: false,
      archived: false,
      agent: false
    }
  }
  return { write, search, paths }
}

test('conversation search treats code as literal and returns one bounded, latest excerpt per session', async (t) => {
  const { search, write } = fixture(t)
  const s = write(
    'a',
    'old launch-machine.ts, aXb, 504, PR',
    'x'.repeat(110) + 'Launch-machine.ts #31 <script> ' + 'z'.repeat(200)
  )
  const other = write('b', 'launch_machine.ts a_b 50%')
  const query = (term: string) => search.query([s, other], term)
  const { hits } = await query('launch-machine.ts')
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0], {
    key: 'claude/a',
    role: 'assistant',
    before: '…' + 'x'.repeat(70),
    match: 'Launch-machine.ts',
    after: ' #31 <script> ' + 'z'.repeat(86) + '…'
  })
  for (const term of ['a_b', '50%', '_', '%'])
    assert.deepEqual(
      (await query(term)).hits.map((h) => h.key),
      ['claude/b']
    )
  for (const term of ['PR', 'x', '#31', '<script>'])
    assert.deepEqual(
      (await query(term)).hits.map((h) => h.key),
      ['claude/a']
    )
  assert.equal((await query('machine.ts')).hits.length, 2)
})

test('replace changed conversations, drop missing sources, and isolate failures', async (t) => {
  const { search, write } = fixture(t)
  const a = write('a', 'old text')
  const b = write('b', 'old text')
  const queries = await Promise.all([search.query([a, b], 'old'), search.query([a, b], 'none')])
  assert.deepEqual(
    queries.map((r) => r.hits.length),
    [2, 0]
  )
  write('a', 'new text')
  unlinkSync(b.transcriptPath!)
  assert.deepEqual(await search.query([a, b], 'old'), { hits: [], skipped: 1 })
  assert.equal((await search.query([a, b], 'new')).hits[0].key, 'claude/a')
  assert.deepEqual(await search.query([], 'new'), { hits: [], skipped: 0 })
})

test('mark inherited hits only inside the identical prefix of a confirmed fork', async (t) => {
  const { search, write } = fixture(t)
  const a = write('a', 'first needle', 'parent only', 'identical tail')
  const b = write('b', 'first needle', 'child only', 'identical tail')
  b.parent = { parent: 'a', child: 'b', kind: 'fork', confidence: 'recorded', source: 'test' }
  const inherited = async (q: string) =>
    (await search.query([a, b], q)).hits.find((h) => h.key === 'claude/b')?.inheritedFrom
  assert.equal(await inherited('needle'), 'claude/a')
  assert.equal(await inherited('tail'), undefined)
  b.parent.confidence = 'candidate'
  assert.equal(await inherited('needle'), undefined)
  b.parent.confidence = 'recorded'
  write('a', 'other needle')
  assert.equal(await inherited('needle'), undefined)
})

test('open WAL changes and removal invalidate opencode results', async (t) => {
  const { search, paths, write } = fixture(t)
  const db = new DatabaseSync(paths.opencode)
  t.after(() => db.close())
  db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE session_v2(id); INSERT INTO session_v2 VALUES('a');
 CREATE TABLE session_message(session_id,type,seq,data); INSERT INTO session_message VALUES('a','user',0,'{"text":"old"}')`)
  const s = { ...write('a', 'unrelated'), provider: 'opencode' as const }
  const query = (term: string) => search.query([s], term)
  assert.equal((await query('old')).hits[0].key, 'opencode/a')
  db.exec(`UPDATE session_message SET data='{"text":"new"}'`)
  assert.equal((await query('old')).hits.length, 0)
  assert.equal((await query('new')).hits.length, 1)
  db.exec('DELETE FROM session_v2')
  assert.deepEqual(await query('new'), { hits: [], skipped: 1 })
})

test('invalidating search cancels queued work and a new worker starts empty', async (t) => {
  const { search, write } = fixture(t)
  const s = write('a', 'private')
  const first = search.query([s], 'private')
  const second = search.query([s], 'private')
  search.clear()
  await Promise.all([assert.rejects(first, /interrupted/), assert.rejects(second, /interrupted/)])
  assert.deepEqual(await search.query([], 'private'), { hits: [], skipped: 0 })
})
