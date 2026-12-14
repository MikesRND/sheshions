import { setTimeout as delay } from 'node:timers/promises'
import { groupAlive, processStat } from './group.ts'

// The watchdog of an opencode preparation server. It runs in the server's process group, and its input is a
// pipe whose other end only the shim holds. That pipe closes when the shim has finished with the server or
// has exited for any reason, such as a closed tab. The watchdog then stops the group: SIGTERM, then SIGKILL
// for whatever remains after five seconds. It ignores that SIGTERM itself, so it keeps escalating after a
// shim that exits during the grace period.
process.on('SIGTERM', () => {})
const group = processStat('self').group
// PID 0 is this process's own group.
const signal = (name: NodeJS.Signals) => {
  try {
    process.kill(0, name)
  } catch {
    /* the group is gone */
  }
}
process.stdin.on('error', () => {})
process.stdin.once('close', async () => {
  signal('SIGTERM')
  const limit = Date.now() + 5000
  while (groupAlive(group, process.pid) && Date.now() < limit) await delay(20)
  if (groupAlive(group, process.pid)) signal('SIGKILL')
  process.exit()
})
process.stdin.resume()
