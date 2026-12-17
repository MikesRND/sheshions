export type Provider = 'claude' | 'codex' | 'opencode'
export const providers: readonly Provider[] = ['claude', 'codex', 'opencode']
export const providerNames: Record<Provider, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'opencode'
}
export type RegistrationEvidence = { path: string; modifiedAt: number; scope: string }
export type Presence = { state: 'absent' | 'running' | 'unknown'; evidence: RegistrationEvidence[] }
export type Lineage = {
  parent: string
  child: string
  kind: 'fork' | 'continuation' | 'subagent'
  source: string
  confidence: 'recorded' | 'candidate'
  line?: number
}
export type Session = {
  provider: Provider
  id: string
  title: string
  alias?: string
  cwd: string | null
  project: string | null
  directoryExists: boolean
  projectExists?: boolean
  replacementDirectory?: string
  transcriptPath?: string
  transcriptVersion?: string
  firstActivity?: number
  evidence?: Lineage[]
  parent?: Lineage
  parentTie?: boolean
  attachedTo?: string
  updatedAt: number
  approximate: boolean
  archived: boolean
  agent: boolean
  presence?: Presence
}
export type DiscoveredSession = Omit<Session, 'project' | 'directoryExists'> & { originalRoot?: string }
export type LaunchState = 'none' | 'pending' | 'claimed' | 'started' | 'uncertain' | 'ended' | 'superseded'
// What a launch attempt is doing. A prepared New or Fork is preparing until the provider creates the session, and
// bound until the dashboard confirms the handoff to the CLI.
export type LaunchPhase =
  | 'pending'
  | 'preparing'
  | 'bound'
  | 'claimed'
  | 'started'
  | 'running'
  | 'uncertain'
  | 'ended'
  | 'superseded'
// Why an attempt ended. Retry supersedes an attempt instead, which needs no reason.
export type EndReason =
  | 'tab-failed'
  | 'refused'
  | 'failed'
  | 'exited'
  | 'switched'
  | 'owner-lost'
  | 'boot'
  | 'released'
export type SessionRow = Session & {
  deleteRevision?: string
  launch?: { id?: string; state: LaunchState; error?: string }
}
// What a Delete would remove: the session, the other sessions its provider removes with it, and the
// revision that a confirmation of exactly these sessions must send.
export type DeleteScope = { title: string; members: { id: string; title?: string }[]; revision: string }
export type SessionList = {
  sessions: SessionRow[]
  errors: string[]
  scannedAt: number
  canLaunch: boolean
  canRename: boolean
  canDelete: boolean
}
export const aliasMaxLength = 160
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
// opencode IDs are "ses_", 12 hex digits of time and 14 random base62 characters.
export const opencodeId = /^ses_[a-f0-9]{12}[a-zA-Z0-9]{14}$/
export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (providers as readonly string[]).includes(value)
}
export function validSessionId(provider: Provider, id: unknown): id is string {
  return typeof id === 'string' && (provider === 'opencode' ? opencodeId : uuid).test(id)
}

export const maxSearchLength = 200
export type ConversationHit = {
  key: string
  role: 'user' | 'assistant'
  before: string
  match: string
  after: string
  inheritedFrom?: string
}
export type SearchResults = { hits: ConversationHit[]; skipped: number }
