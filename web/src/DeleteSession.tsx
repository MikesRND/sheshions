import { useCallback, useState } from 'react'
import { type DeleteScope, providerNames, type SessionRow } from '../../shared/model.ts'

async function post(path: string, body: unknown) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
    body: JSON.stringify(body)
  })
  const value = await response.json()
  if (!response.ok) throw Error(value.error || 'Could not delete this session.')
  return value
}

export function DeleteSession({
  session,
  refresh,
  onDeleted
}: {
  session: SessionRow
  refresh: () => Promise<void>
  onDeleted: () => void
}) {
  const [confirmation, setConfirmation] = useState<DeleteScope>()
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
  const selected = { provider: session.provider, id: session.id }

  // Asks the server what the deletion would remove, so the confirmation names exactly those sessions.
  async function review() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      setConfirmation(await post('/api/delete-scope', selected))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function remove() {
    if (!confirmation || busy) return
    setBusy(true)
    setError('')
    try {
      await post('/api/delete', { ...selected, confirm: true, revision: confirmation.revision })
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
            Permanently delete the {provider} session <strong>{confirmation.title}</strong> ({session.id})
            {confirmation.members.length === 1 && ' and its subagent session'}
            {confirmation.members.length > 1 && ` and its ${confirmation.members.length} subagent sessions`}?
            This cannot be undone.
          </p>
          {confirmation.members.length > 0 && (
            <ul className="delete-scope">
              {confirmation.members.map((m) => (
                <li key={m.id}>{m.title ? `${m.title} (${m.id})` : m.id}</li>
              ))}
            </ul>
          )}
          {session.provider === 'opencode' && (
            <p>
              {confirmation.members.length
                ? "Close this session in opencode first. The dashboard can't tell when an opencode window " +
                  'switches to this session or one of its subagents, so it may not show them as running.'
                : "Close this session in opencode first. The dashboard can't tell when an opencode window " +
                  'switches to it, so it may not show it as running.'}
            </p>
          )}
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
          onClick={() => void review()}
        >
          {busy ? 'Checking…' : 'Delete session…'}
        </button>
      )}
      {blocked && <small>{blocked}</small>}
      {error && <p role="alert">{error}</p>}
    </div>
  )
}
