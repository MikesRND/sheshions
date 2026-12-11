# Sheshions

A local WSL dashboard for Claude Code, Codex, and opencode sessions. The first release is a project tree you can use to find a session and open it in a named Windows Terminal tab.

## Build order

1. **Tree and Open.** Use TypeScript on Node 22.18+, a shared session model, SQLite, and React with Vite. Start with read-only provider scans, project grouping, and a minimal tree. Read cheap metadata on refresh and run full transcript scans in a worker. Selection and Open follow the provider and session ID even when late lineage moves a row. Resolve ancestry before filtering.
2. **New, Fork, and Rename.** Use a dashboard alias for either provider. Use native rename for idle Claude sessions and Codex RPC when verified on the installed daemon.
3. **Folders.** Add project folders and placements, then global folders. Defer drag-and-drop, expiry badges, and cleanup tools until the basic workflow is in use.

Milestone 1 is complete when both providers appear in the tree, search stays responsive during a cold scan, and Open resumes the selected ID in its own directory. Opening in a different checkout requires an explicit choice. Each continuation segment remains openable. Codex Open checks the thread’s writer lock before opening a tab and again at shim claim. A held or unverifiable lock blocks a new launch.

Claude Open checks session registrations before opening the tab and again before the shim spawns. Ignore a registration from another PID namespace on this machine when its file and all available activity timestamps predate the current kernel boot. A potentially current foreign registration, a registration from another machine, or a running local background session blocks Open.

Check active attempts when the shim reports a start and on every session-list refresh, including filtered rows. For a Claude child still waiting for registration, the server checks the same attempt again after 1.5 seconds, even with the browser closed. An unverifiable registration shows its file path, modification time and namespace or machine relationship. Release the original session after observing its registered child switch IDs or verifying the child exited. A switch entirely between checks keeps the reservation until exit. A lost owner and unknown child require explicit release on the same boot. A changed WSL boot ID clears the old launch reservation. A hand-started Claude process can still enter a session before it registers, and users can switch sessions inside an existing CLI.

## Session list

**Milestone 1 passed the desktop check on 2026-12-09.** The user verified the dashboard with one closed Claude session and one closed Codex session. Double-clicking **Open** produced one Windows Terminal tab per session with the expected title and working directory. Clicking **Open** again reported that the session was already open. All 53 automated tests and the TypeScript check passed in the preceding review.

The list groups both providers by project and resolves fork, continuation and subagent ancestry before applying search and saved visibility filters. An archived parent remains visible as context for a matching child. Claude SDK sessions are visible by default. The worker versions the Claude metadata cache and reads the first record of plain or compressed Codex rollouts. Missing directories support a confirmed replacement and an optional remembered assignment. [Run the dashboard](README.md)

## Spike results

- **Windows Terminal.** The earlier Codex spike opened the correct fork in the expected directory. Two clicks produced one tab. The new launcher passes the working directory privately to the shim so spaces and semicolons stay out of the Terminal command line.
- **Claude host check passed.** Windows Terminal kept the expected title. Claude resumed the fixture in `project ; with spaces` with the dashboard shell’s PATH. PID 51190 registered after the workspace trust prompt. Another Open while the tab was active launched nothing. Closing the tab ended that attempt, and Open resumed the same session under PID 51788. Windows Terminal’s Duplicate tab opened an Ubuntu shell on this machine. The automated tests cover two shims claiming the same launch.
- **Terminal behavior.** The CLI inherits its tab environment, with PATH and Claude’s config directory taken from the dashboard. In a disposable Linux PTY, Ctrl+Z under the shim displayed Claude’s `fg` instruction with no interactive shell to receive it. Closing and reopening the tab is the tested Windows workflow.
- **Resume directory.** An indexed Claude session resumed from a different trusted directory kept that directory as its actual and registered working directory. An unindexed synthetic transcript could only be found from its original directory. Use the session’s own directory by default.
- **Claude 2.1.340 and SDK 0.3.309.** In a throwaway PTY session the CLI registered its own PID and start time. Both `/branch` and `/clear` changed the session ID in that registration. The native branch result identified its immediate parent. A separate `--fork-session` inherited its grandparent’s marker, and a bare `/clear` omitted the predecessor ID. Treat copied markers as candidates. Leave an unknown parent unresolved. When explicit fork and clear records name the same pair, display a fork and retain both records in the details.
- **Rename.** An idle SDK rename appended a title record and the CLI resumed the correct ID by its new name. The SDK also wrote a title while a throwaway session was live. Native picker and sidecar precedence can be settled with the rename feature.
- **Codex 0.175.0.** An isolated stdio App Server forked by stored thread ID and read back a rename with and without experimental API opt-in. Check the installed daemon before enabling those RPC actions.
- **opencode 1.19.6.** Sessions live in the `session` table of `$XDG_DATA_HOME/opencode/opencode.db`, with IDs of the form `ses_` plus 26 characters. `parent_id` marks a subagent child. A fork copies the messages, keeps their times, and records no parent. Its title is the parent’s title plus ` (fork #N)`. The TUI’s `--fork` never reports the child, so the shim creates every new session and fork through a short-lived `opencode serve` with a random password, then opens the child with `--session`. A bare TUI would hold a session no process argument names. opencode keeps no per-session lock, so Running and Open check process command lines for `--session`. Its shared log names a session only when a prompt runs, so it cannot show which session a TUI has open. A switch inside the TUI leaves the original ID in its arguments. `opencode session delete` removes subagent children, logs most failures, and still exits 0, so deletion confirms the row is gone. An isolated sandbox verified create, fork, rename, delete and process detection against the real binary.

## Run the checks

From the repo root, run `node --experimental-test-isolation=none --test tests/*.test.mts` for the launch rules and synthetic lineage cases.

From a normal WSL shell, run `node spike/claude-launch.mts` and open the printed URL. It reuses the disposable Claude session across restarts. Double-click **Open** and check that the attempt count increases by one. The tab should have the displayed title, the page should show a registered PID, and Claude’s `/status` should match the displayed session and directory. Select **Open** again while Claude is running, then exit Claude and reopen it. The page also compares the CLI’s PATH with the dashboard shell’s PATH.
