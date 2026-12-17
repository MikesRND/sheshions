import { useEffect, useState } from 'react'
import type { SearchResults, SessionList } from '../../shared/model.ts'

type Request = { query: string }
type Response = { request: Request; data: SessionList; results?: SearchResults; error?: string }

// Bind each response to both the submitted text and the inventory it searches. A refresh
// (including after Delete) repeats the search without carrying over old excerpts.
export function useConversationSearch(data: SessionList | undefined) {
  const [request, setRequest] = useState<Request>()
  const [response, setResponse] = useState<Response>()
  useEffect(() => {
    if (!request || !data) return
    const controller = new AbortController()
    async function search(request: Request, data: SessionList) {
      try {
        const res = await fetch('/api/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Sheshions': '1' },
          body: JSON.stringify(request),
          signal: controller.signal
        })
        const results = await res.json()
        if (!res.ok) throw Error(results.error || 'Could not search conversations.')
        if (!controller.signal.aborted) setResponse({ request, data, results })
      } catch (e) {
        if (!controller.signal.aborted)
          setResponse({ request, data, error: e instanceof Error ? e.message : String(e) })
      }
    }
    void search(request, data)
    return () => controller.abort()
  }, [data, request])

  const current = response && response.request === request && response.data === data ? response : undefined
  return {
    active: !!request,
    pending: !!request && !current,
    results: current?.results,
    error: current?.error,
    submit(query: string) {
      if (query.trim()) setRequest({ query: query.trim() })
    },
    clear() {
      setRequest(undefined)
      setResponse(undefined)
    }
  }
}
