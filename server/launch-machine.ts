import { validSessionId } from '../shared/model.ts'
import type { Action, LaunchTarget, Target } from './launches.ts'
import type { ProcessId } from './providers/claude/live.ts'

// The launch attempt as a transition function. It stores nothing, keeps no timers and reads the provider only
// through the facts it is given, each when a transition first needs it, so every probe runs where it did before.

// The shim creates a Codex thread when it is named or forked, and every opencode session, before the
// interactive CLI opens it. opencode keeps no lock, so its TUI must name the session for Running to see it.
export function prepared(target: LaunchTarget) {
  if (target.mode !== 'new' || target.provider === 'claude') return false
  return target.provider === 'opencode' || !!(target.name || target.fork)
}
export type State = 'pending' | 'claimed' | 'started' | 'uncertain' | 'ended' | 'superseded'
export type Attempt = {
  id: string
  token: string
  target: LaunchTarget
  state: State
  boot?: string
  owner?: ProcessId
  claim?: string
  child?: ProcessId
  registered?: boolean
  direct?: boolean
  error?: string
  pathFingerprint?: string
}
export type ShimRequest = {
  event: 'claim' | 'bind' | 'ready' | 'started' | 'failed' | 'exit'
  token: string
  claim: string
  owner: ProcessId
  child?: ProcessId
  direct?: boolean
  error?: string
  sessionId?: string
  pathFingerprint?: string
}

// The phase each stored record means. A prepared claim is preparing until it has a session ID.
export type Phase =
  | 'pending'
  | 'preparing'
  | 'claimed'
  | 'started'
  | 'running'
  | 'uncertain'
  | 'ended'
  | 'superseded'
export function phase(a: Attempt): Phase {
  if (a.state === 'claimed') return prepared(a.target) && !a.target.sessionId ? 'preparing' : 'claimed'
  if (a.state === 'started') return a.registered ? 'running' : 'started'
  return a.state
}
export function live(a: Attempt) {
  return a.state !== 'ended' && a.state !== 'superseded'
}
// One codec for the stored JSON, so every reader sees the same attempt.
export function decode(record: unknown): Attempt {
  return JSON.parse(String(record))
}
export function encode(a: Attempt) {
  return JSON.stringify(a)
}

// What the provider shows about a started target: its own session, another one it switched to, nothing yet,
// or a probe that failed.
export type Evidence = 'target' | 'released' | 'none' | 'unknown'
// What one provider supplies to the machine.
export type Adapter = {
  // The processes that must stay alive for a started CLI to count as running: the shim (owner), the CLI
  // (child) or both.
  watch: ('owner' | 'child')[]
  // The provider's cheap status probe for the target.
  evidence: (a: Attempt) => Evidence
  // Whether a CLI that outlives its shim would block Open by itself.
  survivorsVisible: boolean
  // The provider's full check before a CLI may spawn. It returns why spawning is blocked.
  check: (target: LaunchTarget, action: 'Open' | 'Delete') => string | undefined
}
export type Facts = Adapter & { boot: string; alive: (p: ProcessId) => boolean }

export type LaunchEvent =
  | { type: 'observe' }
  | { type: 'request'; action: Action; expected?: string; target: Target }
  | { type: 'tab-failed'; error: string }
  | { type: 'report'; report: ShimRequest }
export type Outcome = {
  // The attempt after the event. It is the same object when nothing changed.
  attempt?: Attempt
  // A request: insert a new pending attempt, or the reason Open is refused.
  create?: boolean
  reason?: string
  // A report: the reply to the shim, the session ID to store the attempt under, and whether to look again soon.
  granted?: boolean
  target?: LaunchTarget
  rekey?: string
  watch?: boolean
}

export function step(a: Attempt | undefined, event: LaunchEvent, f: Facts): Outcome {
  if (event.type === 'request') return request(a, event.action, event.expected, event.target, f)
  if (!a) return {}
  if (event.type === 'observe') return { attempt: observe(a, f) }
  if (event.type === 'tab-failed')
    return { attempt: a.state === 'pending' ? { ...a, state: 'ended', error: event.error } : a }
  return report(a, event.report, f)
}

