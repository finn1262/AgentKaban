---
title: OpenKaban — Architecture Specification
status: draft-v1
date: 2026-11-30
type: spec
tags: [opencode, plugin, kanban, agents]
---

# OpenKaban — Architecture Specification

OpenKaban is a project-scoped Kanban board for OpenCode Desktop that is *managed by agents* and only supervised by the user. Each project gets a `.openkaban/` folder; every task is a Markdown file; a planner agent turns the user's intent into prioritized tasks; a dispatcher inside the plugin hands ready tasks to sub-agents; and anything an agent cannot or should not decide surfaces in a **Needs Review** lane, so the user stays out of the loop or only near it.

## 1. Review of the original proposal (the grill)

The original idea is sound, but several parts would have failed or hurt in practice. These are the findings that shaped this spec.

1. **A board does not run anything.** "Delegate to sub-agents based on the board" needs an active component that claims tasks and starts sessions. Without a dispatcher the board is a passive to-do list. The spec therefore treats the dispatcher as the core of the plugin, with the GUI as a view on top.
2. **There is no Automations tab to hook.** OpenCode Desktop's GUI plugin SDK (`@opencode/plugin/gui`, experimental) exposes session side-panel tabs, settings pages, titlebar pills, `+` menu items, composer pills, commands and a few window slots. I found no documented navigation slot for the Automations area. The board ships as a side-panel tab plus a titlebar pill, behind a thin host adapter so it can move if a nav slot appears (decision confirmed).
3. **Panels are session-scoped, boards are project-scoped.** A side-panel tab renders inside a session, but a board belongs to a project. The panel therefore renders a persisted project scope independent of the current session, defaulting to an aggregate **All projects** view with a project select and a project rail.
4. **Autonomous task creation without limits is a runaway loop.** Agents that create tasks that create tasks can burn budget silently. Hard guardrails (depth, rate, attempts, budget, kill switch) are always on, and the autonomy dial only moves the *soft* limits.
5. **Markdown files with several writers need a concurrency story.** The user (possibly in Obsidian), the GUI, the planner and several workers can all touch the same files. The spec defines one file per task, a single in-process writer, atomic writes, revision checks and a rule for external edits.
6. **"Needs Review" must not stall the board.** A question blocks only its own task and dependents. Every question carries a default and an optional proceed-after time, so low-risk questions resolve themselves.
7. **Parallel agents collide on files.** Two workers editing the same module is the most common real failure. Tasks declare `touches` globs and the dispatcher will not run overlapping tasks concurrently.
8. **The engine only runs while Desktop's background server runs.** The plugin is not a daemon. This is documented as a limitation, with crash and restart recovery built in via leases.
9. **The GUI API is experimental.** All SDK calls are isolated in one adapter folder, versions are pinned, and the GUI never touches the filesystem directly.
10. **The user is likely on Windows.** Atomic rename can fail with `EPERM`/`EBUSY` there, line endings vary, and paths contain drive letters. Writes use retry-with-backoff and the parser tolerates CRLF.

## 2. Goals and non-goals

**Goals:** project-scoped boards stored as plain Markdown; an aggregate desktop board that shows every project at once; agent-managed creation, prioritization and delegation; a GUI with per-project switching and a cross-project view; rich task creation with file attachments; a Needs Review lane for anything requiring the user; configurable autonomy; safe by default.

**v0.2 update:** the official desktop GUI now starts on **All projects**, shows every enabled board with project badges, persists its selected scope globally, and can add a project folder directly. The New task dialog accepts markdown, priority, type, risk, assignee, labels, `touches`, dependencies and files. Attachments are copied to `.openkaban/attachments/<task-id>/` and listed in the worker brief. Agent tools resolve the caller session's project through the session location, so a project-wide panel cannot redirect a worker to the panel's selected project. The Rune board has the same All-projects scope and project select; its task dialog remains title-only for now.

**Non-goals for v1:** a TUI board (the tools and core library are reusable for one later), multi-user sync, an always-on daemon that runs with Desktop closed, and time tracking or reporting.

## 3. Platform facts this design relies on

