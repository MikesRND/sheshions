import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { Presence, Provider } from '../shared/model.ts'
import {
  type Adapter,
  type Attempt,
  decode,
  encode,
  type Facts,
  type LaunchEvent,
  live,
  phase,
  type ShimRequest,
  step
} from './launch-machine.ts'
import type { ProcessId, SessionPresence } from './providers/claude/live.ts'
import { bootId, isAlive, registeredSession, registrations } from './providers/claude/live.ts'
import { visibleWriter, writerHoldsLock } from './providers/codex/live.ts'
import { opencodePresence } from './providers/opencode/live.ts'

type Destination = {
  provider: Provider
  cwd: string
  cli: string
  title: string
  // The dashboard project's folder name, shown before the title in the terminal tab.
  folder?: string
}
export type Target = Destination & {
  mode?: 'resume'
  sessionId: string
  transcriptPath?: string
}
export type NewTarget = Destination & {
  mode: 'new'
  requestId: string
  name?: string
  fork?: { parentId: string; transcriptPath?: string }
} & (
    | { provider: 'claude'; sessionId: string }
    | { provider: 'codex'; sessionId?: string }
    | { provider: 'opencode'; sessionId?: string }
  )
export type LaunchTarget = Target | NewTarget
export { prepared, type ShimRequest } from './launch-machine.ts'
export type Action = 'open' | 'retry' | 'release'
const activeAttemptFilter = "json_extract(record, '$.state') IN ('claimed', 'started')"
export type Observation = {
  alive: (id: ProcessId) => boolean
  registered: (id: ProcessId) => string | undefined
  presence: (sessionId: string) => SessionPresence | Presence
  codexPresence: (sessionId: string, purpose: 'status' | 'launch') => SessionPresence
  opencodePresence: (sessionId: string) => SessionPresence
  boot: string
}

export function observeSessions({ claude, codex }: { claude: string; codex?: string }): Observation {
  return {
    alive: isAlive,
    registered: (id) => registeredSession(claude, id),
    presence: (id) => registrations(claude, id).get(id) ?? 'absent',
    boot: bootId,
    codexPresence: (id, purpose) => {
      if (!codex) return 'unknown'
      try {
        const held = purpose === 'launch' ? writerHoldsLock(codex, id) : visibleWriter(codex, id)
        return held ? 'running' : 'absent'
      } catch {
        return 'unknown'
      }
    },
    opencodePresence: (id) => opencodePresence(id)
  }
}

// The three facts each provider supplies to the launch machine, and its full check before spawning. Each
// probe reads the observation when it runs.
export function launchAdapter(observe: Observation, provider: Provider): Adapter {
  if (provider === 'opencode')
    return {
      // The shim and the TUI. The TUI names its session in its arguments, so the dashboard's own child is
      // the evidence, and any other opencode process using the session blocks Open.
      watch: ['owner', 'child'],
      evidence: (a) => (a.target.sessionId ? 'target' : 'none'),
      survivorsVisible: true,
      check(target, action) {
        if (!target.sessionId) return
        const presence = observe.opencodePresence(target.sessionId)
        if (presence === 'running') return 'opencode is already open'
        if (presence === 'unknown')
          return action + ' is blocked because running opencode processes could not be checked.'
      }
    }
  if (provider === 'codex')
    return {
      // The shim, which waits for its CLI. A surviving writer holds the lock that blocks Open.
      watch: ['owner'],
      evidence(a) {
        // A fresh Codex thread gets its ID from Codex.
        if (!a.target.sessionId) return 'none'
        const presence = observe.codexPresence(a.target.sessionId, 'status')
        return presence === 'running' ? 'target' : presence === 'absent' ? 'released' : 'unknown'
      },
      survivorsVisible: true,
      check(target, action) {
        if (!target.sessionId) return
        const presence = observe.codexPresence(target.sessionId, 'launch')
        if (presence === 'running') return 'Codex is already open'
        if (presence === 'unknown')
          return action + ' is blocked because the Codex writer lock could not be checked.'
      }
    }
  return {
    // The CLI. Claude can sit at its trust prompt without registering, so a survivor may be invisible.
    watch: ['child'],
    evidence(a) {
      const session = a.child && observe.registered(a.child)
      if (session === a.target.sessionId) return 'target'
      return session ? 'released' : 'none'
    },
    survivorsVisible: false,
    check(target, action) {
      const result = observe.presence(target.sessionId!)
      const presence = typeof result === 'string' ? result : result.state
      if (presence === 'running') return 'Claude is already open'
      if (presence !== 'unknown') return
      if (typeof result === 'string')
        return action + ' is blocked while Claude has a registration in another process namespace.'
      return result.evidence
        .map(
          (e) =>
            action +
            ' is blocked by a registration from ' +
            e.scope +
            '. ' +
            e.path +
            ' (modified ' +
            new Date(e.modifiedAt).toISOString() +
            ')'
        )
        .join('\n')
    }
  }
}

