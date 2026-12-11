import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { runShim, targetForShim, terminalArgs } from '../server/launcher.ts'
import type { NewTarget, ShimRequest, Target } from '../server/launches.ts'
import { Launches, observeSessions } from '../server/launches.ts'

function setup(recovery = false) {
  const dir = mkdtempSync(join(tmpdir(), 'sheshions-shim-'))
  const target: Target = {
    provider: 'claude',
    sessionId: 'fixture',
    cwd: dir,
    cli: join(dir, 'cli'),
    title: 'fixture',
    transcriptPath: recovery ? join(dir, 'prior project ; data', 'fixture.jsonl') : undefined
  }
  const store = new Launches(':memory:', observeSessions({ claude: dir }))
  const token = store.request(target).token!
  const reports: ShimRequest[] = []
  async function transport(_socket: string, req: ShimRequest) {
    reports.push(req)
    const result = store.report(req)
    return { granted: result.granted, target: result.target && targetForShim(result.target) }
  }
  function close() {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { target, store, token, reports, transport, close }
}

test('runShim retries lost claim and start replies once and spawns one CLI in the requested directory', async () => {
  const f = setup()
  try {
    writeFileSync(f.target.cli, '#!/bin/sh\nprintf "%s\\n" "$@" >> ran\nsleep 0.1\n', { mode: 0o700 })
    const dropReply = new Set(['claim', 'started'])
    await runShim('', f.token, async (socket, req) => {
      const reply = await f.transport(socket, req)
      if (dropReply.delete(req.event)) throw Error('lost reply')
      return reply
    })
    assert.equal(readFileSync(join(f.target.cwd, 'ran'), 'utf8'), '--resume\nfixture\n')
    assert.deepEqual(
      f.reports.map((r) => r.event),
      ['claim', 'claim', 'started', 'started', 'exit']
    )
    const [claim, replay, start, retry, exit] = f.reports
    assert.deepEqual(claim, replay)
    assert.deepEqual(start, retry)
    assert.ok(start.child)
    assert.deepEqual(start.child, exit.child)
    assert.equal(start.direct, exit.direct)
  } finally {
    f.close()
  }
})

test('runShim reports a missing CLI as a spawn failure and releases its reservation', async () => {
  const f = setup()
  try {
    await assert.rejects(runShim('', f.token, f.transport), { code: 'ENOENT' })
    assert.deepEqual(
      f.reports.map((r) => r.event),
      ['claim', 'failed']
    )
    assert.equal(f.store.status(f.target).state, 'ended')
    assert.ok(f.store.request(f.target).token)
  } finally {
    f.close()
  }
})

test('runShim exits before launch when the server is unreachable', async () => {
  const f = setup()
  try {
    await assert.rejects(runShim(join(f.target.cwd, 'missing.sock'), f.token), /unreachable/)
    assert.equal(f.store.status(f.target).state, 'pending')
  } finally {
    f.close()
  }
})

test('the recovery shim passes Claude one literal transcript path in the confirmed directory', async () => {
  const f = setup(true)
  try {
    writeFileSync(f.target.cli, '#!/bin/sh\npwd > ran\nprintf "%s\\n" "$#" "$@" >> ran\n', { mode: 0o700 })
    await runShim('', f.token, f.transport)
    assert.deepEqual(readFileSync(join(f.target.cwd, 'ran'), 'utf8').trimEnd().split('\n'), [
      f.target.cwd,
      '2',
      '--resume',
      f.target.transcriptPath
    ])
  } finally {
    f.close()
  }
})

test('terminal tabs prefix the dashboard project folder and keep the session ID suffix', () => {
  const token = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const base: Target = {
    provider: 'claude',
    sessionId: '0498368a-93ff-4abf-a80d-ef6aa9a2ea3b',
    cwd: '/home/user/sheshions/web',
    cli: '/usr/bin/claude',
    title: 'Review: plan; v2'
  }
  const title = (change: Partial<Target>) =>
    terminalArgs({ ...base, ...change }, token, 'Ubuntu', '/usr/bin/node', '/opt/sheshions/main.ts')[4]
  // A session in a subdirectory uses its dashboard project, not the directory it runs in.
  assert.equal(title({ folder: 'sheshions' }), 'sheshions:Review plan v2 a9a2ea3b')
  // A launch without a recorded project falls back to the working directory's name.
  assert.equal(title({}), 'web:Review plan v2 a9a2ea3b')
  assert.equal(title({ cwd: '/' }), 'Review plan v2 a9a2ea3b')
  assert.equal(title({ folder: '-my:repo; x', title: ' ; ' }), 'my repo x:claude a9a2ea3b')
  assert.equal(
    title({ folder: 'f'.repeat(40), title: 't'.repeat(80) }),
    'f'.repeat(24) + ':' + 't'.repeat(64) + ' a9a2ea3b'
  )
})

test('new sessions spawn the fresh CLI once in the selected directory and preserve request identity across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'new ; with spaces '))
  const path = join(dir, 'app.sqlite')
  const cli = join(dir, 'cli')
  const file = join(dir, 'calls')
  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const observe = observeSessions({ claude: dir, codex: dir })
  observe.codexPresence = () => {
    throw Error('A fresh Codex session has no known thread ID')
  }
  let store = new Launches(path, observe)
  try {
    writeFileSync(cli, '#!/bin/sh\npwd >> calls\nprintf "%s\\n" "$@" >> calls\n', { mode: 0o700 })
    for (const provider of ['claude', 'codex'] as const) {
      const requestId =
        provider === 'claude'
          ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
          : 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
      const target: NewTarget = {
        mode: 'new',
        cwd: dir,
        cli,
        title: 'project ; title',
        requestId,
        ...(provider === 'claude' ? { provider, sessionId } : { provider })
      }
      const token = store.newSession(target)
      const args = terminalArgs(target, token, 'Ubuntu', '/usr/bin/node', '/opt/sheshions/main.ts')
      assert.ok(args.every((arg) => !arg.includes(';') && !arg.includes(dir)))
      const suffix = (provider === 'claude' ? sessionId : requestId).slice(-8)
      assert.equal(args[4], 'new with spaces ' + basename(dir).slice(-6) + ':project title ' + suffix)
      const transport = async (_socket: string, req: ShimRequest) => {
        const reply = store.report(req)
        return { granted: reply.granted, target: reply.target && targetForShim(reply.target) }
      }
      await runShim('', token, transport)
      await assert.rejects(runShim('', token, transport), /refused/)
      store.db.close()
      store = new Launches(path, observe)
      assert.equal(store.newSessionStatus(requestId)?.sessionId, target.sessionId)
      assert.notEqual(store.newSessionStatus(requestId)?.state, 'pending')
    }
    assert.deepEqual(readFileSync(file, 'utf8').trimEnd().split('\n'), [
      dir,
      '--session-id',
      sessionId,
      dir,
      '-C',
      dir
    ])
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a named Claude session passes its literal name privately as one CLI option', async () => {
  const f = setup()
  try {
    const requestId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const name = '-Release café; "Q4"'
    const target: NewTarget = {
      ...f.target,
      mode: 'new',
      provider: 'claude',
      sessionId: requestId,
      requestId,
      name,
      title: name
    }
    const token = f.store.newSession(target)
    const args = terminalArgs(target, token, 'Ubuntu', '/usr/bin/node', '/opt/sheshions/main.ts')
    assert.equal(args[4], basename(target.cwd) + ':Release caf Q4 aaaaaaaa')
    writeFileSync(target.cli, '#!/bin/sh\nprintf "%s\\n" "$@" > named\n', { mode: 0o700 })
    await runShim('', token, f.transport)
    assert.deepEqual(readFileSync(join(target.cwd, 'named'), 'utf8').trimEnd().split('\n'), [
      '--session-id',
      requestId,
      '--name=' + name
    ])
  } finally {
    f.close()
  }
})

test('Claude forks the indexed transcript into the reserved child ID in the selected checkout', async () => {
  const f = setup(true)
  try {
    const child = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const parent = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const target: NewTarget = {
      ...f.target,
      mode: 'new',
      provider: 'claude',
      requestId: child,
      sessionId: child,
      fork: { parentId: parent, transcriptPath: f.target.transcriptPath },
      name: 'Fork ; 1'
    }
    writeFileSync(target.cli, '#!/bin/sh\npwd > fork\nprintf "%s\\n" "$@" >> fork\n', { mode: 0o700 })
    const token = f.store.newSession(target)
    await runShim('', token, f.transport)
    await assert.rejects(runShim('', token, f.transport), /refused/)
    assert.deepEqual(readFileSync(join(target.cwd, 'fork'), 'utf8').trimEnd().split('\n'), [
      target.cwd,
      '--session-id',
      child,
      '--resume',
      f.target.transcriptPath,
      '--fork-session',
      '--name=Fork ; 1'
    ])
  } finally {
    f.close()
  }
})

test('Codex reserves and names the exact new thread, releases its writer, and only resumes after a successful handoff', async () => {
  const id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const requestId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const name = 'Release café; "Q4"'
  const parent = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  for (const outcome of [
    'success',
    'name rejected',
    'another writer',
    'named fork',
    'unnamed fork',
    'parent returned'
  ]) {
    const f = setup()
    try {
      const fork = ['named fork', 'unnamed fork', 'parent returned'].includes(outcome)
      const target: NewTarget = {
        mode: 'new',
        provider: 'codex',
        cwd: f.target.cwd,
        cli: f.target.cli,
        requestId,
        name: outcome === 'unnamed fork' ? undefined : name,
        fork: fork ? { parentId: parent } : undefined,
        title: name
      }
      const token = f.store.newSession(target)
      const log = join(target.cwd, 'named.log')
      writeFileSync(
        target.cli,
        `#!/usr/bin/env node
const fs = require('node:fs')
const record = event => fs.appendFileSync('named.log', JSON.stringify(event) + '\\n')
const args = process.argv.slice(2)
if (args[0] === 'app-server') {
  process.on('exit', () => record('closed'))
  const input = fs.createReadStream(null, {fd:0})
  require('node:readline').createInterface({input}).on('line', line => {
    const req = JSON.parse(line)
    if (!req.id) return
    record(req.method)
    if (req.method === 'thread/fork') record(req.params)
    if (req.method === 'thread/name/set') record(req.params)
    const error = req.method === 'thread/name/set' && ${JSON.stringify(outcome)} === 'name rejected'
    const result = ['thread/start','thread/fork'].includes(req.method) ? {thread:{id:${JSON.stringify(outcome === 'parent returned' ? parent : id)}}} : {}
    const response = error ? {id:req.id, error:{message:'name rejected'}} : {id:req.id, result}
    fs.writeSync(1, JSON.stringify(response) + '\\n')
  })
} else record(args)
`,
        { mode: 0o700 }
      )
      let bound = false
      f.store.observe.codexPresence = () => (bound && outcome === 'another writer' ? 'running' : 'absent')
      const launch = runShim('', token, async (socket, req) => {
        const reply = await f.transport(socket, req)
        if (req.event === 'bind' && !bound) {
          assert.equal(req.sessionId, id)
          assert.equal(reply.granted, true)
          assert.equal(f.store.status({ ...f.target, provider: 'codex', sessionId: id }).state, 'claimed')
          assert.deepEqual(f.store.report({ ...req, sessionId: requestId }), { granted: false })
          bound = true
          assert.ok(f.store.report({ ...req, event: 'claim' }).granted)
          throw Error('lost binding acknowledgement')
        }
        return reply
      })
      const success = ['success', 'named fork', 'unnamed fork'].includes(outcome)
      if (success) await launch
      else
        await assert.rejects(
          launch,
          outcome === 'parent returned'
            ? /invalid child/
            : outcome === 'name rejected'
              ? /name rejected/
              : /could not be opened/
        )
      const events = readFileSync(log, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      const expected: unknown[] = ['initialize', fork ? 'thread/fork' : 'thread/start']
      if (fork) expected.push({ threadId: parent, cwd: target.cwd, ephemeral: false })
      if (target.name && outcome !== 'parent returned')
        expected.push('thread/name/set', { threadId: id, name })
      expected.push('closed')
      if (success) expected.push(['resume', id, '-C', target.cwd])
      assert.deepEqual(events, expected)
      assert.equal(
        f.store.newSessionStatus(requestId)?.sessionId,
        outcome === 'parent returned' ? undefined : id
      )
      assert.equal(f.reports.filter((r) => r.event === 'bind').length, outcome === 'parent returned' ? 0 : 2)
      await assert.rejects(runShim('', token, f.transport), /refused/)
    } finally {
      f.close()
    }
  }
})
