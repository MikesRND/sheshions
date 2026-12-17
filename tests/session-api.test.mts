import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { duplexPair } from 'node:stream'
import { text } from 'node:stream/consumers'
import test from 'node:test'
import { sessionApi } from '../server/api.ts'
import { type DeletionResult, projectRoot } from '../server/inventory.ts'
import type { NewTarget, Observation, Target } from '../server/launches.ts'
import { Launches, observeSessions } from '../server/launches.ts'
import { identify } from '../server/providers/claude/live.ts'
import { aliasMaxLength, type Session, uuid } from '../shared/model.ts'

const host = '127.0.0.1:4381'
const origin = 'http://' + host
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
function setup(
  observe?: Observation,
  canRename = true,
  canLaunch = true,
  onDelete?: (session: Session) => Promise<DeletionResult | undefined>
) {
  const session: Session = {
    id,
    provider: 'claude',
    cwd: tmpdir(),
    project: tmpdir(),
    title: 'Fixture',
    directoryExists: true,
    updatedAt: 1000,
    archived: false,
    agent: false,
    approximate: false
  }
  const rows = [session, { ...session, provider: 'codex' as const, title: 'Second provider' }]
  const targets: Target[] = []
  const newTargets: NewTarget[] = []
  const remembered: [Session, string][] = []
  const tokens: string[] = []
  const guards = new Launches(
    ':memory:',
    observe ?? {
      boot: 'fixture',
      alive: () => true,
      registered: () => undefined,
      presence: () => 'absent',
      codexPresence: () => 'absent',
      opencodePresence: () => 'absent'
    }
  )
  const app = createServer(
    sessionApi({
      host,
      launches: guards,
      canLaunch,
      canRename,
      canDelete: canRename,
      catalog: {
        search: async (query) => ({
          hits: rows.map((s) => ({
            key: s.provider + '/' + s.id,
            role: 'user' as const,
            before: '',
            match: query,
            after: ''
          })),
          skipped: 0
        }),
        deletedWith: () => [],
        async deleteSession(session) {
          const result = (await onDelete?.(session)) ?? 'removed'
          if (result !== 'present') rows.splice(rows.indexOf(session), 1)
          return { results: { [session.id]: result } }
        },
        setAlias(session, alias) {
          session.alias = alias || undefined
        },
        rememberDirectory(session, path) {
          remembered.push([session, path])
        },
        refresh: async () => ({ sessions: rows, errors: [], scannedAt: 1000 }),
        find: (p, id) => rows.find((s) => s.provider === p && s.id === id),
        projectFor: (directory) => projectRoot(directory).root
      },
      cli: (name) => '/usr/bin/' + name,
      launch(t, token) {
        if (t.mode === 'new') newTargets.push(t)
        else targets.push(t)
        tokens.push(token)
      }
    })
  )
  async function request(method: string, path: string, data?: unknown, allowed = true, hostname = host) {
    const raw = data === undefined ? '' : JSON.stringify(data)
    const [client, peer] = duplexPair()
    app.emit('connection', peer)
    const result = text(client)
    client.write(
      method +
        ' ' +
        path +
        ' HTTP/1.0\r\nHost: ' +
        hostname +
        '\r\nConnection: close\r\n' +
        (allowed ? 'Origin: ' + origin + '\r\nX-Sheshions: 1\r\n' : '') +
        'Content-Length: ' +
        Buffer.byteLength(raw) +
        '\r\n\r\n' +
        raw
    )
    const response = await result
    const offset = response.indexOf('\r\n\r\n')
    return { status: Number(response.split(' ')[1]), value: JSON.parse(response.slice(offset + 4)) }
  }
  return { session, rows, targets, newTargets, tokens, guards, request, remembered }
}

