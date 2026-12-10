import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { migrateDirectories } from '../server/directories.ts'
import { Catalog, scanInventory, scanInWorker } from '../server/inventory.ts'
import { Launches, observeSessions } from '../server/launches.ts'

const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-inventory-'))
  const paths = { claude: join(dir, 'claude'), codex: join(dir, 'codex'), cache: join(dir, 'cache.db') }
  const cwd = join(dir, 'project ; with spaces')
  const bucket = join(paths.claude, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(bucket, { recursive: true })
  mkdirSync(paths.codex)
  mkdirSync(cwd)
  const sql = join(paths.codex, 'state_10.sqlite')
  const db = new DatabaseSync(sql)
  db.exec('CREATE TABLE threads(id,rollout_path,cwd,title,name,source,thread_source,archived,updated_at_ms)')
  const insert = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?)')
  const row = (id: string, source: string, kind: string | null, rollout: string, archived = 0) =>
    insert.run(id, rollout, cwd, 'older title', 'Codex name', source, kind, archived, 12345)
  row(first, 'cli', null, join(paths.codex, 'sessions', first + '.jsonl.zst'), 1)
  row(second, 'cli', 'user', join(paths.codex + '-other', 'sessions', 'outside'))
  row(
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    '{"subagent":{"other":"guardian"}}',
    'subagent',
    join(paths.codex, 'guardian')
  )
  db.close()
  const transcript = join(bucket, first + '.jsonl')
  const write = (rows: unknown[]) =>
    writeFileSync(transcript, rows.map((v) => JSON.stringify(v)).join('\n') + '\n{"partial":')
  write([
    { sessionId: second, type: 'user', cwd: dir, message: { content: 'Foreign copy' } },
    {
      sessionId: first,
      type: 'user',
      cwd,
      entrypoint: 'sdk-ts',
      timestamp: '2026-01-01T00:00:00Z',
      message: { content: [{ type: 'text', text: 'A prompt' }] }
    },
    { sessionId: first, type: 'system', content: 'x'.repeat(140_000) },
    { sessionId: first, type: 'custom-title', customTitle: 'Deep title' },
    { sessionId: first, type: 'cost-state' }
  ])
  mkdirSync(join(bucket, first, 'subagents'), { recursive: true })
  writeFileSync(join(bucket, first, 'subagents', 'agent-123.jsonl'), '{}')
  return {
    paths,
    dir,
    cwd,
    bucket,
    sql,
    transcript,
    write,
    close: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('read-only scans keep both provider IDs, classify rows, and reread a sidecar after a cache hit', async () => {
  const f = fixture()
  const directories = [
    f.paths.codex,
    f.paths.claude,
    join(f.paths.claude, 'projects'),
    f.bucket,
    join(f.bucket, first)
  ]
  try {
    const before = [f.sql, f.transcript].map((p) => [statSync(p).mtimeMs, readFileSync(p)])
    for (const p of [f.sql, f.transcript]) chmodSync(p, 0o444)
    for (const p of directories) chmodSync(p, 0o555)
    const data = await scanInWorker(f.paths)
    assert.deepEqual(data.errors, [])
    assert.deepEqual(data.sessions.map((s) => s.provider + '/' + s.id).sort(), [
      'claude/' + first,
      'codex/' + first
    ])
    const claude = data.sessions.find((s) => s.provider === 'claude')!
    assert.equal(claude.title, 'Deep title')
    assert.equal(claude.agent, true)
    assert.equal(claude.updatedAt, Date.parse('2026-01-01T00:00:00Z'))
    assert.equal(claude.approximate, false)
    assert.equal(claude.cwd, f.cwd)
    assert.equal(claude.project, f.cwd)
    const codex = data.sessions.find((s) => s.provider === 'codex')!
    assert.equal(codex.title, 'Codex name')
    assert.equal(codex.archived, true)
    assert.equal(codex.agent, false)
    chmodSync(join(f.bucket, first), 0o755)
    writeFileSync(join(f.bucket, first, 'custom-title.json'), JSON.stringify({ customTitle: 'Sidecar edit' }))
    chmodSync(join(f.bucket, first), 0o555)
    assert.equal(
      (await scanInventory(f.paths)).sessions.find((s) => s.provider === 'claude')?.title,
      'Sidecar edit'
    )
    assert.deepEqual(
      [f.sql, f.transcript].map((p) => [statSync(p).mtimeMs, readFileSync(p)]),
      before
    )
  } finally {
    for (const p of directories) chmodSync(p, 0o755)
    f.close()
  }
})

test('worktrees group under the main checkout and a vanished directory retains its last known project', async () => {
  const f = fixture()
  try {
    const repo = join(f.dir, 'repo')
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' })
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=local@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-qm',
        'fixture'
      ],
      { stdio: 'ignore' }
    )
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '--detach', f.cwd], { stdio: 'ignore' })
    const live = (await scanInventory(f.paths)).sessions
    assert.ok(live.every((s) => s.project === repo && s.cwd === f.cwd && s.directoryExists))
    execFileSync('git', ['-C', repo, 'worktree', 'remove', f.cwd], { stdio: 'ignore' })
    const gone = (await scanInventory(f.paths)).sessions
    assert.ok(gone.every((s) => s.project === repo && s.cwd === f.cwd && !s.directoryExists))
  } finally {
    f.close()
  }
})