Verified against the OpenCode docs: a plugin package can ship server, TUI and GUI parts from one npm package, with the GUI under a `./gui-experimental` export built to a single CommonJS file. Server parts can add custom tools and subscribe to events such as `session.idle`, `session.created`, `todo.updated`, `permission.asked` and `message.part.updated`. GUI windows can call the server part through typed RPC (`ctx.client.rpc`), read the sidecar server's synced data (sessions, projects) and events, show toasts and system notifications (`ctx.attention.notify`), and open dialogs. The main process runs Node and Electron code and can bridge to windows via typed `Ipc`.

**To verify in Phase 0** (I read only part of the GUI page and not the V2 server-plugin page): exact V2 server hook and event names; whether the server part can create child sessions and prompt them with a chosen agent; whether a panel can be opened without an active session; whether `Ipc` supports push events; and file-watching behavior on Windows.

## 4. Architecture overview

One npm package, three runtime parts, one pure core library.

| Part | Runs in | Responsibility |
|---|---|---|
| `core` | imported by server only | Schema, parser/serializer, store, state machine, locking, index cache, ID allocation. No OpenCode imports, fully unit-testable. |
| Server part | OpenCode's background server | Agent tools, dispatcher, event hooks, guardrails, RPC for the GUI. The only writer to `.openkaban/`. |
| GUI `setup` | every desktop window | Board panel, all-projects scope, project rail, titlebar pill, commands, settings page. Reads and mutates only through RPC. |
| GUI `main` | Electron main process | Optional file watcher that emits change events to windows via `Ipc`, with a polling fallback. |

Rationale for one package with `src/core`, `src/server`, `src/gui`: the GUI bundle must be a single CJS file and cannot use Node's filesystem in windows, so core is bundled into the server part and the GUI imports only its types. A monorepo adds ceremony without benefit at this size.

The single-writer rule is the backbone: every mutation, whether from an agent tool, the GUI, or the dispatcher, goes through the server part's store behind a per-project in-process queue. A lockfile only guards the rare case of a second OpenCode process (for example a TUI) on the same project.

## 5. On-disk layout

```
<project>/.openkaban/
  config.yml            board settings, autonomy, agents map, limits
  tasks/
    OK-0042-add-rate-limiting.md
  attachments/
    OK-0042/              files copied from the New task dialog
  activity/
    2026-12.jsonl       append-only event log (one JSON object per line)
  ids/                  reservation markers for ID allocation (gitignored)
  locks/                cross-process lockfiles (gitignored)
  .cache/               derived index, rebuildable (gitignored)
  _invalid/             quarantined unparseable files (never overwritten)
  .gitignore            generated: ids/, locks/, .cache/
```

Status is a frontmatter field, **not** a folder. Moving files between status folders would break links, churn Git history and create rename races. Task files and `config.yml` are meant to be committed; the rest is local.

### Task file format

```markdown
---
id: OK-0042
title: Add rate limiting to /api/upload
status: ready          # inbox | ready | in_progress | needs_review | blocked | done | cancelled
priority: 1            # 0 urgent, 1 high, 2 normal, 3 low
priority_locked: false # true when a human set it; agents may not change it
kind: task             # task | goal (goal = needs decomposition by the planner)
created_by: user       # user | agent:<name>
assignee: backend      # optional; dispatcher routes if empty
parent: OK-0040
depends_on: [OK-0041]
touches: ["src/api/upload/**"]
labels: [api, security]
risk: normal           # normal | high (high always escalates)
revision: 7
lease: null            # {session, expires, attempt} while in_progress
review: null           # present when status is needs_review, see below
created: 2026-11-30T10:00:00Z
updated: 2026-11-30T10:42:00Z
---

## Goal
Human- and agent-readable description, acceptance criteria, notes.

## Result
Filled by the worker on completion: what changed, where, how to verify.
```

When `status: needs_review`, `review` holds `{kind, question, options, default, proceed_after, risk, asked_by, answer}`. `kind` is one of `question`, `approval`, `signoff` (work finished, human sign-off requested) or `failure`. Dependencies use IDs; the body may use `[[OK-0041]]` wikilinks for Obsidian users.

**ID allocation:** scan for the highest number, then create `ids/0042` with exclusive-create (`wx`); on `EEXIST`, increment. This avoids a shared counter file.