test('Delete requires a current confirmation for the exact provider and session', async (t) => {
  const f = setup(undefined, true, false)
  const ro = setup(undefined, false, false)
  t.after(() => {
    f.guards.db.close()
    ro.guards.db.close()
  })
  const list = await f.request('GET', '/api/tree')
  const readOnly = await ro.request('GET', '/api/tree')
  assert.equal(list.value.canDelete, true)
  assert.equal(readOnly.value.canDelete, false)
  assert.equal(readOnly.value.sessions[0].deleteRevision, undefined)
  const input = { provider: 'claude', id, confirm: true, revision: list.value.sessions[0].deleteRevision }
  const remove = (data: object) => f.request('POST', '/api/delete', data)
  assert.equal((await ro.request('POST', '/api/delete', input)).status, 403)
  // The scope request is part of Delete, so it is refused the same way.
  const scope = { provider: 'claude', id }
  assert.equal((await ro.request('POST', '/api/delete-scope', scope)).status, 403)
  assert.equal((await f.request('POST', '/api/delete-scope', scope, false)).status, 403)
  // A Claude session's scope is the session alone, and its revision is the one the list shows.
  const named = await f.request('POST', '/api/delete-scope', scope)
  assert.deepEqual([named.status, named.value.members, named.value.revision], [200, [], input.revision])
  assert.equal((await f.request('POST', '/api/delete', input, false)).status, 403)
  assert.equal((await f.request('POST', '/api/delete', input, true, 'localhost')).status, 403)
  assert.equal((await remove({ ...input, confirm: false })).status, 400)
  assert.equal((await remove({ ...input, revision: undefined })).status, 400)
  assert.equal((await remove({ ...input, provider: 'codex' })).status, 409)
  f.session.transcriptPath = '/different/bucket/' + id + '.jsonl'
  assert.equal((await remove(input)).status, 409)
  const [current] = (await f.request('GET', '/api/tree')).value.sessions
  assert.equal(current.transcriptPath, undefined)
  assert.equal(
    (await remove({ ...input, revision: current.deleteRevision, transcriptPath: '/ignored' })).status,
    200
  )
  assert.equal((await remove(input)).status, 404)
  assert.deepEqual(
    f.rows.map((s) => s.provider),
    ['codex']
  )
})

test('Delete rechecks activity and reserves a parent while its fork starts', async (t) => {
  const f = setup()
  t.after(() => f.guards.db.close())
  for (const row of (await f.request('GET', '/api/tree')).value.sessions) {
    const remove = () =>
      f.request('POST', '/api/delete', {
        provider: row.provider,
        id,
        confirm: true,
        revision: row.deleteRevision
      })
    for (const presence of ['unknown', 'running'] as const) {
      f.guards.observe.presence = () => presence
      f.guards.observe.codexPresence = () => presence
      assert.equal((await remove()).status, 409)
    }
    f.guards.observe.presence = () => 'absent'
    f.guards.observe.codexPresence = () => 'absent'
    const requestId = row.provider === 'claude' ? id : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    assert.equal(
      (
        await f.request('POST', '/api/fork', {
          provider: row.provider,
          parentId: id,
          directory: tmpdir(),
          requestId
        })
      ).status,
      202
    )
    assert.match((await remove()).value.error, /fork is starting/)
    assert.equal((await f.request('POST', '/api/open', { provider: row.provider, id })).status, 200)
    assert.match((await remove()).value.error, /launch reservation/)
  }
  assert.equal(f.rows.length, 2)
})

test('a pending Delete excludes conflicting actions and releases the session after a provider failure', async (t) => {
  let startDelete!: () => void
  let finishDelete!: () => void
  const entered = new Promise<void>((resolve) => {
    startDelete = resolve
  })
  const finish = new Promise<void>((resolve) => {
    finishDelete = resolve
  })
  let calls = 0
  const f = setup(undefined, true, true, async () => {
    if (++calls === 1) {
      startDelete()
      await finish
      throw Error('Provider unavailable')
    }
  })
  t.after(() => f.guards.db.close())
  const input = { provider: 'codex', id }
  const revision = (await f.request('GET', '/api/tree')).value.sessions[1].deleteRevision
  const remove = () => f.request('POST', '/api/delete', { ...input, confirm: true, revision })
  const first = remove()
  await entered
  try {
    const results = await f.request('POST', '/api/search', { query: 'private' })
    assert.deepEqual(
      results.value.hits.map((h: { key: string }) => h.key),
      ['claude/' + id]
    )
    assert.equal((await remove()).status, 409)
    assert.equal((await f.request('POST', '/api/open', input)).status, 409)
    assert.equal((await f.request('POST', '/api/alias', { ...input, alias: 'Changing' })).status, 409)
    assert.equal(
      (
        await f.request('POST', '/api/fork', {
          provider: 'codex',
          parentId: id,
          requestId: id,
          directory: tmpdir()
        })
      ).status,
      409
    )
  } finally {
    finishDelete()
  }
  assert.match((await first).value.error, /Provider unavailable/)
  assert.equal((await remove()).status, 200)
  assert.equal(calls, 2)
})

