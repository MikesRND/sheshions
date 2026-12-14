import { type EndReason, type LaunchPhase, type Provider, providerNames } from '../../shared/model.ts'

// The New and Fork dialog's reading of a launch reply.
export type LaunchStatus = {
  phase: LaunchPhase
  endReason?: EndReason
  error?: string
  provider: Provider
  sessionId?: string
}

// The launch is still moving while a tab or its shim holds it.
export const waiting: LaunchPhase[] = ['pending', 'preparing', 'bound', 'claimed']
export function progress(r: LaunchStatus) {
  if (r.phase === 'preparing') return 'Creating the ' + providerNames[r.provider] + ' session…'
  if (r.phase === 'bound') return providerNames[r.provider] + ' created ' + r.sessionId + '. Opening it…'
  if (r.phase === 'claimed') return 'Starting the CLI…'
  return 'Waiting for Windows Terminal…'
}
export function outcome(r: LaunchStatus, fork: boolean) {
  // A reported error comes first, whatever the phase: a fork's CLI can exit with one before the dashboard
  // sees it start. A fork's child may already exist, so the message names it.
  const recovery = fork && r.sessionId ? ' If the child is listed, use Open on ' + r.sessionId + '.' : ''
  if (r.error)
    return (
      (r.endReason === 'tab-failed' ? 'Windows Terminal could not open the tab. ' : '') + r.error + recovery
    )
  if (r.phase === 'started' || r.phase === 'running')
    return 'CLI started. The session appears after the provider records it.'
  if (r.phase !== 'ended') return 'The launch could not be confirmed. Check Windows Terminal.'
  const name = providerNames[r.provider]
  switch (r.endReason) {
    case 'tab-failed':
      return 'Windows Terminal could not open the tab.'
    case 'refused':
      return name + ' refused the launch.' + recovery
    case 'owner-lost':
      // The tab's shim is gone. A session it created is kept, and may already be open.
      return r.sessionId
        ? name +
            ' created ' +
            r.sessionId +
            ', but the tab closed before the dashboard saw it open. ' +
            'Open it from the list.'
        : 'The tab closed before the dashboard saw the CLI start.'
    case 'boot':
      return 'The system restarted before the launch finished.'
    case 'released':
      return 'The launch was released from the dashboard.'
  }
  return 'The launch has ended. Any recorded session appears on refresh.'
}
