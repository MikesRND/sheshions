import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { deleteLocalSession, deleteRevision } from '../server/delete.ts'
import { Catalog } from '../server/inventory.ts'

const parent = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const child = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'sheshions-delete-'))
  const paths = {
    claude: join(root, 'claude'),
    codex: join(root, 'codex'),
    cache: join(root, 'metadata.sqlite')
  }
  const bucket = join(paths.claude, 'projects', 'recent')
  const older = join(paths.claude, 'projects', 'older')
  mkdirSync(join(bucket, parent), { recursive: true })
  mkdirSync(older)
  const file = (dir: string, id: string) => join(dir, id + '.jsonl')
  function record(dir: string, id: string, year: number) {
    writeFileSync(
      file(dir, id),
      JSON.stringify({
        type: 'user',
        sessionId: id,
        timestamp: year + '-01-01T00:00:00Z',
        message: { content: 'Disposable' }
      })
    )
  }
  record(bucket, parent, 2025)
  record(bucket, child, 2024)
  record(older, parent, 2020)
  const catalog = new Catalog(paths)
  return { root, paths, bucket, older, file, catalog }
}

test('deleting the indexed Claude copy removes its companions and preserves other copies, forks and project files', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.root, { recursive: true, force: true }))
  const projectFile = join(f.root, 'work.txt')
  writeFileSync(projectFile, 'keep')
  symlinkSync(projectFile, join(f.bucket, parent, 'linked-file'))
  writeFileSync(join(f.bucket, parent, 'custom-title.json'), '{"customTitle":"Parent"}')
  await f.catalog.refresh()
  const selected = f.catalog.find('claude', parent)!
  assert.equal(selected.transcriptPath, f.file(f.bucket, parent))
  const revision = deleteRevision(selected)
  await f.catalog.deleteSession(selected)
  assert.equal(f.catalog.find('claude', parent), undefined)
  assert.equal(existsSync(f.file(f.bucket, parent)), false)
  assert.equal(existsSync(join(f.bucket, parent)), false)
  assert.equal(readFileSync(projectFile, 'utf8'), 'keep')
  await f.catalog.refresh()
  assert.ok(f.catalog.find('claude', child))
  const remaining = f.catalog.find('claude', parent)!
  assert.equal(remaining.transcriptPath, f.file(f.older, parent))
  assert.notEqual(deleteRevision(remaining), revision)
})

test('Claude deletion refuses a changed transcript, an unindexed path and a redirected project bucket', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.root, { recursive: true, force: true }))
  await f.catalog.refresh()
  const selected = f.catalog.find('claude', parent)!
  await assert.rejects(
    deleteLocalSession({ ...selected, transcriptPath: join(f.root, parent + '.jsonl') }, f.paths),
    /outside/
  )
  writeFileSync(selected.transcriptPath!, 'changed while confirming')
  await assert.rejects(deleteLocalSession(selected, f.paths), /changed/)
  assert.equal(existsSync(join(f.bucket, parent)), true)
  const moved = join(f.root, 'moved')
  renameSync(f.bucket, moved)
  symlinkSync(moved, f.bucket)
  await assert.rejects(deleteLocalSession(selected, f.paths))
  assert.equal(existsSync(f.file(moved, parent)), true)
})

test('Codex deletion targets the configured home and ID and surfaces native refusal', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.root, { recursive: true, force: true }))
  mkdirSync(f.paths.codex)
  await f.catalog.refresh()
  const thread = { ...f.catalog.find('claude', parent)!, provider: 'codex' as const }
  const cli = join(f.root, 'codex-cli')
  writeFileSync(cli, '#!/bin/sh\nprintf "%s\\n" "$CODEX_HOME" "$@" > request\n', { mode: 0o700 })
  await f.catalog.deleteSession(thread, cli)
  assert.deepEqual(readFileSync(join(f.paths.codex, 'request'), 'utf8').trimEnd().split('\n'), [
    f.paths.codex,
    '--no-daemon',
    'delete',
    '--force',
    parent
  ])
  writeFileSync(cli, '#!/bin/sh\necho "Thread busy" >&2\nexit 1\n')
  await assert.rejects(deleteLocalSession(thread, f.paths, cli), /Thread busy/)
  assert.ok(f.catalog.find('claude', parent))
})

test('Codex deletion reads the thread back whether or not the CLI succeeds', async (t) => {
  const f = fixture()
  t.after(() => rmSync(f.root, { recursive: true, force: true }))
  mkdirSync(f.paths.codex)
  const state = join(f.paths.codex, 'state_5.sqlite')
  const [kept, other] = ['dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee']
  const db = new DatabaseSync(state)
  db.exec('CREATE TABLE threads(id, rollout_path, cwd)')
  for (const id of [kept, other])
    db.prepare('INSERT INTO threads VALUES (?,?,?)').run(id, join(f.paths.codex, 'sessions', id), f.root)
  db.close()
  await f.catalog.refresh()
  const cli = join(f.root, 'codex-cli')
  const attempt = (id: string, script: string) => {
    writeFileSync(cli, '#!/usr/bin/env node\n' + script, { mode: 0o700 })
    return f.catalog.deleteSession(f.catalog.find('codex', id)!, cli)
  }
  // A refused delete keeps the thread listed.
  const refused = await attempt(kept, "console.error('Thread busy')\nprocess.exit(1)")
  assert.match(refused.error ?? '', /Thread busy/)
  assert.deepEqual(refused.results, { [kept]: 'present' })
  assert.ok(f.catalog.find('codex', kept))
  // A zero exit that leaves the thread behind reads back as present. The API reports it as a failure.
  assert.deepEqual(await attempt(kept, ''), { results: { [kept]: 'present' }, error: undefined })
  assert.ok(f.catalog.find('codex', kept))
  const remove = `new (require('node:sqlite').DatabaseSync)(${JSON.stringify(state)}).prepare('DELETE FROM threads WHERE id=?').run(process.argv[5])`
  assert.deepEqual(await attempt(kept, remove), { results: { [kept]: 'removed' }, error: undefined })
  assert.equal(f.catalog.find('codex', kept), undefined)
  // A thread that cannot be read back stays unavailable until a later scan lists it.
  const unreadable = await attempt(
    other,
    `require('node:fs').writeFileSync(${JSON.stringify(state)}, 'not a database')`
  )
  assert.deepEqual(unreadable.results, { [other]: 'unknown' })
  assert.equal(f.catalog.find('codex', other), undefined)
})

test('a Claude transcript the dashboard cannot reach after a failed delete is unknown, not removed', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions')
  const f = fixture()
  t.after(() => {
    chmodSync(f.bucket, 0o700)
    rmSync(f.root, { recursive: true, force: true })
  })
  await f.catalog.refresh()
  const selected = f.catalog.find('claude', parent)!
  chmodSync(f.bucket, 0)
  const settled = await f.catalog.deleteSession(selected)
  assert.ok(settled.error)
  assert.deepEqual(settled.results, { [parent]: 'unknown' })
  assert.equal(f.catalog.find('claude', parent), undefined)
  chmodSync(f.bucket, 0o700)
  assert.equal(existsSync(f.file(f.bucket, parent)), true)
})
