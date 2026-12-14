# Session lifecycle design

This document explains which session operations need explicit state machines, and why, in answer to #25. The plan at the end puts those decisions in delivery order. It was evaluated against `main` at ef25ac9 (after #24) and includes the decisions accepted in the design review on 2026-12-11. The independent review it responds to is in the appendix.

## Decisions

| Candidate | State machine? | Why |
|---|---|---|
| **Launch attempt and its reservation** | **Yes.** Make the existing one explicit. | It's already a persisted state machine, with tokens, owners, boot IDs and restarts. Its rules are spread across `report`, `reconcile` and `reserve`, with a branch per provider and two overloaded states. |
| **Deletion** | **Yes, as one linear procedure with a single settlement path.** | One request can partly succeed. The outcome must be settled before the locks are released. |
| **The session itself** | **No.** Rebuild it from each scan. | The provider owns every fact about a session, so a stored lifecycle could only fall behind it. |
| **Tab or process association** | **No.** It lives inside the launch attempt. | History helps only before provider evidence appears, and in Claude's ambiguous switch. After that the provider's observation decides. Nothing can detect an opencode switch. |
| **Preparation and handoff** | **No.** Two phases of the launch attempt. | They share the attempt's owner, token and reservation. Cleaning up the preparation server is the shim's job (#18). |

Neither machine needs a library. The launch attempt becomes a pure transition function, and deletion stays straight-line code.

**Rule:** remember history only for operations the dashboard starts and for the user's own choices. Re-observe the facts a provider owns. When an observation fails, its last known value may be displayed, or used to refuse an action, but never to permit one.

### Where history changes decisions

| Decision | History it uses |
|---|---|
| Open, Fork and Delete wait while a launch is starting | the live attempt |
| Claude `/branch` releases the original session only after its registration was seen | `registered` |
| A Claude child that may have outlived its shim keeps the session reserved | owner, child, `direct` → `uncertain` |
| Reports from a duplicate or older tab are refused | token, claim nonce, owner |
| New and Fork replays return the original launch | `requestId` |
| A reboot ends every reservation | boot ID |
| Dashboard forks rank first in lineage | `target.fork.parentId` in `launches` |

Recent failures came from what the code didn't keep:

| Issue | What was lost | Covered by |
|---|---|---|
| #20, #22 | Which subtree members a deletion removed, once it failed | Deletion settlement |
| #19 | Whether the deletion scope was established | Deletion checks (already fixed) |
| #21 | The created ID when failure reporting failed | The `bound` phase and `endReason` |
| #18 | The preparation server when the tab closed | Shim cleanup, independent |
| #24 | Which table holds a session | opencode's own copy record, read as a guard |

---

## Launch attempt

### Phases

| Phase | Meaning | Stored as (existing `state` values) |
|---|---|---|
| pending | Reserved, tab requested, no shim yet | `pending` |
| preparing | A shim owns it and is creating the session. No ID yet; spawning isn't allowed. | `claimed`, prepared target, no `target.sessionId` |
| bound | Session created and reserved under its ID. The preparer is still finishing. | `claimed`, `target.sessionId`, `ready: false` |
| claimed | Spawning allowed | `claimed` with an unprepared target, or with `ready` true or absent |
| started | CLI spawned, no provider evidence yet | `started` without `registered` |
| running | Provider evidence attributes the target to this launch | `started` with `registered` |
| uncertain | A CLI may be alive and nothing would show it | `uncertain` |
| ended | Terminal, with an `endReason` | `ended` |
| superseded | Terminal, replaced by Retry | `superseded` |

`endReason` is one of `tab-failed`, `refused`, `failed`, `exited`, `switched`, `owner-lost`, `boot` or `released`.

### Provider adapter

The transition function is pure. Each provider adapter supplies three facts:

1. **Which process to watch.** For Codex, the shim, which waits for its CLI. For opencode, the shim and the CLI. For Claude, the CLI.
2. **Evidence for the target:** `target`, `released`, `none` or `unknown`.
   - Claude: the child's registration names the target, so `target`. If it names another ID, `released`.
   - Codex: the writer lock is held, so `target`. A free lock means `released`, which the machine acts on only in `running`.
   - opencode: the child is alive with `--session <target>`, so `target`. It never reports `released`.
3. **Whether a surviving CLI would block Open by itself.** Yes for Codex (writer lock) and opencode (process argument). No for Claude, which can sit at the trust prompt without registering.

Each adapter keeps today's two probes. A cheap one serves status, and a full one runs at Open and at shim claim (Codex `status` versus `launch`). Any probe can return `unknown`.

### Transitions

**Server events**

| From | Event | Guard | To |
|---|---|---|---|
| none | Open | No live attempt; the provider check passes | pending |
| none | New or Fork | Request ID unused | pending, keyed `new:<requestId>` or by Claude's pre-assigned ID |
| pending | Windows Terminal fails | | ended (`tab-failed`) |
| pending | Retry(id) | `id` is this attempt | superseded, plus a new pending |
| uncertain | Release(id) | `id` is this attempt | ended (`released`) |

**Shim events.** Every report needs the token. After claim, it also needs the same owner and claim nonce and a live owner. Any other report is refused and changes nothing.

| From | Event | Guard | To |
|---|---|---|---|
| pending | claim | Prepared target | preparing |
| pending, or claimed with an unprepared target | claim | The provider check passes | claimed (a replay is granted again) |
| pending, or claimed with an unprepared target | claim | The provider check blocks | ended (`refused`) |
| preparing, bound, started, running, or claimed after handoff | claim (replay) | | unchanged, granted |
| preparing | bind(id) | Valid, not the parent, and no other attempt is stored under `id` | bound, rekeyed to `id` |
| preparing | bind(id) | Another attempt is stored under `id`, live or ended | refused |
| bound | bind(same id) | | bound (replay) |
| bound, or claimed after handoff | ready | The provider check passes | claimed, `ready: true` |
| bound, or claimed after handoff | ready | The provider check blocks | ended (`refused`) |
| bound | started | | refused: the handoff must pass first |
| claimed | started(child) | | started, then observe |
| claimed | exit or failed, with a child | | started, then apply the exit |
| claimed | exit, no child | Survivors visible | ended (`exited`) |
| claimed | exit, no child | Survivors invisible | uncertain |
| claimed, preparing, bound | failed | | ended (`failed`) |
| started, running | exit or failed | | observe. If survivors are visible: ended (`exited`) |

**Observations** (on list refresh, status, request, and 1.5 s after `started`)

| From | Observation | To |
|---|---|---|
| any live phase | Boot ID changed | ended (`boot`) |
| preparing, bound | Owner gone | ended (`owner-lost`) |
| claimed | Owner gone | ended (`owner-lost`) if survivors are visible, otherwise uncertain |
| started, running | Watched process gone, survivors visible | ended (`exited`) |
| started, running | CLI gone, survivors invisible | ended (`exited`) if `direct` or running, otherwise uncertain |
| started | Evidence `target` | running |
| started | Any other evidence | started (Claude's provisional ID; Codex before it takes the lock) |
| running | Evidence `released` | ended (`switched`) |

### Invariants

1. At most one live attempt per (provider, session key). Open, Retry and bind enforce it. A bind is refused when any other attempt is stored under its ID, ended ones included: a session the provider just created has none, and Open reads only the newest attempt under an ID, so a live attempt bound under a newer ended one would be hidden from it. The tests check it.
2. `ended` and `superseded` are terminal.
3. After claim, only the owning shim can move the attempt forward.
4. A CLI is spawned only from `claimed`, and every way into `claimed` runs the provider check again: at claim for an unprepared target, at ready for a prepared one.
5. The session key changes at most once, from `new:<requestId>` to a valid ID other than the parent's, and only from preparing to bound.
6. `uncertain` occurs only where survivors are invisible, and only after spawning was allowed.
7. A changed boot ID ends every live attempt.

**Late reports.** Invariants 1–3 settle these. Another attempt for the same session can exist only after the older one has ended, and an ended attempt refuses every report. A late report therefore can't change the session's reservation.

### Tests

- **Transition table:** every cell above, refusals included, run against each adapter.
- **Seeded invariant test:** two or three attempts with interleaved events. These include duplicate and reordered reports, reports from old tokens, owner and child deaths, evidence changes, a database reopen and a boot change. Invariants 1–7 are checked after every step. The request and bind paths enforce invariant 1, and this test checks it, so the unique index can stay deferred.
- **Decoding:** every legacy record shape decodes to the expected phase, and new records read back the same way.
- **Existing suites:** `launches`, `shim` and `session-api` pass unchanged after the extraction.
- **Phase step:** `started` before `ready` is refused, a `ready` replay is accepted, a bind to an ID another live attempt holds is refused, and each terminal path has its `endReason`. The New dialog waits through `preparing` and `bound`, and words `owner-lost` from `bound` with the session ID.

### Stored data

- `launches` keeps its columns and its `state` values. It gains two optional fields, `ready` and `endReason`. New prepared claims write `ready: false` at bind and `ready: true` at ready.
- A legacy `claimed` record with a bound ID and no `ready` field decodes as claimed. It may already have passed ready, so its `started` report must not be refused.
- An older server reads the same `state` values but goes back to its older handoff rules.
- No unique index for now. Add one later only if existing databases have no duplicates and the old writer passes against it. Never end an attempt automatically to make room for it.
- Fork lineage keeps coming from `target.fork.parentId` in `launches`, so attempts aren't pruned.
- Aliases, directory choices and the metadata cache don't change.

---

## Deletion

### Procedure

1. **Check (unchanged).** Refresh and find the session. Check that the revision matches. Require a successful scope query. Check every member for a live attempt, a starting fork, running or unknown presence, and the opencode copy guard.
2. **Lock** every member of the scope at once.
3. **Run** the provider command, keeping any error.
4. **Verify** the root and every member, whatever the command's outcome. Each is `removed`, `present` or `unknown`; a failed read is `unknown`.
5. **Wait** for any scan already in flight.
6. **Evict** removed and unknown members from the cached list.
7. **Unlock**, then return the provider's error, if any, with each member's result.

Steps 4–7 always run, in this order. Eviction comes after any in-flight scan has finished, so an older scan can't bring back a row that was just evicted. Evicting `unknown` members keeps them refused until a scan that started later lists them. A failed scan lists no rows for its provider, so it can't make them openable.

### Invariants

1. The provider command runs only after the scope came from a successful query and every member passed every check.
2. Locks are held from before the command until after eviction.
3. After unlocking, the cached list holds a member only if it was verified present.
4. The provider's original error is kept.
5. A scan that started before settlement can't restore an evicted row.

**When can another tab open a surviving child?** As soon as the deletion unlocks, if verification found the child present. A child whose read was inconclusive becomes openable once a later scan lists it.

### Tests

- **#22 fixture:** the CLI removes A1, leaves P and A2, and exits 1. The request fails with the CLI's error and each member's result. Open on A1 returns 404, Open on A2 is allowed, and the next scan lists P and A2.
- **Inconclusive read:** a member whose verification read fails is refused until a later scan lists it.
- **In-flight scan:** a scan that was running during the deletion finishes afterwards without restoring evicted rows.
- **During the deletion:** Open, Fork and Rename on any member return 409.
- **Unchanged:** the existing successful partial-cascade test, "opencode deletion drops the subagents it removed and keeps any it left behind", still passes.

### Restart gap

Codex and opencode delete by running an external command. If the server dies while one runs, a restarted server can list the session, allow Open, and then watch the old command delete it. The #22 PR documents this.

The follow-up, after #22, uses process evidence. A visible process whose arguments name a provider delete blocks that session, and its opencode subagents, until the process exits. The process disappearing doesn't prove that opencode 2's background `serve --service` has finished the request. That residual gap is documented, and there's no journal.

---

## The session itself

- **Launches and external opens** keep the provider ID. Claude's `/branch` and `/clear` create new IDs, which the scan links as lineage.
- **Archival** is a provider flag, read on each scan.
- **Provider migration** keeps the ID, so dashboard data keyed by provider and ID follows the session.
- **After a dashboard restart,** the first scan rebuilds the catalog. Only attempts persist.

A row is the scan's observation, plus dashboard annotations (alias, directory, fork parent), plus any live operations (attempt, deletion).

**Removed versus not seen.** A missing row can also mean that a scan, or one of its reads, failed. Today nothing destructive depends on absence: a missing row only refuses actions. That stays true. The dashboard never cleans up its own data because a row is missing.

Coverage reporting is deferred. It would separate a session's existence from its running presence, so that a failed presence read gives `unknown` instead of hiding the session. Carrying stale rows forward must arrive together with tombstones, and a tombstone clears only when a scan that started after settlement completes successfully and covers that member.

**Migration progress** is opencode's state machine, not the dashboard's. For display, it decides which row is authoritative. For Delete, it decides whether the delete would last. Delete checks it again just before the CLI runs, as #24 does.

---

## Tab or process association

| Provider | What it shows | Switch inside the CLI | Opened outside the dashboard |
|---|---|---|---|
| Claude | Each process's registration, updated on `/branch` and `/clear` | Visible | Visible once registered |
| Codex | A writer lock per thread, but not which process holds it | Visible | Visible |
| opencode | Only the `--session` argument a process started with | Invisible | Only if started with `--session` |

The attempt covers the gap from spawn to evidence, and Claude's switch ambiguity. Once it reaches `running`, it agrees with the observation.

**Risk accepted in the design review on 2026-12-11.** After an opencode TUI switches from A to B, its arguments still name A, so Delete is available on B. There's no recency heuristic. Instead, the Delete confirmation names the target and the affected subtree, and asks the user to close the session in opencode first. Open's policy is unchanged.

---

## Preparation and handoff

`preparing` and `bound` provide three things:

- the session ID for recovery messages (#21)
- protocol order: `started` is accepted only after `ready`
- an owner-loss rule that never yields `uncertain` before spawning is allowed

A session created before bind appears in the next scan as an ordinary session.

A fork's parent stays protected until the fork is running, as it is today. Releasing it earlier would need provider-specific proof that preparation no longer needs the parent and that deleting the parent can't remove the child.

The preparation server's cleanup (#18) stays in the shim and is independent of this design.

---

## Scenarios

### A. Lost acknowledgement during an opencode Fork

1. `/api/fork` with request R and parent P creates attempt X, `pending` and keyed `new:R`. The shim claims it, so X is `preparing`, and the preparer forks P into C.
2. `bind(C)` rekeys X to C and marks it `bound`, but the reply is lost. The shim's retry is a replay and is granted.
3. If both replies are lost, the preparer reports that it kept C, the `failed` report is lost too, and the shim prints C and exits.
4. On the next observation, X is `bound` with its owner gone, so it ends with `owner-lost`. The scan lists C under P, through the dashboard fork record, and Open on C is allowed.
5. The New dialog, still polling R, says that opencode created C but the tab didn't open it.

Delete P is refused throughout, until a fork attempt reaches `running` or ends.

### B. External session switch

**Claude.**

1. Open A starts attempt T with child P. Until P registers, Open A is refused with "Claude has started. Waiting for session registration."
2. P registers A, so T is `running`.
3. The user runs `/branch`, and P now registers B. T ends with `switched`.
4. A is free. B is blocked by observation.

If the registration went from a provisional ID to A to B entirely between two observations, T only ever saw `released` while still `started`. It then stays reserved until P exits.

**opencode.** Open A leaves T `running`. The user switches to B inside the TUI. A stays blocked, because its argument still names it, while B looks idle. This is the accepted risk above. Delete on B shows the confirmation that asks the user to close it in opencode.

### C. Partial subtree deletion with a second tab

P has subagents A1 and A2, and A2 has a subagent A2a. The user confirms Delete P.

1. The checks pass, and P, A1, A2 and A2a are locked together. A second tab's Open on A1 gets 409.
2. `opencode session delete P` removes A1 and A2a, fails on A2, leaves P, and exits 1.
3. Verification finds P present, A1 removed, A2 present and A2a removed.
4. The deletion waits for any in-flight scan, evicts A1 and A2a, and unlocks. The response carries the CLI's error and "Removed 2 of 4 sessions. P and A2 remain."
5. In the second tab, Open on A1 returns 404, and Open on A2 is allowed.

Today, step 2 throws before anything is verified, the locks are released, and an Open on A1 still reaches the deleted session (#22).

---

## Effect on the API and UI

**In this plan:**

- **New and Fork:** replays add `phase` and `endReason`. The dialog waits while the phase is between `pending` and `bound`, and words the outcome from `endReason`. This replaces the fixed eight checks and the generic messages.
- **Delete:** a failed request returns the provider's error with each member's result.
- **The opencode Delete confirmation** names the target and subtree, and asks the user to close the session in opencode.
- **Server:** `report`, `reconcile` and most of `reserve` become one `step` function plus storage. The delete branch becomes the linear procedure above.

**Deferred:** status and allowed actions computed by the server for each row, sharing the request handlers' refusal rules. An enabled control would still be authorized again when clicked. The UI could then drop `stateLabel`, `extraAction`, the Open button's `claimed` check, and DeleteSession's own blocking rules. Those rules currently miss starting forks, busy subagents, the copy guard and opencode process-check failures.

---

## Plan

1. **#22: deletion settlement**, as in the procedure above. The PR documents the restart gap.
2. **opencode Delete confirmation:** name the target and subtree, and ask the user to close the session in opencode.
3. **Launch reducer:** extract it with no behavior change, add the adapter with three facts, and add the table, invariant and decoding tests.
4. **Launch phases:** add `ready` and `endReason`, refuse `started` before `ready`, refuse a bind to an ID another live attempt holds, and update the New dialog.

**Deferred, in order:**

- process evidence for in-flight deletes after a restart
- coverage, then stale rows carried forward together with tombstones
- status and actions computed by the server
- a unique index, only under the conditions above

**Separate issues:**

- An unreadable Claude registration file fails the whole Claude scan.
- A failed opencode process check shows sessions as idle instead of unknown.

**Independent:** #18.

**Not planned:**

- a recency heuristic for opencode Delete
- an earlier release of a fork's parent
- automatic release of Claude's `uncertain`, which stays a manual Release. If Claude's arguments are ever examined, a match may block Open, but an absence never releases.

---

## Appendix: independent review

The addendum as written by the reviewer, against the original evaluation. The decisions above supersede it where they differ:

- tombstones are deferred
- the unique index is deferred
- restart safety uses process evidence after #22
- the opencode risk is accepted with confirmation text

### Joint review of the proposed approach

This addendum records the recommended implementation decisions after independent review of ef25ac9. It qualifies the original proposal above. Product choices below are recommendations for the maintainer.

1. Keep two operation lifecycles. A provider owns the conversation. The dashboard owns attempts, delete operations, and user annotations. A cached provider observation needs its coverage and freshness alongside it. In particular, distinguish inventory membership from process visibility. An unreadable registration can make presence unknown even when the transcript proves that the session exists. A later scan clears a deletion tombstone only when its start generation is newer than settlement and its successful coverage resolves that member. Carrying forward a stale row cannot clear the block.
2. Fix #22 first. Acquire the full confirmed scope together, preserve the provider error, verify the root and every descendant on every execution outcome, and publish the results before unlocking. A surviving member resumes normal action checks. Include sorted member IDs in the confirmation revision. Keep the procedure linear with one settlement path. A general state-machine library would add little here.
3. Revise the restart assumption. Both Codex and opencode launch external delete commands. A successful startup scan can see a session just before the previous server's child removes it. Keep settled tombstones in memory. For restart-safe execution, durably reserve the scope before spawn and hold it through verification. Recovery needs evidence that the old command can no longer mutate the store, followed by a fresh read of each member. A journal alone cannot prove this. Cover the crash between spawn and recording process identity. Where completion is ambiguous, keep the scope blocked for explicit recovery. This can be a follow-up to #22 if the narrower first change is documented.
4. Use an explicit in-memory launch phase and a single codec for the existing JSON. Write an explicit ready flag for every new prepared claim. Treat a missing flag on an already-bound legacy claim as a compatibility exception. Keeping the state strings preserves readability. Running an older server restores its older transition checks. Before adding a uniqueness constraint, inspect existing duplicates and test the old writer against the new index. Automatically ending an attempt because another has a higher sequence number can discard a live owner.
5. Keep the launch transition function pure. Supply provider observations, including which owner or child is relevant, target evidence, and whether a surviving CLI can independently block a new launch. Preserve the separate cheap status probe and authoritative request probe. Model unknown explicitly. Server-computed action availability should share refusal rules with request handlers. An enabled control still requires fresh authorization when clicked.
6. For an opencode switch, accept the current observability limit with explicit confirmation copy. Ask the user to close the target in opencode and identify the affected subtree. Launch arguments can continue naming A after the TUI switches to B. Recency cannot establish that B is closed. This leaves a real deletion risk for the maintainer to accept.
7. Investigate Claude arguments as a bounded experiment. Finding a target in argv can justify a block. Automatic release on absence requires reliable coverage across supported launch paths, wrappers, the trust prompt, and process visibility. A single installed-version observation is insufficient. Keep explicit Release in the initial design.
8. Keep the current parent reservation through fork startup. Binding identifies the child while preparation can still be in progress. Consider earlier release separately for each provider after proving that the parent is no longer needed and that deleting it cannot cascade to the child.

Acceptance cases beyond the original tables include a failed coverage check immediately after settlement, a restart scan that completes before the old delete command exits, and old/new launch records across upgrade and downgrade. Land the deletion settlement independently, then define scan coverage and shared action decisions, then extract the launch reducer and enforce the handoff. Keep the shim retry fix independent.