test('a failed provider scan still returns sessions from the other provider', async () => {
  const f = fixture()
  try {
    writeFileSync(f.sql, 'broken')
    const result = await scanInventory(f.paths)
    assert.equal(result.sessions.length, 1)
    assert.equal(result.sessions[0].provider, 'claude')
    assert.ok(result.errors.some((e) => e.startsWith('Codex:')))
  } finally {
    f.close()
  }
})

test('an uninstalled provider is empty and an invalid projects directory is reported', async () => {
  const f = fixture()
  try {
    const claudeOnly = await scanInventory({ ...f.paths, codex: join(f.dir, 'absent') })
    assert.deepEqual(claudeOnly.errors, [])
    assert.deepEqual(
      claudeOnly.sessions.map((s) => s.provider),
      ['claude']
    )
    const projects = join(f.paths.claude, 'projects')
    rmSync(projects, { recursive: true })
    const codexOnly = await scanInventory(f.paths)
    assert.deepEqual(codexOnly.errors, [])
    assert.deepEqual(
      codexOnly.sessions.map((s) => s.provider),
      ['codex']
    )
    writeFileSync(projects, '')
    assert.match((await scanInventory(f.paths)).errors.join('\n'), /Claude: .*ENOTDIR/)
  } finally {
    f.close()
  }
})

test('Codex Running follows the thread writer lock across refreshes, even with two threads in the same directory', async () => {
  const f = fixture()
  try {
    const db = new DatabaseSync(f.sql)
    try {
      db.prepare('UPDATE threads SET rollout_path=? WHERE id=?').run(
        join(f.paths.codex, 'sessions', second),
        second
      )
    } finally {
      db.close()
    }
    const locks = join(f.paths.codex, 'thread-writer-locks')
    mkdirSync(locks)
    const writerPath = join(locks, first + '.lock')
    const otherPath = join(locks, second + '.lock')
    writeFileSync(writerPath, '', { mode: 0o444 })
    writeFileSync(otherPath, '', { mode: 0o444 })
    const holder = (mode: string, file: string) => {
      const child = spawn('flock', ['--no-fork', mode, file, 'sh', '-c', 'echo ready; read -r line || :'])
      return { child, closed: once(child, 'close') }
    }
    const writer = holder('--exclusive', writerPath)
    const reader = holder('--shared', otherPath)
    try {
      await Promise.all(
        [writer, reader].map(async ({ child, closed }) => {
          const ready = await Promise.race([once(child.stdout, 'data'), closed])
          assert.equal(String(ready[0]).trim(), 'ready')
        })
      )
      const open = await scanInWorker(f.paths)
      assert.deepEqual(open.errors, [])
      assert.deepEqual(
        open.sessions.filter((s) => s.presence?.state === 'running').map((s) => [s.provider, s.id]),
        [['codex', first]]
      )
    } finally {
      await Promise.all(
        [writer, reader].map(({ child, closed }) => {
          child.stdin.end()
          return closed
        })
      )
    }
    const closed = await scanInWorker(f.paths)
    assert.deepEqual(closed.errors, [])
    assert.equal(
      closed.sessions.some((s) => s.presence?.state === 'running'),
      false
    )
    assert.equal(statSync(writerPath).isFile(), true)
  } finally {
    f.close()
  }
})

