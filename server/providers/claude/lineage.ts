type Row = {
  type?: string
  subtype?: string
  sessionId?: string
  sessions?: unknown
  continuedInSessionId?: string
  forkedFrom?: { sessionId?: string } | null
  commandRun?: { command?: string } | null
  content?: unknown
}

export type ClaudeEvidence = {
  parent: string
  child: string
  kind: 'fork' | 'continuation'
  source: 'derived-from' | 'continued-in' | 'branch-command' | 'forkedFrom' | 'copied-prefix'
  confidence: 'recorded' | 'candidate'
  line: number
}

// Both IDs must come from the native command result. A copied command keeps its original child ID.
const uuid = '([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})'
const branchResult = new RegExp(
  "You're now in the new one \\(" + uuid + '\\)\\. Back to the original: /resume ' + uuid + '\\b',
  'i'
)

export function lineageReader(id: string) {
  const edges = new Map<string, ClaudeEvidence>()
  let line = 0
  let ownSeen = false
  let prefix = ''
  function add(
    parent: string,
    child: string,
    kind: ClaudeEvidence['kind'],
    source: ClaudeEvidence['source'],
    confidence: ClaudeEvidence['confidence']
  ) {
    if (!parent || !child || parent === child) return
    const key = JSON.stringify([parent, child, kind, source])
    if (!edges.has(key)) edges.set(key, { parent, child, kind, source, confidence, line })
  }
  function read(row: Row | null) {
    line++
    if (!row || typeof row.sessionId !== 'string') return
    if (row.sessionId !== id) {
      if (!ownSeen) prefix = row.sessionId
      return
    }
    if (!ownSeen && prefix) add(prefix, id, 'fork', 'copied-prefix', 'candidate')
    ownSeen = true
    if (typeof row.forkedFrom?.sessionId === 'string') {
      add(row.forkedFrom.sessionId, id, 'fork', 'forkedFrom', 'candidate')
    }
    if (row.type === 'derived-from' && Array.isArray(row.sessions)) {
      for (const item of row.sessions) {
        if (item?.type !== 'claude_code_session' || typeof item.id !== 'string') continue
        if (item.via === 'fork') add(item.id, id, 'fork', 'derived-from', 'recorded')
        if (item.via === 'clear') add(item.id, id, 'continuation', 'derived-from', 'recorded')
      }
    }
    if (row.type === 'continued-in' && typeof row.continuedInSessionId === 'string') {
      add(id, row.continuedInSessionId, 'continuation', 'continued-in', 'recorded')
    }
    if (
      row.type === 'system' &&
      row.subtype === 'local_command' &&
      row.commandRun?.command === 'branch' &&
      typeof row.content === 'string' &&
      row.content.startsWith('<local-command-stdout>Branched session ')
    ) {
      const match = branchResult.exec(row.content)
      if (match?.[1] === id) add(match[2], id, 'fork', 'branch-command', 'recorded')
    }
  }
  return { read, evidence: () => [...edges.values()] }
}

export function claudeLineage(id: string, rows: Iterable<Row | null>): ClaudeEvidence[] {
  const reader = lineageReader(id)
  for (const row of rows) reader.read(row)
  return reader.evidence()
}
