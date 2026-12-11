import { useCallback, useState } from 'react'
import { providerNames, type SessionRow } from '../../shared/model.ts'

export function DeleteSession({
  session,
  refresh,
  onDeleted
}: {
  session: SessionRow
  refresh: () => Promise<void>
  onDeleted: () => void
}) {
  const [confirmation, setConfirmation] = useState<{ title: string; revision: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const focusCancel = useCallback((button: HTMLButtonElement | null) => button?.focus(), [])
  const reserved =
    session.launch && ['pending', 'claimed', 'started', 'uncertain'].includes(session.launch.state)
  const blocked =
    session.presence?.state === 'unknown'
      ? 'Session activity could not be verified.'
      : session.presence?.state === 'running'
        ? 'Close the running session before deleting it.'
        : reserved
          ? 'Resolve the active launch before deleting this session.'
          : ''
  const provider = providerNames[session.provider]

  async function remove() {
    if (!confirmation || busy) return
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
        body: JSON.stringify({
          provider: session.provider,
          id: session.id,
          confirm: true,
          revision: confirmation.revision
        })
      })
      if (!response.ok) throw Error((await response.json()).error || 'Could not delete this session.')
      onDeleted()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setConfirmation(undefined)
    } finally {
      await refresh()
      setBusy(false)
    }
  }

  return (
    <div className="delete-session">
      {confirmation ? (
        <>
          <p>
            Permanently delete the {provider} session <strong>{confirmation.title}</strong> ({session.id})?
            {session.provider === 'opencode' && ' opencode also deletes its subagent sessions.'} This cannot
            be undone.
          </p>
          <button type="button" ref={focusCancel} disabled={busy} onClick={() => setConfirmation(undefined)}>
            Cancel
          </button>
          <button
            type="button"
            className="destructive"
            disabled={busy || !!blocked}
            onClick={() => void remove()}
          >
            {busy ? 'Deleting…' : 'Delete permanently'}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="destructive"
          disabled={busy || !!blocked}
          onClick={() => {
            if (session.deleteRevision) {
              setError('')
              setConfirmation({ title: session.alias ?? session.title, revision: session.deleteRevision })
            }
          }}
        >
          Delete session…
        </button>
      )}
      {blocked && <small>{blocked}</small>}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
