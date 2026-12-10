import { once } from 'node:events'
import { lstat, unlink } from 'node:fs/promises'
import type { IncomingMessage, Server } from 'node:http'
import { createConnection } from 'node:net'

export async function body(req: IncomingMessage) {
  req.setEncoding('utf8')
  let data = ''
  for await (const chunk of req) {
    data += chunk
    if (data.length > 8192) throw new Error('Request too large')
  }
  return JSON.parse(data || '{}')
}

export async function listenPrivate(server: Server, socket: string) {
  try {
    const before = await lstat(socket)
    if (!before.isSocket()) throw new Error('The shim path is occupied by a different file')
    const probe = createConnection(socket)
    try {
      await once(probe, 'connect')
      throw new Error('Sheshions already has a running shim server')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw e
    } finally {
      probe.destroy()
    }
    const after = await lstat(socket)
    if (after.ino !== before.ino || after.dev !== before.dev)
      throw new Error('Another shim server is starting')
    await unlink(socket)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  server.listen(socket)
  await once(server, 'listening')
}