test('an unreadable Codex lock directory leaves its sessions in the inventory', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.paths.codex, 'thread-writer-locks'), '')
    const result = await scanInventory(f.paths)
    assert.ok(result.sessions.some((s) => s.provider === 'codex' && !s.presence))
    assert.ok(result.errors.some((e) => e.includes('Codex writer locks')))
  } finally {
    f.close()
  }
})

test('an old Claude cache entry is reparsed, and Codex finds a compressed fork by its uncompressed database path', async () => {
  const f = fixture()
  try {
    await scanInventory(f.paths)
    const cache = new DatabaseSync(f.paths.cache)
    const info = statSync(f.transcript, { bigint: true })
    cache
      .prepare('UPDATE claude_cache SET signature=?, metadata=? WHERE path=?')
      .run([info.dev, info.ino, info.size, info.ctimeNs, info.mtimeNs].join('/'), '{}', f.transcript)
    cache.close()
    const db = new DatabaseSync(f.sql)
    db.exec('ALTER TABLE threads ADD COLUMN attached_thread_parent_id')
    const plain = join(f.paths.codex, 'rollout.jsonl')
    db.prepare('UPDATE threads SET rollout_path=?, attached_thread_parent_id=? WHERE id=?').run(
      plain,
      second,
      first
    )
    db.close()
    const parent = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    writeFileSync(
      plain + '.zst',
      zstdCompressSync(
        Buffer.from(
          JSON.stringify({ type: 'session_meta', payload: { id: first, forked_from_id: parent } }) +
            '\ninvalid tail'
        )
      )
    )
    const result = await scanInWorker(f.paths)
    assert.deepEqual(result.errors, [])
    const claude = result.sessions.find((s) => s.provider === 'claude')!
    assert.equal(claude.title, 'Deep title')
    assert.equal(claude.parent?.parent, second)
    const codex = result.sessions.find((s) => s.provider === 'codex')!
    assert.equal(codex.parent?.parent, parent)
    assert.equal(codex.attachedTo, second)
  } finally {
    f.close()
  }
})

test('remembering a replacement is independent of cache locks and survives a cache rebuild', async () => {
  const f = fixture()
  try {
    rmSync(f.cwd, { recursive: true })
    const state = join(f.dir, 'sheshions.sqlite')
    const catalog = new Catalog({ ...f.paths, state })
    const missing = await catalog.refresh()
    assert.ok(missing.sessions.every((s) => s.project === f.cwd && !s.projectExists))
    const replacement = join(f.dir, 'replacement ; with spaces')
    mkdirSync(replacement)
    const cache = new DatabaseSync(f.paths.cache)
    try {
      cache.exec('BEGIN EXCLUSIVE')
      catalog.rememberDirectory(missing.sessions[0], replacement)
    } finally {
      cache.close()
    }
    rmSync(f.paths.cache)
    const restored = await new Catalog({ ...f.paths, state }).refresh()
    assert.ok(
      restored.sessions.every(
        (s) =>
          s.replacementDirectory === replacement &&
          s.cwd === f.cwd &&
          !s.directoryExists &&
          s.projectExists &&
          s.project === replacement
      )
    )
    mkdirSync(f.cwd)
    assert.ok((await catalog.refresh()).sessions.every((s) => s.directoryExists && s.project === f.cwd))
  } finally {
    f.close()
  }
})

test('a session with no recorded directory remembers its own replacement even when provider IDs collide', async () => {
  const f = fixture()
  try {
    f.write([{ type: 'user', sessionId: first, message: { content: 'Fixture' } }])
    const db = new DatabaseSync(f.sql)
    db.prepare('UPDATE threads SET cwd=NULL WHERE id=?').run(first)
    db.close()
    const state = join(f.dir, 'sheshions.sqlite')
    const catalog = new Catalog({ ...f.paths, state })
    const before = await catalog.refresh()
    assert.ok(before.sessions.every((s) => s.cwd === null))
    catalog.rememberDirectory(before.sessions.find((s) => s.provider === 'claude')!, f.cwd)
    const after = await new Catalog({ ...f.paths, state }).refresh()
    assert.equal(after.sessions.find((s) => s.provider === 'claude')?.replacementDirectory, f.cwd)
    assert.equal(after.sessions.find((s) => s.provider === 'codex')?.replacementDirectory, undefined)
  } finally {
    f.close()
  }
})

