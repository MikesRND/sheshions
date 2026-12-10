import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
      assert.match(args[4], /^project title [a-c]{8}$/)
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
