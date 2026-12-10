import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { uuid } from '../../../shared/model.ts'

export async function prepareThread(
  cli: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { name?: string; parentId?: string },
  reserve: (id: string) => Promise<void>
): Promise<string> {
  const app = spawn(cli, ['app-server', '--listen', 'stdio://'], {
    cwd,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore']
  })
  let failure: Error | undefined
  const closed = new Promise<number | null>((done) => app.once('close', done))
  app.on('error', (err) => {
    failure = err
  })
  app.stdin.on('error', (err) => {
    failure ??= err
  })
  const lines = createInterface({ input: app.stdout })
  const replies = lines[Symbol.asyncIterator]()
  const timeout = setTimeout(() => {
    failure = Error('Codex timed out while preparing the session.')
    app.stdin.destroy()
    // The npm CLI launches a native child that inherits the pipes and owns the writer lock.
    if (app.pid) {
      try {
        process.kill(-app.pid, 'SIGKILL')
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') failure = e as Error
      }
    }
    app.stdout.destroy()
    lines.close()
  }, 20_000)
  const send = (message: object) => app.stdin.write(JSON.stringify(message) + '\n')
  async function call(id: number, method: string, params: object) {
    send({ id, method, params })
    while (true) {
      const line = await replies.next()
      if (line.done) throw failure ?? Error('Codex disconnected during ' + method)
      const reply = JSON.parse(line.value)
      if (reply.id !== id) continue
      if (reply.error) throw Error('Codex ' + method + ': ' + reply.error.message)
      return reply.result
    }
  }
  let threadId: string
  let exitCode: number | null
  try {
    await call(1, 'initialize', { clientInfo: { name: 'sheshions', version: '1' } })
    send({ method: 'initialized' })
    const parent = options.parentId
    const result = parent
      ? await call(2, 'thread/fork', { threadId: parent, cwd, ephemeral: false })
      : await call(2, 'thread/start', { cwd, ephemeral: false })
    threadId = result?.thread?.id
    if (typeof threadId !== 'string' || !uuid.test(threadId) || threadId === parent)
      throw Error('Codex returned an invalid child thread ID.')
    if (parent && result.thread.forkedFromId && result.thread.forkedFromId !== parent)
      throw Error('Codex returned a fork of a different parent.')
    await reserve(threadId)
    if (options.name) await call(3, 'thread/name/set', { threadId, name: options.name })
  } finally {
    // Release the preparer's writer before the terminal resumes this thread.
    app.stdin.end()
    exitCode = await closed
    clearTimeout(timeout)
    lines.close()
  }
  if (exitCode !== 0 || failure) throw failure ?? Error('Codex did not finish preparing the session.')
  return threadId
}