test('existing directory choices migrate once per key and never overwrite a newer choice', async () => {
  const f = fixture()
  try {
    rmSync(f.cwd, { recursive: true })
    const cache = new DatabaseSync(f.paths.cache)
    cache.exec('CREATE TABLE directory_assignments(key TEXT PRIMARY KEY, directory TEXT NOT NULL)')
    cache.prepare('INSERT INTO directory_assignments VALUES (?, ?)').run('directory:' + f.cwd, f.dir)
    cache.close()
    const state = join(f.dir, 'sheshions.sqlite')
    const readOnly = await scanInventory({ ...f.paths, state, cache: ':memory:', legacyCache: f.paths.cache })
    assert.equal(readOnly.sessions[0].replacementDirectory, f.dir)
    assert.equal(statSync(state, { throwIfNoEntry: false }), undefined)
    migrateDirectories(f.paths.cache, state)
    const catalog = new Catalog({ ...f.paths, state })
    const before = await catalog.refresh()
    assert.equal(before.sessions[0].replacementDirectory, f.dir)
    catalog.rememberDirectory(before.sessions[0], f.paths.codex)
    migrateDirectories(f.paths.cache, state)
    rmSync(f.paths.cache)
    assert.equal((await catalog.refresh()).sessions[0].replacementDirectory, f.paths.codex)
  } finally {
    f.close()
  }
})

test('aliases survive a restart and cache rebuild while provider titles remain independent', async () => {
  const f = fixture()
  try {
    const file = join(f.dir, 'sheshions.sqlite')
    const old = new DatabaseSync(file)
    old.exec('CREATE TABLE launches (seq INTEGER PRIMARY KEY)')
    old.close()
    const original = [f.sql, f.transcript].map((p) => readFileSync(p))
    const catalog = new Catalog({ ...f.paths, state: file })
    await catalog.refresh()
    assert.equal(catalog.find('claude', first)?.alias, undefined)
    const pending = catalog.refresh()
    catalog.setAlias(catalog.find('claude', first)!, 'Release notes')
    catalog.setAlias(catalog.find('codex', first)!, 'Release checklist')
    await pending
    assert.equal(catalog.find('claude', first)?.alias, 'Release notes')
    rmSync(f.paths.cache)
    const reopened = new Catalog({ ...f.paths, state: file })
    await reopened.refresh()
    assert.equal(reopened.find('codex', first)?.alias, 'Release checklist')
    assert.equal(reopened.find('claude', first)?.alias, 'Release notes')
    assert.deepEqual(
      [f.sql, f.transcript].map((p) => readFileSync(p)),
      original
    )
    writeFileSync(
      join(f.bucket, first, 'custom-title.json'),
      JSON.stringify({ customTitle: 'New native title' })
    )
    reopened.setAlias(reopened.find('claude', first)!, '')
    await reopened.refresh()
    assert.equal(reopened.find('claude', first)?.alias, undefined)
    assert.equal(reopened.find('claude', first)?.title, 'New native title')
    assert.equal(reopened.find('codex', first)?.alias, 'Release checklist')
  } finally {
    f.close()
  }
})

test('a scanned dashboard fork keeps its immediate parent after a restart and cache rebuild', async () => {
  const f = fixture()
  const state = join(f.dir, 'sheshions.sqlite')
  const store = new Launches(state, observeSessions(f.paths))
  try {
    const parentId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    store.newSession({
      mode: 'new',
      provider: 'claude',
      sessionId: first,
      requestId: second,
      fork: { parentId },
      cwd: f.cwd,
      title: 'Fork',
      cli: 'claude'
    })
    const paths = { ...f.paths, state }
    await scanInventory(paths)
    rmSync(f.paths.cache)
    const { sessions, errors } = await new Catalog(paths).refresh()
    assert.deepEqual(errors, [])
    const claude = sessions.find((s) => s.provider === 'claude')!
    assert.equal(claude.parent?.source, 'Dashboard fork')
    assert.equal(claude.parent?.parent, parentId)
    assert.ok(claude.evidence?.some((e) => e.parent === second))
    assert.equal(sessions.find((s) => s.provider === 'codex')?.parent, undefined)
    assert.equal(sessions.length, 2)
  } finally {
    store.db.close()
    f.close()
  }
})
