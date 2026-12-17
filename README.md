# Sheshions

Sheshions is a local dashboard for Claude Code, Codex, and opencode sessions in WSL. Find a conversation by project, see where it branched, and resume it in a named Windows Terminal tab in its original working directory.

## Get started

Use Node.js 22.18 or later and npm in WSL. To resume sessions, make sure the provider CLI (`claude`, `codex`, or `opencode`) and Windows Terminal (`wt.exe`) are on your WSL shell’s `PATH`. The session list reads the Linux kernel’s lock table to identify running Codex threads and process command lines to identify running opencode sessions. Opening a thread also uses the `flock` utility to check for a writer the dashboard cannot see.

```sh
git clone https://github.com/MikesRND/sheshions.git
cd sheshions
npm ci
npm start
```

Open the [dashboard](http://127.0.0.1:4381) in your Windows browser. Keep the WSL process running while you use it. Press Ctrl+C in that shell to stop the server.

## Find and resume a session

Select **New session**, choose Claude, Codex, or opencode, and confirm the project directory. To start in a listed project, select **New session** on its heading instead. You can also enter an existing absolute WSL path for a project that has no sessions yet. **Start session** opens a named Windows Terminal tab. Return to the dashboard or select **Refresh** after the CLI records the conversation to see it in the list.

Enter an optional **Session name** to set the conversation’s title in the provider and use it on the first terminal tab. Leave it blank for the provider’s default naming. Each tab title starts with the project’s folder name, such as `sheshions:Claude 1a2b3c4d`, and ends with the last eight characters of the session ID. You can give the session a separate dashboard alias later with **Rename**.

- Choose a project in the sidebar, or press `/` to search by title, path, or session ID. The list refreshes when you return to the browser. Select **Refresh** to scan immediately.
- The row under the search box chooses the page. **Recent sessions** is one timeline across every project, newest first, with running sessions at the top and a divider for each period. **All projects** lists projects by name. Each one shows its three newest sessions. Select **Show more** to see the rest. A search lists every match. The browser remembers your choice.
- To show one project, select it under **Recent projects**, in the sidebar, or in the **Project** column. **Recent projects** lists the projects you used last, as many as fit on the row.
- A session and its forks move as one, placed by the newest matching session. A fork made in another project stays under its parent and shows its own project.
- Expand shared directory paths with their arrows. Select a project name to see its sessions. Drag the sidebar divider to resize it, or focus it and use the arrow keys. The browser remembers the width and collapsed paths.
- Use **Filters** to include archived sessions and Codex or opencode subagents, or to hide Claude SDK sessions. The browser remembers your choices.
- Forks appear under their parents. Select a title to inspect its session ID, directory, and parent evidence. A continuation opens at its latest part. Expand **parts** to resume an earlier one.
- To branch a conversation, select its title and choose **Fork session…**. Confirm the directory and optionally name the child. The fork opens in its own tab and appears under the selected session once the provider records it. You can keep working in the parent while the child is open. For every new opencode session or fork, Sheshions briefly runs `opencode serve` on `127.0.0.1` with a random password to create the session, then opens it by ID. The session stays in the list even if you close the tab before sending a prompt. opencode 2 records each fork’s parent. With opencode 1, a fork made outside the dashboard shows as **Possible fork** when its `(fork #N)` title identifies one parent.
- To give a session a local name, select its title, choose **Rename**, and save. This works while the session is running. Search finds both names. The next tab uses the project folder name, then a shortened, sanitized version of the dashboard name and the session ID suffix. Clear the name and save to use the provider title again.
- Select **Open** to resume in Windows Terminal. **Running** means Sheshions detected an active Claude registration, a Codex writer lock, or an opencode process started with that session’s ID. opencode does not record a switch inside a running TUI. The session you switch to is not detected, and the one the TUI started with stays **Running**, blocking Open, until you close that tab. If the session is already running, continue in its existing terminal.
- If a working directory has moved, choose a project or enter an existing absolute WSL path. Select **Open here** to confirm that checkout. You can save the replacement for future opens.
- To permanently delete a local conversation, close its terminal, select its title, choose **Delete session…**, and confirm **Delete permanently**. Each deletion applies to one session. Its forks stay available. opencode also deletes the session’s subagent sessions, so Delete is blocked while any of them is open or if they cannot be listed. For a continuation, expand **parts** to choose which part to delete.

## Search conversations

Press `/` and type to filter session names, projects, paths and IDs. Press **Enter** or choose **Search conversations** to find the exact text in user and assistant messages, including parts of filenames, commands and identifiers. Searches ignore ASCII case. Try `--read-only` or `launch-machine.ts`. Spaces and punctuation are literal.

The first search builds a local, in-memory SQLite index in a worker. It can take a while on a large archive. Later searches check for changes. Tool output and reasoning blocks are excluded. Stopping the dashboard discards the index. An unavailable conversation is skipped, and the dashboard reports how many it couldn't read.

Each match shows an excerpt from the latest matching message. Existing filters still apply. If a confirmed fork only matches in history it shares with a visible parent, only the parent counts as a match. Matching continuations expand so you can open the right part. **Refresh** repeats the current search. Edit the query or press **Esc** in the field to return to instant filtering, or choose **Back to sessions** to clear the search.

## Read-only access and local data

Run `npm start -- --read-only` to browse with launching, renaming, and deletion disabled. To print the inventory as JSON, including session titles, saved aliases, and directories, run `node server/main.ts --list`.

Sheshions reads Claude sessions from `~/.claude`, Codex sessions from `~/.codex`, and opencode sessions from `~/.local/share/opencode/opencode.db`, which holds both opencode 1 and opencode 2 sessions. It respects `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_DATA_HOME`, and `OPENCODE_DB`. The dashboard listens on `127.0.0.1` and stores its own aliases, cache, directory choices, and launch records in `~/.local/share/sheshions`.

| Setting | Purpose |
| --- | --- |
| `SHESHIONS_PORT` | Change the dashboard port (default `4381`). |
| `SHESHIONS_DATA_DIR` | Choose where Sheshions stores its data. |
| `SHESHIONS_CLAUDE_HOME` / `SHESHIONS_CODEX_HOME` / `SHESHIONS_OPENCODE_HOME` | Browse alternate session stores. The opencode setting is a data directory that contains `opencode.db`. Setting any of them enables read-only mode. |

## Contributing

Run `npm run verify` to check formatting, lint, types, tests, and the production build. Use `npm run format` to apply formatting and safe fixes. GitHub Actions runs verification on Node 22, 24, and 26.

Open a pull request with a Conventional Commit title, such as `fix(launcher): preserve the working directory` or `docs: clarify read-only mode`. Use `!` before the colon for a breaking change. Squash each PR into one commit on `main` using its title as the commit subject. [Conventional Commits specification](https://www.conventionalcommits.org/en/v1.0.0/)