**Writes:** write a temp file in the same directory, flush, rename over the target; on Windows retry `EPERM`/`EBUSY` with short backoff. Every write bumps `revision`; a write with a stale expected revision is rejected and the caller re-reads.

**External edits:** a human editing in Obsidian does not bump `revision`. The store compares file hash with the cached hash; on mismatch it adopts the file as truth (humans win), bumps the revision, and logs `external_edit`. Unparseable files move to `_invalid/` and surface as a Needs Review `failure` card; they are never silently rewritten.

## 6. State machine

| From → To | Who may do it | Notes |
|---|---|---|
| (new) → inbox | user, any agent | Raw intent, awaiting triage. |
| inbox → ready | planner, user | Planner sets priority, deps, `touches`, assignee. In Strict mode needs user approval. |
| ready → in_progress | dispatcher only | Claims a lease. |
| in_progress → done | worker (via tool) | Routed to needs_review instead if the autonomy policy requires sign-off. |
| in_progress → needs_review | worker, dispatcher | Question, approval, failure or sign-off. |
| in_progress → blocked | worker, dispatcher | Waiting on another task or external dependency; shows the blocker. |
| needs_review → ready / in_progress / done | user, or timeout default | Answer attached to the task; dispatcher resumes it. |
| any → cancelled | user, planner | Planner cancels only tasks it created. |
| done → ready | user | Reopen. |

Illegal transitions are rejected by `core`, not by convention. The dependency graph is cycle-checked on every write.

## 7. Agent interface (custom tools)

The server part registers these tools. Workers get the narrow set; the planner gets the full set.

- `openkaban_list`, `openkaban_get`: read the board and tasks (filters by status, label, assignee).
- `openkaban_create`: planner only. Creates a task or subtasks; subject to depth and rate guardrails.
- `openkaban_update`: edit fields with an expected revision. Rejects changes to a locked priority.
- `openkaban_ask`: move own task to needs_review with a question, options, a recommended default and risk.
- `openkaban_complete`: finish own task with a Result summary.
- `openkaban_block`: mark own task blocked with a reason or dependency.
- `openkaban_comment`: append a note to the activity log and body.

Workers can only act on the task their lease belongs to. The tool layer enforces this using the calling session's ID, so a worker cannot move other tasks.

**Triage flow:** the user (or an agent) drops raw intent into **Inbox**. The dispatcher starts a planner session on a cheap model with the board snapshot and a rubric from `config.yml`. The planner decomposes goals into tasks, assigns priority, dependencies, `touches` and an assignee, then promotes them to Ready (or leaves them for approval in Strict mode). User-set priorities are locked.

## 8. Dispatcher

The dispatcher lives in the server part and runs on a timer plus event triggers (task changed, `session.idle`, session error, config change).

**Eligibility:** status `ready`, all dependencies `done`, no live lease, board not paused, global and per-project concurrency cap not reached, and `touches` globs not overlapping any in-progress task. Candidates sort by priority, then age.

**Claim and run:** write a lease and status `in_progress` through the store, create a child session in the project directory using the assigned agent, and send a brief containing the task, acceptance criteria, relevant dependency results and the contract: finish by calling exactly one of `openkaban_complete`, `openkaban_ask` or `openkaban_block`.

**Supervision:** the lease expiry extends on activity events from that session. If the session goes idle without a terminal tool call, the dispatcher nudges once, then routes the task to needs_review as "finished without reporting". On session error it retries with backoff up to the attempt cap, then escalates as a `failure`. On startup it reclaims expired leases, which is the crash and restart recovery path.

**Optional isolation (Phase 5):** per-task git worktrees for tasks flagged `isolated: true`, merged on completion, for cases where `touches` globs are not enough.

## 9. Autonomy dial and guardrails

`config.yml` holds an `autonomy` preset, switchable in the GUI. Presets only change the soft limits below.

| Behavior | Strict | Balanced (default) | Autonomous |
|---|---|---|---|
| Planner promotes inbox → ready | needs user approval | automatic up to rate cap | automatic |
| Question with default | waits indefinitely | proceeds with default after 4h if risk is normal | proceeds after 15m; asks only when risk is high |
| Completion | every task goes to sign-off | only P0, high-risk or `review: required` labels | straight to done |
| Permission requests (`permission.asked`) | all escalate | escalate those outside the allowlist | escalate destructive or outside-project only |
| Concurrent workers | 1 | 3 | 5 |