function observe(a: Attempt, f: Facts): Attempt {
  const boot = a.owner?.boot ?? a.boot
  if (boot && boot !== f.boot && live(a)) return { ...a, state: 'ended' }
  if (a.state === 'claimed' && a.owner && !f.alive(a.owner))
    // The child may have started just before the owner lost its acknowledgement.
    return { ...a, state: f.survivorsVisible ? 'ended' : 'uncertain' }
  if (a.state !== 'started' || !a.child || !a.owner) return a
  const { owner, child } = a
  if (!f.watch.every((p) => f.alive(p === 'owner' ? owner : child)))
    return { ...a, state: f.survivorsVisible || a.registered || a.direct ? 'ended' : 'uncertain' }
  const evidence = f.evidence(a)
  if (evidence === 'target' && !a.registered) return { ...a, registered: true }
  // Claude's provisional ID, or Codex before it takes its lock, is not a switch.
  if (evidence === 'released' && a.registered) return { ...a, state: 'ended' }
  return a
}

function busy(a: Attempt) {
  if (a.target.provider === 'opencode') return 'opencode is already open'
  if (a.target.provider === 'codex')
    return a.registered
      ? 'Codex is already open'
      : 'A dashboard tab has already started for this Codex session.'
  return a.registered ? 'Claude is already open' : 'Claude has started. Waiting for session registration.'
}

function request(
  a: Attempt | undefined,
  action: Action,
  expected: string | undefined,
  target: Target,
  f: Facts
) {
  if (action === 'release')
    return {
      attempt: a && a.id === expected && a.state === 'uncertain' ? { ...a, state: 'ended' as const } : a
    }
  if (action === 'retry' && (!a || a.id !== expected || a.state !== 'pending')) return { attempt: a }
  if (action === 'open' && a?.state === 'started') return { attempt: a, reason: busy(a) }
  const reason = f.check(target, 'Open')
  if (reason) return { attempt: a, reason }
  if (action === 'open' && a && a.state !== 'ended') return { attempt: a }
  return { attempt: action === 'retry' && a ? { ...a, state: 'superseded' as const } : a, create: true }
}

function report(stored: Attempt, req: ShimRequest, f: Facts): Outcome {
  const refused = { attempt: stored, granted: false }
  if (!req.claim || !req.owner || !f.alive(req.owner)) return refused
  let a = stored
  if (a.state === 'pending' && req.event === 'claim') {
    const observed = observe(a, f)
    if (observed !== a) return { attempt: observed, granted: false }
    a = { ...a, state: 'claimed', owner: req.owner, claim: req.claim }
  }
  if (
    (a.state !== 'claimed' && a.state !== 'started') ||
    a.claim !== req.claim ||
    a.owner?.pid !== req.owner.pid ||
    a.owner.start !== req.owner.start ||
    a.owner.boot !== req.owner.boot
  )
    return refused
  if (req.event === 'bind') {
    const target = a.target
    if (
      a.state !== 'claimed' ||
      target.mode !== 'new' ||
      !prepared(target) ||
      !validSessionId(target.provider, req.sessionId) ||
      req.sessionId === target.fork?.parentId
    )
      return refused
    if (target.sessionId) return { attempt: a, granted: target.sessionId === req.sessionId }
    // Keep the exact child reserved across the handoff to the interactive CLI.
    return {
      attempt: { ...a, target: { ...target, sessionId: req.sessionId } },
      granted: true,
      rekey: req.sessionId
    }
  }
  const preparing = prepared(a.target)
  if (req.event === 'ready' && (!preparing || !a.target.sessionId || a.state !== 'claimed')) return refused
  if (req.event === 'claim' || req.event === 'ready') {
    if (a.state === 'claimed') {
      // The preparer's own writer lock is expected until it reports ready.
      const reason = preparing && req.event === 'claim' ? undefined : f.check(a.target, 'Open')
      if (reason) return { attempt: { ...a, state: 'ended', error: reason }, granted: false }
    }
    return { attempt: a, granted: true, target: a.target }
  }
  if (req.event !== 'started' && req.event !== 'exit' && req.event !== 'failed') return refused
  // Exit can be the first delivered report about this child after an interrupted start report.
  if (req.child && a.state === 'claimed') {
    a = {
      ...a,
      child: req.child,
      direct: req.direct === true,
      state: 'started',
      pathFingerprint: req.pathFingerprint
    }
    if (req.event === 'started') {
      const observed = observe(a, f)
      return { attempt: observed, granted: true, watch: observed.state === 'started' && !observed.registered }
    }
  }
  if (req.event === 'started') return { attempt: a, granted: a.state === 'started' }
  if (a.state === 'started' && a.child && !f.survivorsVisible) a = observe(a, f)
  else if (req.event === 'exit' && a.state === 'claimed' && !f.survivorsVisible)
    a = { ...a, state: 'uncertain' }
  else a = { ...a, state: 'ended' }
  if (req.error) a = { ...a, error: req.error }
  return { attempt: a, granted: true }
}