export class Launches {
  db: DatabaseSync
  observe: Observation
  constructor(path: string, observe: Observation) {
    this.observe = observe
    this.db = new DatabaseSync(path)
    this.db.exec(`CREATE TABLE IF NOT EXISTS launches (
      seq INTEGER PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
      token TEXT NOT NULL UNIQUE, record TEXT NOT NULL
    ); CREATE INDEX IF NOT EXISTS launches_session ON launches(provider, session_id, seq);
    CREATE UNIQUE INDEX IF NOT EXISTS launches_new_request ON launches(json_extract(record, '$.target.requestId'))
      WHERE json_extract(record, '$.target.requestId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS launches_active ON launches(seq) WHERE ${activeAttemptFilter}`)
  }

  private facts(provider: Provider): Facts {
    return {
      boot: this.observe.boot,
      alive: (p) => this.observe.alive(p),
      ...launchAdapter(this.observe, provider)
    }
  }
  private save(a: Attempt) {
    this.db.prepare('UPDATE launches SET record=? WHERE token=?').run(encode(a), a.token)
    return a
  }
  // Runs one event through the machine and stores the attempt it returns, if that changed.
  private apply(a: Attempt | undefined, event: LaunchEvent, provider: Provider) {
    const outcome = step(a, event, this.facts(provider))
    if (outcome.attempt && outcome.attempt !== a) {
      if (outcome.rekey)
        this.db
          .prepare('UPDATE launches SET session_id=?, record=? WHERE token=?')
          .run(outcome.rekey, encode(outcome.attempt), outcome.attempt.token)
      else this.save(outcome.attempt)
    }
    return outcome
  }
  private reconcile(a: Attempt) {
    return this.apply(a, { type: 'observe' }, a.target.provider).attempt!
  }
  private latest(target: Target): Attempt | undefined {
    const row = this.db
      .prepare('SELECT record FROM launches WHERE provider=? AND session_id=? ORDER BY seq DESC LIMIT 1')
      .get(target.provider, target.sessionId)
    if (row) return this.reconcile(decode(row.record))
  }
  refreshActive() {
    const rows = this.db.prepare('SELECT record FROM launches WHERE ' + activeAttemptFilter).all()
    for (const row of rows) this.reconcile(decode(row.record))
  }
  deletionBlockReason(target: Target) {
    const attempt = this.latest(target)
    if (attempt && live(attempt))
      return 'This session has an active launch reservation. Finish the launch or close the session first.'
    const forks = this.db
      .prepare(`SELECT record FROM launches WHERE provider=?
      AND json_extract(record, '$.target.fork.parentId')=?
      AND json_extract(record, '$.state') IN ('pending', 'claimed', 'started')`)
      .all(target.provider, target.sessionId)
    for (const row of forks) {
      const fork = phase(this.reconcile(decode(row.record)))
      if (
        fork === 'pending' ||
        fork === 'preparing' ||
        fork === 'bound' ||
        fork === 'claimed' ||
        fork === 'started'
      )
        return 'A fork is starting from this session. Wait for it to finish starting.'
    }
    return this.facts(target.provider).check(target, 'Delete')
  }
  status(target: Target) {
    const a = this.latest(target)
    return {
      id: a?.id,
      state: a?.state ?? ('none' as const),
      child: a?.child?.pid,
      registered: a?.registered ?? false,
      error: a?.error,
      pathFingerprint: a?.pathFingerprint,
      count: Number(
        this.db
          .prepare('SELECT count(*) AS n FROM launches WHERE provider=? AND session_id=?')
          .get(target.provider, target.sessionId)!.n
      )
    }
  }
  private transaction<T>(f: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = f()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  // Synchronous under one server. Commit the reservation before calling Windows Terminal.
  request(target: Target, action: Action = 'open', expected?: string): { token?: string; reason?: string } {
    return this.transaction(() => this.reserve(target, action, expected))
  }
  private reserve(target: Target, action: Action, expected?: string) {
    const outcome = this.apply(
      this.latest(target),
      { type: 'request', action, expected, target },
      target.provider
    )
    if (outcome.reason) return { reason: outcome.reason }
    return outcome.create ? { token: this.insert(target, target.sessionId) } : {}
  }
  newSession(target: NewTarget) {
    return this.insert(target, target.sessionId ?? 'new:' + target.requestId)
  }
  newSessionStatus(requestId: string) {
    const row = this.db
      .prepare("SELECT record FROM launches WHERE json_extract(record, '$.target.requestId')=?")
      .get(requestId)
    if (!row) return
    const a = this.reconcile(decode(row.record))
    return {
      state: a.state,
      phase: phase(a),
      endReason: a.endReason,
      error: a.error,
      directory: a.target.cwd,
      provider: a.target.provider,
      name: a.target.mode === 'new' ? a.target.name : undefined,
      parentId: a.target.mode === 'new' ? a.target.fork?.parentId : undefined,
      sessionId: a.target.sessionId
    }
  }
  private insert(target: LaunchTarget, key: string) {
    const next: Attempt = {
      id: randomUUID(),
      token: randomUUID(),
      state: 'pending',
      target,
      boot: this.observe.boot
    }
    this.db
      .prepare('INSERT INTO launches(provider,session_id,token,record) VALUES (?,?,?,?)')
      .run(target.provider, key, next.token, encode(next))
    return next.token
  }
  launchFailed(token: string, error: string) {
    const a = this.byToken(token)
    if (a) this.apply(a, { type: 'tab-failed', error }, a.target.provider)
  }
  private byToken(token: string): Attempt | undefined {
    const row = this.db.prepare('SELECT record FROM launches WHERE token=?').get(token)
    if (row) return decode(row.record)
  }
  report(req: ShimRequest): { granted: boolean; target?: LaunchTarget } {
    // A bind checks for another holder of its ID and rekeys in one transaction.
    const outcome =
      req.event === 'bind'
        ? this.transaction(() => this.bind(req))
        : this.deliver(req, this.byToken(req.token))
    if (!outcome) return { granted: false }
    if (outcome.observe) {
      // The start is already stored, so a probe that throws here still leaves the child reserved.
      const observed = this.reconcile(outcome.attempt!)
      // Look again shortly, so a registration is seen while the browser is idle.
      if (observed.state === 'started' && !observed.registered)
        setTimeout(() => {
          if (!this.db.isOpen) return
          try {
            const current = this.byToken(req.token)
            if (current?.state === 'started') this.reconcile(current)
          } catch (error) {
            console.error('Session presence check failed', error)
          }
        }, 1500).unref()
    }
    return outcome.target
      ? { granted: !!outcome.granted, target: outcome.target }
      : { granted: !!outcome.granted }
  }
  private deliver(req: ShimRequest, a: Attempt | undefined, held?: boolean) {
    if (a) return this.apply(a, { type: 'report', report: req, held }, a.target.provider)
  }
  private bind(req: ShimRequest) {
    const a = this.byToken(req.token)
    // Any other attempt counts, ended ones too. Open reads only the newest attempt under an ID, so an
    // older attempt bound under a newer ended one would be hidden from it.
    const held =
      !!a &&
      !!this.db
        .prepare('SELECT 1 FROM launches WHERE provider=? AND session_id=? AND token<>? LIMIT 1')
        .get(a.target.provider, req.sessionId ?? '', a.token)
    return this.deliver(req, a, held)
  }
}