**Always-on guardrails** (not controlled by the dial): maximum subtask depth of 3; maximum tasks created per hour; attempt cap of 2 per task; per-task and daily budget caps where usage data is available (to verify); a kill switch ("Pause all") reachable from the pill and the panel; no automatic approval of anything outside the project directory, force-pushes or deletions; and `risk: high` always escalates regardless of mode.

**Looping hygiene:** the user is notified through the titlebar pill badge and, for new Needs Review items, `ctx.attention.notify` (which honors the user's notification settings). Questions are batched per planner or worker run so the user answers once, not five times.

## 10. GUI

**Placement:** a side-region panel tab ("Kanban"), launched from the panel `+` menu, a titlebar pill and a command-palette entry. Board code sits behind `src/gui/host/` so a future navigation slot is a one-file change.

**Layout:** columns Inbox, Ready, In Progress, **Needs Review**, Blocked, Done (collapsed by default, with Cancelled in an archive filter). Cards show ID, title, priority chip, assignee agent, labels, dependency indicator and a live "running" spinner. Needs Review is visually distinct and sorted first.

**Project scope:** the board opens on **All projects**, shows every enabled board in one Kanban with project badges on cards, and offers a project selector plus a project rail. Selection persists in a global store independent of the routed session. **Add project** uses the desktop folder picker and enables a directory even when OpenCode does not list it. All data calls pass the project directory to the RPC layer; the aggregate view uses the `boards` RPC for the app's enabled projects.

**Needs Review card:** shows the question, options as buttons, the agent's recommended default marked, a free-text field and "use default". Answering writes the answer, returns the task to Ready (or In Progress), and the dispatcher resumes. Sign-off cards show the Result and offer Approve / Request changes (with comment, which reopens the task).

**Other surfaces:** a rich **New task** dialog (title, markdown details, priority, type, risk, assignee, labels, `touches`, dependencies and attachments via picker or drag-and-drop); search and Needs-you/Running filters; inline task editing with revision checks; drag-and-drop limited to legal transitions; a titlebar pill showing "N need you" or running workers; a composer pill in a session that is executing a task ("OK-0042 in progress"); a settings page for autonomy, concurrency, budgets and the agent routing map.

**Freshness:** the main-process watcher emits change events over `Ipc`; windows refetch via RPC. If the push channel is unavailable, windows poll a cheap revision endpoint every few seconds.

## 11. Security and safety

Task bodies are untrusted input: a planner that summarizes a web page into a task can smuggle instructions into a worker's prompt. Workers run with their agent's normal permissions and the dispatcher never auto-approves beyond the allowlist. All file paths from tools are resolved and confined to the project directory. Attachments picked by the user are copied into the project; tool-created attachments must already be inside the project. Detach only deletes files under `.openkaban/attachments/`. Secrets must not be written into tasks; the generated `.gitignore` keeps local state out of Git. The activity log makes every agent action attributable.

## 12. Failure modes

| Failure | Behavior |
|---|---|
| Desktop closed or server stopped | Dispatcher idle; leases expire; work resumes on next start. |
| Worker session crash | Lease expires, attempt counter increments, retry or escalate. |
| Two writers race | Store queue serializes; stale revision rejected and retried. |
| Corrupt task file | Quarantined to `_invalid/`, card raised in Needs Review. |
| Task cycle introduced | Write rejected with the cycle path. |
| Planner flood | Rate and depth limits hit; planner told to stop and a failure card raised. |
| GUI API change | Adapter folder isolates breakage; CI smoke tests against latest and previous versions. |

## 13. Open questions

1. Is a real Automations navigation slot on OpenCode's roadmap? File an upstream feature request in Phase 6.
2. Can the server part read per-session token/cost data to enforce budgets, or must budgets be approximated by task count and time?
3. Should `.openkaban/` live in each git worktree or only the main checkout when a project uses several worktrees?
4. Do you want Obsidian Bases/Properties compatibility tested explicitly (frontmatter types and wikilinks)?
