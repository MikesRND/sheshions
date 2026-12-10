export type Provider = 'claude' | 'codex'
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
export type SessionRow = Session & {
  deleteRevision?: string
  launch?: { id?: string; state: LaunchState; error?: string }
}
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
