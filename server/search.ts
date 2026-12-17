import { Worker } from 'node:worker_threads'
import type { SearchResults, Session } from '../shared/model.ts'
import type { ScanPaths } from './inventory.ts'

type Pending = { resolve: (result: SearchResults) => void; reject: (error: Error) => void }

// Each dashboard owns its index. Requests and responses stay in submission order.
export class ConversationSearch {
  private worker?: Worker
  private pending: Pending[] = []
  private paths: ScanPaths

  constructor(paths: ScanPaths) {
    this.paths = paths
  }

  query(sessions: Session[], term: string) {
    if (!this.worker) {
      const worker = new Worker(new URL('./search-worker.ts', import.meta.url), { workerData: this.paths })
      this.worker = worker
      worker.on('message', (result: SearchResults) => {
        if (this.worker !== worker) return
        this.pending.shift()?.resolve(result)
        if (!this.pending.length) worker.unref()
      })
      const failed = () => {
        if (this.worker === worker) this.clear()
      }
      worker.on('error', failed)
      worker.on('exit', failed)
    }
    this.worker.ref()
    this.worker.postMessage({ sessions, term })
    return new Promise<SearchResults>((resolve, reject) => this.pending.push({ resolve, reject }))
  }

  clear() {
    const worker = this.worker
    this.worker = undefined
    for (const request of this.pending.splice(0)) request.reject(Error('Search interrupted. Try again.'))
    void worker?.terminate()
  }
}
