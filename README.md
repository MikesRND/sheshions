# Sheshions

Browse local Claude Code and Codex sessions by project and resume them in a named Windows Terminal tab.

## Run in WSL

Use Node 22.18 or newer. From the repository root, run the following in the WSL shell you normally use for Claude and Codex.

```sh
npm ci
npm start
```

Open **http://127.0.0.1:4381** in the Windows browser. If the earlier Claude spike is using that port, stop its server first. The dashboard reads existing sessions on first load and refreshes when the browser regains focus. Use **Refresh** for an immediate scan.

**Running** means Claude has a live session registration or Codex holds the thread’s writer lock, including while it waits for your next prompt. This works for sessions opened directly in WSL. **Open** reports when the session is already open. For Codex, Sheshions checks the lock with the WSL `flock` utility on refresh, before opening a tab, and again before the tab starts Codex.

Select a project or search by title, directory or session ID. Claude SDK sessions are visible by default. **Filters** lets you hide them or include Codex subagents and archived sessions. The browser remembers these choices and the provider selection.

Forks appear beneath their parents. A dimmed ancestor provides context for a matching session. **Possible fork** indicates inferred ancestry. Click a session title to inspect the evidence. A continuation row opens its last segment. Expand **parts** to open an earlier segment.

**Open** normally uses the recorded working directory. When it has gone, its sessions stay together under the missing project or directory. Choose an existing project or type an absolute WSL path, then click **Open here**. You can remember the replacement for other sessions from the same original directory. When there is no recorded directory, the choice applies to that session alone. Recovery uses the selected checkout and the scanned transcript path for Claude.

## Read-only use

For a dashboard with terminal launch disabled, run `npm start -- --read-only`. For a JSON inventory without a listener or a persistent metadata cache, run `node server/main.ts --list`. Session titles and directory names are included in the output.

Claude transcripts, sidecars and PID records are read from the Claude configuration directory. Codex metadata comes from its newest numbered state database and the first record of each plain or zstd-compressed rollout. Guardian reviews and nested Claude subagent transcripts are excluded. The dashboard stores its metadata cache, project roots, remembered directories and launch attempts under `~/.local/share/sheshions`.

`SHESHIONS_PORT` sets the loopback port. `SHESHIONS_DATA_DIR` overrides the dashboard’s own data directory. `SHESHIONS_CLAUDE_HOME` and `SHESHIONS_CODEX_HOME` select test stores and disable terminal launching.

## Development checks

Run `npm ci` and `npm run verify` before pushing. The same command runs in GitHub Actions on Ubuntu with Node 22, 24 and 26. It checks formatting, imports, lint errors and TypeScript, runs the scanner, API and launcher tests, and builds the dashboard. Use `npm run format` to apply formatting and safe fixes locally.

CI also checks the npm registry for high or critical dependency advisories. Dependabot checks npm dependencies and pinned GitHub Actions weekly. The Windows Terminal smoke test still runs on a WSL desktop.
