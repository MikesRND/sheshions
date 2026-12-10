import { type FileHandle, open } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'
import { type Lineage, uuid } from '../../../shared/model.ts'

export async function rolloutParents(path: string, id: string, subagent: boolean): Promise<Lineage[]> {
  for (const candidate of path.endsWith('.zst') ? [path] : [path, path + '.zst']) {
    let file: FileHandle
    try {
      file = await open(candidate, 'r')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw e
    }
    const raw = file.createReadStream()
    const input = candidate.endsWith('.zst') ? raw.pipe(createZstdDecompress()) : raw
    if (input !== raw) raw.on('error', (error) => input.destroy(error))
    const lines = createInterface({ input, crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        const { type, payload } = JSON.parse(line)
        if (type !== 'session_meta' || payload?.id !== id) return []
        const edges: Lineage[] = []
        function add(parent: unknown, kind: Lineage['kind'], source: string) {
          if (typeof parent === 'string' && uuid.test(parent) && parent !== id)
            edges.push({ parent, child: id, kind, source, confidence: 'recorded', line: 1 })
        }
        add(payload.forked_from_id, 'fork', 'forked_from_id')
        if (subagent)
          add(
            payload.parent_thread_id ?? payload.source?.subagent?.thread_spawn?.parent_thread_id,
            'subagent',
            'parent_thread_id'
          )
        return edges
      }
      return []
    } finally {
      lines.close()
      input.destroy()
      raw.destroy()
      await file.close()
    }
  }
  return []
}