test('Delete reports success only when the selected session reads back as removed', async (t) => {
  let next: DeletionResult = 'present'
  const f = setup(undefined, true, true, async () => next)
  t.after(() => f.guards.db.close())
  async function remove(provider: string) {
    const listed = (await f.request('GET', '/api/tree')).value.sessions
    const { deleteRevision } = listed.find((s: Session) => s.provider === provider)
    const response = await f.request('POST', '/api/delete', {
      provider,
      id,
      confirm: true,
      revision: deleteRevision
    })
    return [response.status, response.value]
  }
  assert.deepEqual(await remove('codex'), [
    400,
    { error: 'Codex did not delete the session.', results: { [id]: 'present' } }
  ])
  next = 'unknown'
  assert.deepEqual(await remove('codex'), [
    400,
    {
      error: 'Could not confirm that Codex deleted the session. Refresh the list.',
      results: { [id]: 'unknown' }
    }
  ])
  next = 'removed'
  assert.deepEqual(await remove('claude'), [200, { deleted: true, results: { [id]: 'removed' } }])
})

test('a directory resolves to its repository root, and to itself outside a repository', () => {
  const home = mkdtempSync(join(tmpdir(), 'sheshions-roots-'))
  try {
    const repo = join(home, 'src', 'new-repo')
    mkdirSync(join(repo, 'web'), { recursive: true })
    mkdirSync(join(home, 'notes'))
    execFileSync('git', ['init', '-q', repo])
    assert.deepEqual(projectRoot(join(repo, 'web')), { root: repo, verified: true })
    assert.deepEqual(projectRoot(repo), { root: repo, verified: true })
    // A plain directory is its own project, even inside another listed project.
    assert.deepEqual(projectRoot(join(home, 'notes')), { root: join(home, 'notes'), verified: true })
    assert.equal(projectRoot(join(home, 'missing')).verified, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('New coalesces repeated submissions and waits for provider records before listing sessions', async () => {
  const f = setup()
  const directory = mkdtempSync(join(tmpdir(), 'sheshions ; project '))
  const send = (input: object) => f.request('POST', '/api/new', input)
  try {
    for (const [i, provider] of (['claude', 'codex'] as const).entries()) {
      const requestId = i ? 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' : id
      const input = { provider, directory, requestId, cli: '/fake', sessionId: id }
      const before = (await f.request('GET', '/api/tree')).value.sessions.length
      const [first, replay] = await Promise.all([send(input), send(input)])
      assert.deepEqual(first.value, replay.value)
      assert.equal(first.value.state, 'pending')
      assert.equal(f.newTargets.length, i + 1)
      assert.equal(f.newTargets[i].cwd, directory)
      assert.equal(f.newTargets[i].cli, '/usr/bin/' + provider)
      // The fixture lists the parent directory as a project. The new directory is not in its repository,
      // so the tab shows the new directory's own name, as the next scan will.
      assert.equal(f.newTargets[i].folder, basename(directory))
      assert.equal(f.newTargets[i].title, provider === 'claude' ? 'Claude' : 'Codex')
      if (provider === 'claude') {
        assert.match(first.value.sessionId, uuid)
        assert.notEqual(first.value.sessionId, id)
      } else assert.equal(first.value.sessionId, undefined)
      assert.equal((await f.request('GET', '/api/tree')).value.sessions.length, before)
      assert.equal((await send({ ...input, directory: '/' })).status, 409)
      const owner = { pid: 11, start: '1', boot: 'fixture' }
      const claim = { token: f.tokens[i], claim: 'claim', owner }
      assert.ok(f.guards.report({ ...claim, event: 'claim' }).granted)
      f.guards.report({ ...claim, event: 'started', child: { ...owner, pid: 12 }, direct: true })
      assert.equal((await send(input)).value.state, 'started')
      assert.equal(f.newTargets.length, i + 1)
      f.rows.push({
        ...f.session,
        provider,
        id: first.value.sessionId ?? 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        project: directory,
        cwd: directory
      })
      assert.equal((await f.request('GET', '/api/tree')).value.sessions.length, before + 1)
      if (provider === 'claude')
        assert.equal(
          (await f.request('POST', '/api/open', { provider, id: first.value.sessionId })).status,
          409
        )
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
    f.guards.db.close()
  }
})

test('a failed tab is reported on replay and an intentional second New can start', async () => {
  const f = setup()
  const input = { provider: 'codex', directory: tmpdir(), requestId: id }
  try {
    await f.request('POST', '/api/new', input)
    f.guards.launchFailed(f.tokens[0], 'Windows Terminal could not start the tab')
    const replay = await f.request('POST', '/api/new', input)
    assert.equal(replay.value.state, 'ended')
    assert.match(replay.value.error, /could not start/)
    assert.equal(f.newTargets.length, 1)
    await f.request('POST', '/api/new', { ...input, requestId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })
    assert.equal(f.newTargets.length, 2)
  } finally {
    f.guards.db.close()
  }
})

test('New preserves a native name on retries and rejects reusing the request for a different name', async () => {
  const f = setup()
  try {
    const name = '-Release café; Q4'
    for (const [i, provider] of (['claude', 'codex'] as const).entries()) {
      const input = {
        provider,
        directory: tmpdir(),
        requestId: i ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : id
      }
      const send = (value: unknown) => f.request('POST', '/api/new', { ...input, name: value })
      for (const invalid of [null, 123, 'one\ntwo', 'x'.repeat(aliasMaxLength + 1)])
        assert.equal((await send(invalid)).status, 400)
      assert.equal((await send(' ' + name + ' ')).status, 202)
      assert.equal((await send(name)).value.name, name)
      assert.equal((await send('Another name')).status, 409)
      assert.equal(f.newTargets[i].title, name)
      assert.equal(f.newTargets[i].name, name)
    }
    assert.equal(f.tokens.length, 2)
  } finally {
    f.guards.db.close()
  }
})

test('Fork targets a selected parent, coalesces repeated requests and only reserves the child', async () => {
  const f = setup()
  const ro = setup(undefined, false, false)
  const requestId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const input = { provider: 'claude', parentId: id, directory: tmpdir(), requestId }
  const post = (body: unknown) => f.request('POST', '/api/fork', body)
  try {
    f.session.transcriptPath = '/private/parent.jsonl'
    for (const [changes, status] of [
      [{ parentId: id + '/' }, 400],
      [{ parentId: requestId }, 404],
      [{ directory: 'relative' }, 400],
      [{ name: 'a\nb' }, 400]
    ] as const)
      assert.equal((await post({ ...input, ...changes })).status, status)
    assert.equal((await ro.request('POST', '/api/fork', input)).status, 409)
    assert.equal((await f.request('POST', '/api/fork', input, false)).status, 403)
    assert.equal(f.tokens.length, 0)
    f.guards.observe.presence = (sid) => (sid === id ? 'running' : 'absent')
    const [created, replay] = await Promise.all([post({ ...input, transcriptPath: '/wrong' }), post(input)])
    assert.equal(created.status, 202)
    assert.deepEqual(created.value, replay.value)
    assert.equal(f.tokens.length, 1)
    assert.notEqual(created.value.sessionId, id)
    assert.deepEqual(f.newTargets[0].fork, { parentId: id, transcriptPath: '/private/parent.jsonl' })
    assert.ok(!JSON.stringify(created.value).includes('/private'))
    assert.equal((await f.request('POST', '/api/new', input)).status, 409)
    assert.equal((await post({ ...input, parentId: requestId })).status, 409)
    assert.equal((await f.request('POST', '/api/open', { provider: 'claude', id })).status, 409)
    const claim = {
      token: f.tokens[0],
      owner: { pid: 1, boot: 'fixture', start: '1' },
      claim: 'owner',
      event: 'claim' as const
    }
    assert.ok(f.guards.report(claim).granted)
    assert.equal(f.guards.report({ ...claim, claim: 'other' }).granted, false)
    assert.equal(
      f.guards.status({ ...f.newTargets[0], mode: 'resume', sessionId: created.value.sessionId }).state,
      'claimed'
    )
  } finally {
    ro.guards.db.close()
    f.guards.db.close()
  }
})

test('New validates origin, provider, request ID, launch availability and the existing directory', async () => {
  const f = setup()
  const ro = setup(undefined, false, false)
  const input = { provider: 'claude', requestId: id, directory: tmpdir() }
  try {
    for (const change of [
      { provider: 'other' },
      { requestId: 1 },
      { directory: 'relative' },
      { directory: join(tmpdir(), id + '-missing') }
    ])
      assert.equal((await f.request('POST', '/api/new', { ...input, ...change })).status, 400)
    assert.equal((await f.request('POST', '/api/new', input, false)).status, 403)
    assert.equal((await f.request('POST', '/api/new', input, true, 'bad.example')).status, 403)
    assert.equal((await ro.request('POST', '/api/new', input)).status, 409)
    assert.equal(f.tokens.length + ro.tokens.length, 0)
  } finally {
    f.guards.db.close()
    ro.guards.db.close()
  }
})

test('either running provider can be renamed locally and its next Open uses the saved alias', async () => {
  let running = true
  const presence = () => (running ? ('running' as const) : ('absent' as const))
  const f = setup({
    boot: 'fixture',
    alive: () => true,
    registered: () => undefined,
    presence,
    codexPresence: presence,
    opencodePresence: presence
  })
  try {
    for (const provider of ['claude', 'codex']) {
      const session = { provider, id }
      const alias = provider + ' — notes; Δ'
      assert.equal((await f.request('POST', '/api/alias', { ...session, alias: '  ' + alias })).status, 200)
      assert.equal((await f.request('POST', '/api/open', session)).status, 409)
    }
    assert.equal(f.targets.length, 0)
    const list = await f.request('GET', '/api/tree')
    assert.deepEqual(
      list.value.sessions.map((s: Session) => [s.title, s.alias]),
      [
        ['Fixture', 'claude — notes; Δ'],
        ['Second provider', 'codex — notes; Δ']
      ]
    )
    running = false
    await f.request('POST', '/api/alias', { provider: 'codex', id, alias: ' ' })
    for (const provider of ['claude', 'codex'])
      assert.equal((await f.request('POST', '/api/open', { provider, id })).status, 200)
    assert.deepEqual(
      f.targets.map((t) => t.title),
      ['claude — notes; Δ', 'Second provider']
    )
  } finally {
    f.guards.db.close()
  }
})

test('alias writes validate the session, name, browser origin and read-only mode', async () => {
  const f = setup()
  const ro = setup(undefined, false)
  const input = { provider: 'claude', id, alias: 'new name' }
  try {
    for (const alias of [null, 123, 'one\ntwo', 'x'.repeat(aliasMaxLength + 1)]) {
      assert.equal((await f.request('POST', '/api/alias', { ...input, alias })).status, 400)
    }
    assert.equal((await f.request('POST', '/api/alias', input, false)).status, 403)
    assert.equal(
      (await f.request('POST', '/api/alias', { ...input, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }))
        .status,
      404
    )
    assert.equal((await ro.request('GET', '/api/tree')).value.canRename, false)
    assert.equal((await ro.request('POST', '/api/alias', input)).status, 403)
    assert.equal(f.session.alias, undefined)
    assert.equal(ro.session.alias, undefined)
  } finally {
    f.guards.db.close()
    ro.guards.db.close()
  }
})

test('the list and Open share provider-scoped IDs and server-resolved launch arguments', async () => {
  const f = setup()
  try {
    const tree = await f.request('GET', '/api/tree')
    assert.equal(tree.status, 200)
    assert.deepEqual(
      tree.value.sessions.map((s: Session) => s.provider),
      ['claude', 'codex']
    )
    const input = { provider: 'codex', id, cwd: '/client-supplied', cli: '/invalid' }
    const [first, second] = await Promise.all([
      f.request('POST', '/api/open', input),
      f.request('POST', '/api/open', input)
    ])
    assert.equal(first.status, 200)
    assert.equal(second.status, 200)
    assert.deepEqual(f.targets, [
      {
        provider: 'codex',
        sessionId: id,
        cwd: tmpdir(),
        title: 'Second provider',
        folder: basename(tmpdir()),
        cli: '/usr/bin/codex'
      }
    ])
    assert.equal(
      (await f.request('POST', '/api/open', { ...input, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })).status,
      404
    )
    assert.equal((await f.request('POST', '/api/open', input, false)).status, 403)
    assert.equal((await f.request('GET', '/api/tree', undefined, true, 'invalid.example')).status, 403)
  } finally {
    f.guards.db.close()
  }
})

test('a missing session directory requires confirmation of the exact existing project', async () => {
  const f = setup()
  try {
    f.session.cwd = join(tmpdir(), 'missing-sheshions-session-' + id)
    const input = { provider: 'claude', id }
    const prompt = await f.request('POST', '/api/open', input)
    assert.equal(prompt.status, 409)
    assert.equal(prompt.value.confirmDirectory, tmpdir())
    assert.equal((await f.request('POST', '/api/open', { ...input, confirmDirectory: '/' })).status, 409)
    assert.equal(f.targets.length, 0)
    assert.equal((await f.request('POST', '/api/open', { ...input, confirmDirectory: tmpdir() })).status, 200)
    assert.equal(f.targets[0].cwd, tmpdir())
  } finally {
    f.guards.db.close()
  }
})

test('Codex Open, Retry and shim claim check the current writer even with a stale session list', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sheshions-open-codex-'))
  const f = setup(observeSessions({ claude: home, codex: home }))
  const input = { provider: 'codex', id }
  const open = () => f.request('POST', '/api/open', input)
  const locks = join(home, 'thread-writer-locks')
  mkdirSync(locks)
  const lock = join(locks, id + '.lock')
  writeFileSync(lock, '')
  const fd = openSync(lock, 'r')
  const flock = (action: string) =>
    execFileSync('flock', [action, '--nonblock', '0'], { stdio: [fd, 'ignore', 'pipe'] })
  try {
    await f.request('GET', '/api/tree')
    flock('--exclusive')
    const blocked = await open()
    assert.equal(blocked.status, 409)
    assert.equal(blocked.value.error, 'Codex is already open')
    assert.equal(f.targets.length, 0)

    flock('--unlock')
    const pending = await open()
    assert.equal(pending.status, 200)
    flock('--exclusive')
    const retry = await f.request('POST', '/api/open', {
      ...input,
      action: 'retry',
      attemptId: pending.value.attemptId
    })
    assert.equal(retry.status, 409)
    assert.equal(f.targets.length, 1)
    const claim = {
      event: 'claim' as const,
      token: f.tokens[0],
      owner: identify(process.pid)!,
      claim: 'shim'
    }
    assert.equal(f.guards.report(claim).granted, false)
    assert.equal(f.guards.status(f.targets[0]).error, 'Codex is already open')

    flock('--unlock')
    rmSync(lock)
    symlinkSync(lock, lock)
    const unknown = await open()
    assert.equal(unknown.status, 409)
    assert.match(unknown.value.error, /lock could not be checked/)
    assert.equal(f.targets.length, 1)
    rmSync(lock)
    assert.equal((await open()).status, 200)
    assert.equal(f.targets.length, 2)
  } finally {
    closeSync(fd)
    f.guards.db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('recovery validates typed directories and resolves the Claude transcript entirely on the server', async () => {
  const f = setup()
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-recovery ; '))
  try {
    Object.assign(f.session, { cwd: null, project: null, transcriptPath: join(dir, id + '.jsonl') })
    const open = (extra: object) => f.request('POST', '/api/open', { provider: 'claude', id, ...extra })
    assert.equal((await open({})).value.chooseDirectory, true)
    const choice = {
      originalDirectory: null,
      replacementDirectory: dir,
      rememberDirectory: true,
      transcriptPath: '/forged'
    }
    for (const invalid of ['relative', join(dir, 'missing'), 123])
      assert.equal((await open({ ...choice, replacementDirectory: invalid })).status, 400)
    assert.equal((await open({ ...choice, originalDirectory: '/stale' })).status, 409)
    assert.equal(f.targets.length, 0)
    assert.equal(f.remembered.length, 0)
    assert.equal((await open(choice)).status, 200)
    assert.equal(f.targets[0].cwd, dir)
    assert.equal(f.targets[0].sessionId, id)
    assert.equal(f.targets[0].transcriptPath, f.session.transcriptPath)
    assert.deepEqual(f.remembered, [[f.session, dir]])
  } finally {
    f.guards.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('conversation search requires local POST headers, validates input and works read-only', async (t) => {
  const f = setup(undefined, false, false)
  t.after(() => f.guards.db.close())
  const post = (query: unknown) => f.request('POST', '/api/search', { query })
  assert.equal((await f.request('GET', '/api/search')).status, 404)
  assert.equal((await f.request('POST', '/api/search', { query: 'hello' }, false)).status, 403)
  for (const q of [undefined, 1, '  ', 'test\0', 'x'.repeat(201)]) assert.equal((await post(q)).status, 400)
  const response = await post('  is it here? ')
  assert.equal(response.status, 200)
  assert.equal(response.value.hits[0].match, 'is it here?')
  assert.equal(response.value.hits.length, 2)
})
