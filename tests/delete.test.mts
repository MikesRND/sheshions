import assert from 'node:assert/strict'
import {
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
