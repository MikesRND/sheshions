# Conversation search

Keep the existing instant session filter. Enter or **Search conversations** submits the text as a literal substring. Show one highlighted user or assistant excerpt per matching session, in dashboard order. Keep project and visibility filters, lineage and Open. Expand matching continuation chains so Open targets the right part. Editing the query returns to instant filtering. Refresh repeats an active search.

## Boundaries

1. Read the inventory's Claude transcript, Codex rollout (including zstd), or current opencode table. Accept only user and assistant text blocks. Skip metadata, injected context, reasoning and tool results. Never accept a path from the browser. A bad record or unavailable transcript must not prevent other matches.
2. On first search, start a worker with a private in-memory SQLite FTS5 trigram index using detail=none. No persistent copy of conversations. On each submitted search, synchronize with the catalog and replace changed sessions. Keep inventory refresh independent. Use bound LIKE patterns, treating SQL wildcards literally. Return short plain text slices, never rendered HTML or whole transcripts. Use the same POST origin and header checks as Open. Allow read-only browsing.
3. Invalidate the worker on deletion, including partial failures. Drop missing or unreadable sources before returning hits. Use current catalog membership to guard results and ignore obsolete browser requests. Hide shared prefix hits only for recorded forks with a visible matching parent. Preserve hits in a child when the parent is filtered out or missing.

## Verification

Exercise each provider with synthetic transcripts, privacy exclusions, compressed and live files, both opencode schemas, literal code queries, updates, deletion and fork visibility. Check the dashboard at desktop and narrow widths, including search, refresh, error handling and return to metadata filtering. Run the repository checks.
