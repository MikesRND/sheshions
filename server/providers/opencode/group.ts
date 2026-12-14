import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

// After the parenthesized command name come the state, the parent PID and the process group.
export function processStat(pid: string) {
  const stat = readFileSync(join('/proc', pid, 'stat'), 'utf8')
  const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  return { state, group: Number(group) }
}

// Signal 0 finds a group while any member remains, but a member that exited stays in the group as a
// zombie until its parent collects it. Only a member that has not exited still needs stopping. The
// watchdog leaves itself out.
export function groupAlive(pgid: number, except?: number) {
  try {
    process.kill(-pgid, 0)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return false
  }
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === except) continue
      let member: ReturnType<typeof processStat>
      try {
        member = processStat(pid)
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ESRCH') continue // The process exited.
        return true // A process this cannot read may be a live member.
      }
      if (member.group === pgid && member.state !== 'Z' && member.state !== 'X') return true
    }
    return false
  } catch {
    return true // Without /proc, signal 0 is the only evidence.
  }
}
