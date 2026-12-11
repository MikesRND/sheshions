import { readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { opencodeId } from '../../../shared/model.ts'

export type OpencodePresence = 'running' | 'absent' | 'unknown'

// The TUI, run and attach commands name an existing session with -s or --session.
export function sessionArgument(argv: string[]): string | undefined {
  let session: string | undefined
  let fork = false
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') break
    if (arg === '--fork' || arg === '--fork=true') fork = true
    else if (arg === '-s' || arg === '--session') session = argv[++i]
    else if (arg.startsWith('--session=')) session = arg.slice(10)
    else if (arg.startsWith('-s=')) session = arg.slice(3)
  }
  // A fork writes to a new session and only reads the one it names.
  return !fork && session && opencodeId.test(session) ? session : undefined
}

function isOpencode(proc: string, pid: string, program: string) {
  if (basename(program) === 'opencode') return true
  try {
    return basename(readlinkSync(join(proc, pid, 'exe'))).replace(/ \(deleted\)$/, '') === 'opencode'
  } catch {
    return false
  }
}

// opencode keeps no per-session lock. A session chosen inside a running TUI is not visible here,
// and neither is a process in another PID namespace.
export function runningSessions(proc = '/proc'): Set<string> {
  const running = new Set<string>()
  for (const pid of readdirSync(proc)) {
    if (!/^\d+$/.test(pid)) continue
    let argv: string[]
    try {
      argv = readFileSync(join(proc, pid, 'cmdline'), 'utf8').split('\0')
    } catch {
      continue // The process exited or belongs to a hidden user.
    }
    const session = sessionArgument(argv)
    if (session && isOpencode(proc, pid, argv[0])) running.add(session)
  }
  return running
}

export function opencodePresence(id: string, proc?: string): OpencodePresence {
  try {
    return runningSessions(proc).has(id) ? 'running' : 'absent'
  } catch {
    return 'unknown'
  }
}
