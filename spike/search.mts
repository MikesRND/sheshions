// Run from the repo root. No provider data is read. See docs/search-spike.md.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const binding = '@oxdev03/node-tantivy-binding'
const require = createRequire(import.meta.url)
const queries = [
  'writer lock',
  'Windows Terminal',
  'opencode',
  'worktree',
  'launch-machine.ts',
  'Lineage',
  'src/App.tsx',
  '--read-only',
  'feature/search',
  'missing-xyzzy',
  'session',
  'requestId'
]
const probes = [
  ['writer lock', 'a writer lock is held', 'a writer was holding a lock'],
  ['launch-machine.ts', 'server/launch-machine.ts', 'launch_machine.ts'],
  ['Lineage', 'resolveLineage()', 'line number'],
  ['--read-only', 'use --read-only', 'read only'],
  ['feature/search', 'branch feature/search', 'feature search'],
  ['#31', 'issue #31', 'line 31'],
  ['PR', 'PR', 'merge request'],
  ['abcdef', 'abcdef', 'abc bcd cde def'],
  ['a_b', 'a_b', 'axb'],
  ['50%', 'at 50%', 'at 500']
]

function corpus(size: number) {
  const prose = ['README.md', 'PLAN.md', 'docs/session-lifecycle-design.md']
    .flatMap((path) => readFileSync(path, 'utf8').split('\n'))
    .filter((line) => line.length > 60)
  const code = ['server/inventory.ts', 'server/launch-machine.ts', 'web/src/App.tsx']
    .flatMap((path) => readFileSync(path, 'utf8').split('\n\n'))
    .filter((block) => block.length > 60)
  return Array.from({ length: size }, (_, i) => {
    const extra = i % 11 === 0 ? code[Math.floor(i / 11) % code.length] : ''
    return `Thread ${i}: ${prose[i % prose.length]}\n${extra}`
  })
}

function sqlite(path: string, mode: string) {
  const db = new DatabaseSync(join(path, 'search.db'))
  const scan = mode === 'scan'
  const compact = mode === 'compact'
  if (scan) db.exec('CREATE TABLE messages(body TEXT)')
  else if (compact) db.exec("CREATE VIRTUAL TABLE messages USING fts5(body, tokenize='trigram', detail=none)")
  else db.exec(`CREATE VIRTUAL TABLE messages USING fts5(body, tokenize='${mode}')`)
  const insert = db.prepare('INSERT INTO messages VALUES(?)')
  const literal = db.prepare('SELECT body FROM messages WHERE instr(lower(body), lower(?)) LIMIT 20')
  const like = compact ? db.prepare('SELECT body FROM messages WHERE body LIKE ? LIMIT 20') : null
  const match =
    scan || compact
      ? null
      : db.prepare('SELECT body FROM messages WHERE messages MATCH ? ORDER BY rank LIMIT 20')
  return {
    add(rows: string[]) {
      db.exec('BEGIN')
      for (const row of rows) insert.run(row)
      db.exec('COMMIT')
    },
    find(term: string) {
      if (like && !/[%_]/.test(term)) return like.all(`%${term}%`).map((row) => row.body)
      if (!match || (mode === 'trigram' && Array.from(term).length < 3))
        return literal.all(term).map((row) => row.body)
      return match.all(`"${term.replaceAll('"', '""')}"`).map((row) => row.body)
    },
    close() {
      db.close()
    }
  }
}

function tantivy(path: string, grams: boolean) {
  const { Index, SchemaBuilder, Document, TextAnalyzerBuilder, TokenizerStatic, FilterStatic } = require(
    binding
  )
  const schema = new SchemaBuilder()
    .addTextField('body', {
      stored: true,
      tokenizerName: grams ? 'tri' : 'default'
    })
    .build()
  const index = new Index(schema, path)
  if (grams)
    index.registerTokenizer(
      'tri',
      new TextAnalyzerBuilder(TokenizerStatic.ngram(3, 3, false)).filter(FilterStatic.lowercase()).build()
    )
  const writer = index.writer(50_000_000, 1)
  return {
    add(rows: string[]) {
      for (const row of rows) {
        const doc = new Document()
        doc.addText('body', row)
        writer.addDocument(doc)
      }
      writer.commit()
      index.reload()
    },
    find(term: string) {
      const searcher = index.searcher()
      const query = index.parseQuery(`"${term}"`, ['body'])
      return searcher
        .search(query, 20, false)
        .hits.map(({ docAddress }: { docAddress: unknown }) => searcher.doc(docAddress).getFirst('body'))
    },
    close() {
      writer.waitMergingThreads()
    }
  }
}

function run(mode: string, path: string) {
  const rows = corpus(Number(process.env.SPIKE_ROWS ?? 20000))
  const start = performance.now()
  const open = (dir: string) =>
    mode.startsWith('tantivy') ? tantivy(dir, mode === 'tantivy-tri') : sqlite(dir, mode)
  const engine = open(path)
  engine.add(rows)
  const build = performance.now() - start
  const bytes = readdirSync(path).reduce((sum, name) => sum + statSync(join(path, name)).size, 0)
  const update = performance.now()
  engine.add([...rows.slice(0, 99), 'addedmarker'])
  const append = performance.now() - update
  assert.deepEqual(engine.find('addedmarker'), ['addedmarker'])
  const times: number[] = []
  for (let i = 0; i < 11; i++) {
    for (const term of queries) {
      const t = performance.now()
      engine.find(term)
      if (i) times.push(performance.now() - t)
    }
  }
  times.sort((a, b) => a - b)
  engine.close()
  const peak = process.resourceUsage().maxRSS / 1024
  mkdirSync(join(path, 'checks'))
  const checks = open(join(path, 'checks'))
  checks.add(probes.flatMap(([, yes, no]) => [yes, no]))
  const misses = probes
    .filter(([term, yes]) => {
      const hits = checks.find(term)
      return hits.length !== 1 || hits[0] !== yes
    })
    .map(([term]) => term)
  checks.close()
  if (['trigram', 'compact', 'scan'].includes(mode)) assert.deepEqual(misses, [])
  console.log(
    JSON.stringify({
      mode,
      buildMs: Math.round(build),
      appendMs: +append.toFixed(1),
      MiB: +(bytes / 2 ** 20).toFixed(1),
      peakMiB: Math.round(peak),
      p50: +times[Math.ceil(times.length * 0.5) - 1].toFixed(2),
      p95: +times[Math.ceil(times.length * 0.95) - 1].toFixed(2),
      misses: misses.join(', ')
    })
  )
}

if (process.argv[2] === '--worker') {
  run(process.argv[3], process.argv[4])
} else {
  const modes = ['scan', 'unicode61', 'trigram', 'compact']
  if (process.argv.includes('--tantivy')) modes.push('tantivy', 'tantivy-tri')
  console.table(
    modes.map((mode) => {
      const path = mkdtempSync(join(tmpdir(), 'sheshions-search-'))
      try {
        return JSON.parse(
          execFileSync(process.execPath, [process.argv[1], '--worker', mode, path], { encoding: 'utf8' })
        )
      } finally {
        rmSync(path, { recursive: true, force: true })
      }
    })
  )
}
