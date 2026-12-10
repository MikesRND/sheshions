import { useCallback, useState } from 'react'
import { aliasMaxLength, type SessionRow } from '../../shared/model.ts'

export function RenameSession({ session, onSaved }: { session: SessionRow; onSaved: () => Promise<void> }) {
  const [draft, setDraft] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const focus = useCallback((input: HTMLInputElement | null) => {
    input?.focus()
    input?.select()
  }, [])

  async function save(alias: string) {
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/api/alias', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
        body: JSON.stringify({ provider: session.provider, id: session.id, alias })
      })
      if (!res.ok) throw Error((await res.json()).error || 'Could not save this name.')
      await onSaved()
      setDraft(undefined)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  if (draft === undefined)
    return (
      <button
        type="button"
        onClick={() => {
          setError('')
          setDraft(session.alias ?? '')
        }}
      >
        Rename
      </button>
    )
  return (
    <form
      className="rename"
      onSubmit={(e) => {
        e.preventDefault()
        void save(draft)
      }}
    >
      <input
        ref={focus}
        aria-label="Dashboard name"
        placeholder={session.title}
        maxLength={aliasMaxLength}
        disabled={saving}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') setDraft(undefined)
        }}
      />
      <button type="submit" disabled={saving}>
        Save
      </button>
      <button type="button" disabled={saving} onClick={() => setDraft(undefined)}>
        Cancel
      </button>
      <small>Leave blank to use the provider title.</small>
      {error && <span role="alert">{error}</span>}
    </form>
  )
}
