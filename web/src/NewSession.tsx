import { useEffect, useRef, useState } from 'react'
import {
  aliasMaxLength,
  type Provider,
  providerNames,
  providers,
  type SessionRow
} from '../../shared/model.ts'

type LaunchRequest = {
  provider: Provider
  directory: string
  requestId: string
  name?: string
  parentId?: string
}

export function NewSession({
  initialProject,
  initialProvider,
  parent,
  onClose,
  refresh
}: {
  initialProject: string
  initialProvider: Provider
  parent?: SessionRow
  onClose: () => void
  refresh: () => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [provider, setProvider] = useState(initialProvider)
  const [directory, setDirectory] = useState(initialProject)
  const [name, setName] = useState('')
  const [requestId] = useState(() => crypto.randomUUID())
  const [request, setRequest] = useState<LaunchRequest>()
  const [phase, setPhase] = useState<'editing' | 'waiting' | 'unconfirmed' | 'finished'>('editing')
  const [message, setMessage] = useState('')

  useEffect(() => {
    dialog.current?.showModal()
  }, [])
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let checks = 0
    async function check() {
      try {
        const response = await fetch(request?.parentId ? '/api/fork' : '/api/new', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
          body: JSON.stringify(request),
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        })
        const result = await response.json()
        if (controller.signal.aborted) return
        if (!response.ok) {
          if (response.status >= 500) throw Error('Server unavailable')
          setMessage(result.error || 'Could not request this session.')
          setPhase('editing')
          return
        }
        if (result.state === 'pending' || result.state === 'claimed') {
          if (++checks < 8) timer = setTimeout(check, 1000)
          else {
            setMessage('Startup is still unconfirmed. Check the tab or check this launch again.')
            setPhase('unconfirmed')
          }
          return
        }
        setPhase('finished')
        if (result.error) {
          const recovery =
            request?.parentId && result.sessionId
              ? ' If the child is listed, use Open on ' + result.sessionId + '.'
              : ''
          setMessage(result.error + recovery)
        } else if (result.state === 'started')
          setMessage('CLI started. The session appears after the provider records it.')
        else if (result.state === 'ended')
          setMessage('The launch has ended. Any recorded session appears on refresh.')
        else setMessage('The launch could not be confirmed. Check Windows Terminal.')
        void refresh()
      } catch {
        if (controller.signal.aborted) return
        setMessage('No confirmation from the dashboard. Check this launch again.')
        setPhase('unconfirmed')
      }
    }
    void check()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [request, refresh])

  return (
    <dialog ref={dialog} className="new-session" aria-labelledby="new-session-title" onClose={onClose}>
      <h2 id="new-session-title">{parent ? 'Fork session' : 'New session'}</h2>
      {parent && (
        <p>
          Fork from <strong>{parent.alias ?? parent.title}</strong> ({providerNames[parent.provider]}).
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (phase !== 'editing' && phase !== 'unconfirmed') return
          setPhase('waiting')
          setMessage('Waiting for Windows Terminal…')
          setRequest({ provider, directory, requestId, name: name.trim() || undefined, parentId: parent?.id })
        }}
      >
        {!parent && (
          <label>
            Provider
            <select
              disabled={phase !== 'editing'}
              value={provider}
              onChange={(e) => setProvider(e.target.value as Provider)}
            >
              {providers.map((p) => (
                <option key={p} value={p}>
                  {providerNames[p]}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          {parent && !parent.directoryExists ? 'Replacement directory' : 'Project directory'}
          <input
            required
            disabled={phase !== 'editing'}
            value={directory}
            list="project-directories"
            placeholder="/absolute/WSL/path"
            onChange={(e) => setDirectory(e.target.value)}
          />
        </label>
        <label>
          Session name (optional)
          <input
            disabled={phase !== 'editing'}
            value={name}
            maxLength={aliasMaxLength}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {message && <p role="status">{message}</p>}
        <div className="actions">
          {phase !== 'finished' && (
            <button type="submit" disabled={phase === 'waiting'}>
              {phase === 'unconfirmed' ? 'Check launch' : parent ? 'Fork session' : 'Start session'}
            </button>
          )}
          <button type="button" onClick={() => dialog.current?.close()}>
            {phase === 'editing' ? 'Cancel' : 'Close'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
