import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Presence } from '../../../shared/model.ts'

export type ProcessId = { pid: number; start: string; boot: string }
export const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
export type SessionPresence = 'running' | 'unknown' | 'absent'

function currentPidDomain() {
  try {
    const machine = readFileSync('/etc/machine-id', 'utf8').trim()
    if (machine) return 'linux:' + machine + ':' + readlinkSync('/proc/self/ns/pid')
  } catch {
    /* Domain-tagged registrations remain unverifiable without a local domain. */
  }
}
const localDomain = currentPidDomain()
const linuxDomain = /^linux:([^:]+):pid:\[\d+\]$/
const localMachine = linuxDomain.exec(localDomain ?? '')?.[1]

function currentBootTimeMs() {
  try {
    const match = /^btime\s+(\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))
    if (match) return Number(match[1]) * 1000
  } catch {
    /* Keep foreign registrations unknown when boot time is unavailable. */
  }
}
const bootTimeMs = currentBootTimeMs()

export function identify(pid: number): ProcessId | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    if (['X', 'Z'].includes(fields[0])) return null
    return { pid, start: fields[19], boot: bootId }
  } catch (e) {
    if (['ENOENT', 'ESRCH'].includes((e as NodeJS.ErrnoException).code ?? '')) return null
    throw e
  }
}

export function isAlive(identity: ProcessId) {
  const current = identify(identity.pid)
  return current?.boot === identity.boot && current.start === identity.start
}

type Registration = {
  sessionId: string
  procStart?: string | number
  pidDomain?: string
  startedAt?: number
  updatedAt?: number
}

function fromPreviousBoot(row: Registration, modified: number) {
  if (
    !bootTimeMs ||
    !localMachine ||
    row.pidDomain === localDomain ||
    typeof row.pidDomain !== 'string' ||
    linuxDomain.exec(row.pidDomain)?.[1] !== localMachine
  )
    return false

  // Claude writes 13-digit epoch milliseconds. A shorter Unix-seconds value is ambiguous here.
  for (const time of [row.startedAt, row.updatedAt]) {
    if (time === undefined) continue
    if (!Number.isSafeInteger(time) || time < 1e12 || time >= bootTimeMs) return false
  }
  return modified > 0 && modified < bootTimeMs
}

function readRegistration(home: string, pid: number): (Registration & { modifiedAt: number }) | undefined {
  let fd: number | undefined
  try {
    fd = openSync(join(home, 'sessions', pid + '.json'), 'r')
    const row = JSON.parse(readFileSync(fd, 'utf8'))
    if (row?.pid !== pid || typeof row.sessionId !== 'string') return
    const modifiedAt = fstatSync(fd).mtimeMs
    if (!fromPreviousBoot(row, modifiedAt)) return { ...row, modifiedAt }
  } catch (e) {
    if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function registeredSession(home: string, identity: ProcessId): string | undefined {
  const row = readRegistration(home, identity.pid)
  if (
    row &&
    (!row.pidDomain || row.pidDomain === localDomain) &&
    String(row.procStart) === identity.start &&
    isAlive(identity)
  )
    return row.sessionId
}

export function registrations(home: string, only?: string): Map<string, Presence> {
  const index = new Map<string, Presence>()
  let names: string[]
  try {
    names = readdirSync(join(home, 'sessions')).sort()
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return index
    throw e
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    const pid = Number.parseInt(name)
    const row = readRegistration(home, pid)
    if (!row || (only && row.sessionId !== only)) continue
    const entry = index.get(row.sessionId) ?? { state: 'unknown', evidence: [] }
    if (row.pidDomain && row.pidDomain !== localDomain) {
      const machine = linuxDomain.exec(row.pidDomain)?.[1]
      const scope =
        machine && localMachine
          ? machine === localMachine
            ? 'another process namespace'
            : 'another machine'
          : 'an unverified process namespace'
      entry.evidence.push({ path: join(home, 'sessions', name), modifiedAt: row.modifiedAt, scope })
    } else {
      const identity = identify(pid)
      if (!identity || identity.start !== String(row.procStart)) continue
      entry.state = 'running'
    }
    index.set(row.sessionId, entry)
  }
  return index
}

export function sessionPresence(home: string, id: string): SessionPresence {
  return registrations(home, id).get(id)?.state ?? 'absent'
}
