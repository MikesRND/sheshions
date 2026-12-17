# Searching conversations

Use one compact SQLite FTS5 trigram table and keep the dashboard's existing session order. A user who remembers `Lineage`, `--read-only` or part of a path should be able to paste it as written. This approach passed all ten literal-match checks and runs with the SQLite already in Node on the test machine.

## Results

One run on Linux x64, Node 22.23.5, SQLite 3.54.1. The [spike](../spike/search.mts) generated 100,000 messages by repeating project documentation and code with distinct thread numbers. No user archive is needed. Repetition helps compression, and these results exclude provider parsing, HTTP and rendering.

| Search | Initial build | Append 100 | Disk | Peak process RSS | Warm p95 | Literal checks |
|---|---:|---:|---:|---:|---:|---:|
| SQLite scan | 179 ms | 3.5 ms | 43.9 MiB | 173 MiB | 51.64 ms | 10/10 |
| SQLite words | 601 ms | 4.2 ms | 60.2 MiB | 176 MiB | 11.51 ms | 5/10 |
| SQLite ranked trigrams | 3,503 ms | 13.4 ms | 147.4 MiB | 177 MiB | 25.91 ms | 10/10 |
| **SQLite compact trigrams** | **2,487 ms** | **5.5 ms** | **69.7 MiB** | **175 MiB** | **0.59 ms** | **10/10** |
| Tantivy words | 894 ms | 23.6 ms | 31.7 MiB | 368 MiB | 0.66 ms | 5/10 |
| Tantivy trigrams | 3,114 ms | 25.6 ms | 50.5 MiB | 405 MiB | 11.81 ms | 8/10 |

Each engine ran in a fresh process. RSS includes Node and the generated corpus. Disk includes stored message text. The timings cover 12 queries repeated ten times after warmup. The scan and compact index stop after the first 20 hits. The others rank the top 20. These are different user experiences, so the timings don't establish which engine ranks results fastest.

The word indexes conflated punctuation and missed substrings inside identifiers. The tested Tantivy n-gram query also matched `abc bcd cde def` for `abcdef` and missed `PR`. Both SQLite trigram variants handle short queries with a scan. The timed set excludes short queries and literal SQL wildcards.

## Proposed first version

- Keep title, path and ID search instant. Offer a **Search conversations** action for the same text. Run it in a worker and return one excerpt per matching session. Apply existing project, visibility and lineage rules. Keep sessions searchable after a worktree disappears.
- Store user and assistant text per message in a rebuildable local cache keyed by provider, session and message position. Skip tool output. Replace a changed session's rows in one transaction. Purge deleted sessions and exclude unverified sessions from results. Keep alternate provider stores isolated.
- Use `fts5(..., body, tokenize='trigram', detail=none)` with unindexed identifiers. Bind `%term%` to `body LIKE ?`. When the input contains `%` or `_`, use `instr(lower(body), lower(?))` to treat it literally. Short strings also scan. The built-in case folding here is ASCII only. Slice the original message around the match for a plain-text excerpt.
- Group by session before limiting results. In a separate in-memory check with 20 messages per session, fetching **all** distinct matching session IDs took about 5 ms for `writer lock`, 24 ms for `session`, 21 ms for `PR` and 60 ms for `session_id` (medians of five). All nine queries agreed with a literal scan. Avoid a full search on every keystroke.

Revisit ranked search if users need relevance ordering. For now the compact index avoids a new dependency, a second storage engine and a query language.

## Reproduce

From the repository root, run `node spike/search.mts` for 20,000 messages with built-in SQLite. Set `SPIKE_ROWS=100000` for the larger run. To include the optional Tantivy binding without changing the app's dependencies, use a temporary install on Linux x64.

```sh
trial=$(mktemp -d)
npm install --prefix "$trial" --no-save --ignore-scripts @oxdev03/node-tantivy-binding@0.3.3
NODE_PATH="$trial/node_modules" SPIKE_ROWS=100000 node spike/search.mts --tantivy
```

Each run removes its temporary indexes. The optional npm install stays in the trial directory.
