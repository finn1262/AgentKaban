# AgentKaban

AgentKaban is a **session-scoped delegation board for one lead agent** in OpenCode Desktop. The lead session owns the board. It delegates scoped work to worker sessions, waits for results, answers questions, and keeps control while the monitoring UI shows what is pending, running, waiting on the lead, done, failed, or cancelled.

The product is agent-only. There is no human task composer, no file-per-task store, and no separate orchestration role: the lead creates the plan and submits it in one `kaban_delegate` call. Workers report back through five tools and never invent identity or touch another task.

> Status: 1.0.0 (AgentKaban revamp). Requires `@opencode/plugin` 2.4.x and OpenCode Desktop. The desktop plugin API is experimental; keep the plugin version pinned to the app.

## Why it exists

A single orchestrator agent is good at planning, but its context fills up with implementation detail. AgentKaban gives it a small, durable coordination surface:

- **One-call DAG.** The lead sends 1–20 tasks in a single `kaban_delegate` call, with aliases, a short `description`, dependencies, file ownership, acceptance checks, budgets, and autonomy.
- **Push, not polling.** `kaban_await` blocks until a task finishes or needs the lead. Completion digests and questions arrive as `<kaban_event>` blocks, piggybacked on tool results or injected when the lead is idle.
- **Verified completion.** Workers finish with a digest, summary, changes, artifacts, and verification evidence. The engine runs `command`, `file_exists`, and `assert` checks before a task becomes `done`.
- **Safe concurrency.** Write/read glob locks serialize overlapping work; `worktree` isolation gives risky tasks their own checkout. Leases, budgets, attempt caps, and a halt switch bound the run.
- **Same model as the lead.** New workers inherit the lead session's current model by default, so the user does not have to configure a second model. A task that sets `model_tier` uses the board's configured tier instead.
- **Durable state.** Every mutation is an event in an append-only log. Snapshots, recovery, and fail-closed corruption handling keep the board honest across restarts.
- **A board you can watch.** The monitoring UI shows the DAG, task drawer, verification, lease, event stream, and controls for answer, retry, cancel, halt, resume, and preset.

## Install

### Prerequisites

- OpenCode Desktop with `@opencode/plugin` 2.4.x.
- Node.js 20.19+ or 22.12+ and npm.
- Git.
- An agent that can act as the lead (for example the built-in `build` agent, or your own orchestrator agent).

### Windows (PowerShell)

```powershell
git clone https://github.com/finn1262/AgentKaban.git AgentKaban
cd AgentKaban
npm install
npm run build
npm run setup:plugin
```

From the clone you can also run `.\install.ps1`, which clones or updates the checkout, installs and builds, and calls the installer. It accepts `-Uninstall`, `-NoBuild`, and `-Project <dir>` (the `--uninstall`, `--no-build`, and `--project` spellings also work).

### macOS / Linux

```bash
git clone https://github.com/finn1262/AgentKaban.git AgentKaban
cd AgentKaban
npm install
npm run build
npm run setup:plugin
```

From the clone, `./install.sh` does the same. It accepts `--uninstall`, `--no-build`, and `--project <dir>`.

### What the installer writes

`npm run setup:plugin` runs `node scripts/install.mjs`. By default it edits the global OpenCode config (`~/.config/opencode/opencode.jsonc` when present, otherwise `opencode.json`) and adds this checkout to the `plugins` array. Comments and formatting are preserved with `jsonc-parser`; the previous file is backed up first.

```bash
node scripts/install.mjs                    # global (default)
node scripts/install.mjs --project .        # project-local opencode.json(c)
node scripts/install.mjs --no-build         # skip npm install/build checks
node scripts/install.mjs --no-rune          # skip the native Rune panel
node scripts/install.mjs --uninstall        # remove the AgentKaban entry
node scripts/install.mjs --help
```

Restart or reload OpenCode Desktop after installing. If OpenCode asks to enable the AgentKaban plugin, accept it.

### OpenCode (Rune)

OpenCode's Electron desktop loads the `./gui-experimental` Solid bundle. OpenCode (Rune) does not load that API yet ([Rune #1633](https://github.com/anomalyco/opencode-rune/issues/1633)), so this repo also ships a native Luau panel under [`rune/`](rune/).

The global installer copies it to `%APPDATA%\rune-opencode\plugins\agentkaban` on Windows (or the Rune data directory on macOS/Linux). A `--project` install only edits that project's config, so run the installer without `--project` once to add the Rune panel. Restart Rune, open **Settings > Extensions > Plugins**, and enable **AgentKaban** once. The panel uses the same `agentkaban.board` server RPC, so it needs the server plugin installed above.

It provides the board and task list, task detail, question answering, retry/cancel, halt/resume, preset switching, the recent event stream, a titlebar summary, `/kaban`, and **Ctrl/Cmd+Shift+K**. The dependency graph and full settings page remain Electron-only for now.

Use `--no-rune` (or `-NoRune` on `install.ps1`) to skip installing the Rune panel.

## Quick start

1. Open a project and a session with your lead agent.
2. Paste [`docs/agentkaban/lead-prompt.md`](docs/agentkaban/lead-prompt.md) into the lead agent's instructions or system prompt. It tells the lead when to delegate, how to build one DAG, and how to wait and answer.
3. Ask the lead to delegate. The first `kaban_delegate` creates the board and returns task ids.

```json
kaban_delegate({
  "tasks": [
    {
      "alias": "api",
      "title": "Add cursor pagination to GET /api/files",
      "description": "Add a stable cursor and next token to GET /api/files; keep first-page shape.",
      "agent": "general",
      "goal": "Return { items, next } with a stable cursor. Keep the existing response shape for the first page.",
      "context_refs": ["src/api/files.ts", "docs/api/files.md"],
      "accept": [
        { "kind": "command", "spec": "npm test -- files" },
        { "kind": "assert", "spec": "src/api/files.ts::next" }
      ],
      "touches": {
        "read": ["src/api/files.ts"],
        "write": ["src/api/files.ts", "test/api/files.test.ts"]
      },
      "priority": 1,
      "budget": { "max_minutes": 20 }
    },
    {
      "alias": "ui",
      "title": "Wire pagination into the file list",
      "goal": "Use the API cursor and render previous/next controls in the existing toolbar.",
      "depends_on": ["api"],
      "context_refs": ["src/ui/FileList.tsx", "src/api/files.ts"],
      "accept": [{ "kind": "command", "spec": "npm test -- FileList" }],
      "touches": {
        "read": ["src/api/files.ts"],
        "write": ["src/ui/FileList.tsx"]
      },
      "autonomy": "assume",
      "assume_policy": "Match the toolbar button style and default to 50 rows per page.",
      "priority": 2
    },
    {
      "alias": "docs",
      "title": "Document pagination",
      "goal": "Update the files API docs with cursor semantics and one request/response example.",
      "depends_on": ["api"],
      "context_refs": ["docs/api/files.md"],
      "accept": [{ "kind": "assert", "spec": "docs/api/files.md::next" }],
      "touches": { "write": ["docs/api/files.md"] },
      "model_tier": "fast",
      "priority": 3
    }
  ]
})
```

4. Wait with `kaban_await`. Do not poll `kaban_status` in a loop.

```json
kaban_await({
  "tasks": ["T-1", "T-2", "T-3"],
  "wait_for": "all",
  "timeout_s": 600,
  "include": "digests"
})
```

5. If a task is `waiting_lead`, answer it with `kaban_answer`; amend scope only if needed.

```json
kaban_answer({
  "task": "T-2",
  "answer": "Use 50 rows per page and keep the existing EmptyState component.",
  "amend": { "goal": "Use the existing EmptyState when the page is empty." }
})
```

6. Open the **AgentKaban** panel to watch the DAG, task drawer, verification, lease, and event stream. Use **Answer**, **Retry**, **Cancel**, **Halt**, and **Resume** from the UI when a task needs a human decision.

### What a worker sees

The lead never sends its own transcript. The engine compiles a stable brief from the task (including its `description` and `goal`), domain rules, dependency digests, and artifact refs. A worker:

- may only act on the task it holds a lease for;
- calls `kaban_note` for progress notes or reusable findings;
- replaces its live "doing now" summary with `kaban_progress` after starting and at meaningful milestones;
- ends with exactly one of `kaban_done`, `kaban_ask`, or `kaban_block`;
- must stay inside its `touches` and the project root.

## Tools

### Lead tools

| Tool | Purpose |
| --- | --- |
| `kaban_delegate` | Create a batch of 1–20 tasks in one DAG. Aliases are unique per batch; `depends_on` may reference an alias or an existing task id. |
| `kaban_agents` | List the project's available agents (id, name, mode, model, description). Call when agent choice matters before delegating; `include_hidden` shows hidden agents. |
| `kaban_await` | Wait for `any` or `all` tasks, with a timeout. Returns digests, questions, live progress, and status changes. |
| `kaban_status` | Compact board status: counts, assigned agent, description or live progress, result digest or question, waiting tasks, budget, critical path. Use after compaction or when re-orienting; `kaban_get` for goal. |
| `kaban_get` | Read one task's result, question, progress, verification, log tail, or brief; always includes description and goal. Paginated with a `more` cursor. |
| `kaban_answer` | Answer a waiting task and optionally amend its goal, touches, budget, or acceptance checks. Resumes the task. |
| `kaban_amend` | Change structural fields before or between attempts. Rejected for illegal fields on a running task. |
| `kaban_message` | Deliver a short message to a running worker. |
| `kaban_retry` | Requeue a `waiting_lead`, `failed`, or `cancelled` task, optionally with changes or a different continuation session. |
| `kaban_cancel` | Cancel a task, optionally cascading to its dependents. |
| `kaban_halt` | Pause the board and stop new dispatch. In-flight work is interrupted or allowed to settle according to the call. |

### Worker tools

| Tool | Purpose |
| --- | --- |
| `kaban_note` | Record a note, finding, or error on the worker's own task. Does not change status. |
| `kaban_progress` | Replace the live "doing now" summary (`summary` <= 80 words; optional `step`, `percent` 0-100). Shown by `kaban_status`, `kaban_await`, the board, and the UI. Does not change status. |
| `kaban_done` | Submit a result: digest ≤ 60 words, summary ≤ 300 words, changes, artifacts, verification, assumptions, followups. The engine verifies before `done`. |
| `kaban_ask` | Ask the lead a question with options and an optional recommendation. Moves the task to `waiting_lead`. |
| `kaban_block` | Report a blocker with a reason and evidence. Moves the task to `waiting_lead`. |

Identity always comes from the calling session, never from a tool argument. A worker cannot complete another worker's task, and a lead cannot call a worker tool. Every mutating call accepts `idempotency_key`; a replay is a no-op.

Each task names its worker `agent` (defaults to the board's `worker_agent`); call `kaban_agents` to list the project's available agents (id, name, mode, model, description) when agent choice matters. Tasks also carry an optional short `description`, distinct from the `goal`, which the board shows alongside the assigned agent and live progress.

## The seven states

| State | Meaning |
| --- | --- |
| `pending` | Created but dependencies are not done. |
| `ready` | Dependencies are done; waiting for capacity, locks, or the scheduler. |
| `running` | Leased to a worker session. Only the engine starts work. |
| `waiting_lead` | The worker asked, blocked, lost its lease, failed verification, or a dependency failed. The lead must decide. |
| `done` | Result accepted and verification passed. Terminal. |
| `failed` | Terminal failure after attempts or a non-recoverable error. The lead may retry. |
| `cancelled` | Cancelled by the lead or the halt path. Terminal, but retryable. |

The actor-aware state machine is enforced by the reducer. Workers submit intentions; only the engine moves a task to `running` or `done`. The lead may requeue terminal or waiting tasks; it cannot edit a running task's identity or status directly.

## Storage layout

A board is keyed by the **lead session id**, not by project. One project can have several boards, one per lead session.

```text
.agentkaban/
  boards/
    <lead-session-id>/
      events.jsonl       append-only event log, one JSON object per line
      snapshot.json      { version: 1, board, seq } checkpoint
      board.md           best-effort human-readable export
      board.lock         single-server ownership lock
      artifacts/
        T-1/             worker-written artifacts and verifier output
      logs/
        T-1.tail         bounded per-task log tail
```

- `events.jsonl` is the database. Every mutation goes through `BoardStore.append()` and the reducer.
- `snapshot.json` is written every 50 events or 30 seconds, whichever comes first. Recovery replays events after `last_seq`.
- `board.md` is generated for humans and may lag; never edit it by hand.
- `artifacts/` and `logs/` are referenced by task results; large text is never inlined into a task.
- `.agentkaban/` is local runtime data. It is ignored by this repository's `.gitignore`; add it to your project's ignore file too.
- A corrupt mid-log line, unknown event type, or snapshot/log disagreement pauses the board. Fix or restore the files; never resume on broken state.

## Guardrails

AgentKaban keeps the same hard limits under every preset. Presets only change soft defaults.

- **Event log only.** No module writes task files directly. State changes are events; the reducer is the only state machine.
- **Actor-aware transitions.** The engine is the only actor that starts or finishes work. A worker can only affect its own leased task.
- **Path confinement.** `context_refs`, `touches`, artifacts, and verifier paths must stay inside the project root. URLs in `context_refs` are allowed but are not fetched by the engine.
- **File locks.** Write globs conflict with read and write; read/read is allowed. Tasks with `isolation: "worktree"` skip lock checks because they write in their own checkout.
- **Hard limits.** Concurrency ≤ 8, creation ≤ 100 tasks/hour, depth ≤ 1, attempts ≤ 5, fix rounds ≤ 5, lease 30 s–60 min, idle 10 s–10 min, await 1–900 s, debounce 0–10 s, token budget ≤ 100M, USD budget ≤ $10,000.
- **Leases.** A running task holds a lease. Expired leases return to `waiting_lead` with `lease_expired`; the manager reconciles the session instead of silently double-dispatching.
- **Budgets.** The session budget is a hard cap when greater than zero. Creation uses a rolling one-hour window; dispatch reserves one task estimate before starting.
- **Verification.** `command` runs in the workspace and must exit 0; `file_exists` checks a confined path; `assert` checks that `path::substring` is present. Failing output is saved as an artifact.
- **Risk escalates.** `risk: "high"` always forces `autonomy: "ask"` and `review: "verify"`, regardless of the preset.
- **Token caps.** Digests are ≤ 60 words; summaries are ≤ 300 words. Tool responses are capped and paginated with a `more` cursor.
- **Fail closed.** Unknown events, invalid JSON, sequence gaps, or snapshot disagreements pause the board. Never resume work on broken state.
- **Kill switch.** `kaban_halt` pauses dispatch. Resume from the UI when the direction is clear.

## Presets

| Preset | Autonomy | Review | Max concurrent | Tasks/hour | Attempt cap |
| --- | --- | --- | --- | --- | --- |
| `strict` | ask | verify | 2 | 30 | 2 |
| `balanced` (default) | assume | verify | 4 | 60 | 3 |
| `autonomous` | assume | none | 8 | 100 | 4 |

Other defaults: depth 1, lease 10 minutes, idle nudge 3 minutes, await 120 seconds, debounce 2 seconds, unlimited token/USD budget. `risk: "high"` overrides the preset to ask + verify. A preset change is a config event and does not rewrite existing tasks.

## Monitoring UI

Open the **AgentKaban** panel from the session side panel, the titlebar item, or the command palette. The panel is session-scoped and follows the lead session.

- **Board rail:** one entry per board in the project directory, with counts for running, waiting, done, and failed.
- **Header:** board id, project, status, preset, concurrency, budget, and halt/resume.
- **DAG canvas:** lead node, task nodes colored by status, dependency edges, critical path, and lock/worktree badges.
- **Task drawer:** assigned agent, description, goal, live progress, acceptance checks, result digest and summary, question with options and recommendation, verification evidence, lease, attempt, isolation, changes, artifacts, and log tail. The board shows the assigned agent, description, goal, and live progress for every task.
- **Event stream:** live `board.status`, `task.created`, `task.status`, `task.note`, and `budget` events, with immediate events highlighted.
- **Controls:** answer, retry, cancel, halt, resume, and preset.
- **Settings:** preset, debounce, concurrency, and board defaults.

There is no New Task button. The lead owns delegation; the UI is for monitoring and intervention.

## Automation

Owner pull requests are reviewed by an OpenCode agent, documented, checked, approved, and squash-merged automatically. Code merges create a patch release; add `release:minor` or `release:major` for a larger bump. Add `skip-auto-merge` to keep a pull request manual, or `skip-release` to merge without releasing. See [Repository automation](docs/automation.md) for the guardrails and manual controls.

## Development

```bash
npm install
npm run build        # writes dist/gui-experimental.cjs
npm run dev          # rebuild the GUI on change
npm run typecheck
npm test
```

Register a development checkout without installing or building:

```bash
node scripts/install.mjs --project . --no-build
```

Run one test file from the repository root:

```bash
node node_modules/vitest/vitest.mjs run test/store-log.test.ts
```

### Architecture

```text
src/
  core/       contracts: types, events, reducer, state, config, glob, paths, ids, ports
  store/      event log, snapshot, recovery, board store, board.md export
  engine/     locks, scheduler, leases, budget, policy, brief, notifier, verifier, manager
  host/       OpenCode session and worktree adapters
  tools/      schemas, response helpers, lead tools, worker tools
  plugin/     plugin entry, hooks, RPC registration
  gui/        AgentKaban desktop UI (Solid)
test/         unit, property, crash, simulation, integration
docs/agentkaban/
```

The event log is the only writer of board state. Host SDK calls stay in `src/host/`; the UI talks to the manager through RPC.

## Documentation

- [Build contract](docs/agentkaban/CONTRACTS.md)
- [Lead prompt](docs/agentkaban/lead-prompt.md)
- [Capability matrix](docs/agentkaban/capability-matrix.md)
- [Benchmark](docs/agentkaban/benchmark.md)

## Troubleshooting

- **Plugin is not listed:** confirm the checkout path is in the `plugins` array of the global or project `opencode.json(c)`, then reload OpenCode.
- **The panel is empty:** open a session first. Boards are keyed by lead session; a new session creates a new board on first delegation.
- **The GUI does not load:** `dist/gui-experimental.cjs` is missing. Run `npm run build`.
- **Workers do not start:** check that the worker agent id exists in your OpenCode config, that the board is not paused, and that the token/USD budget is not exhausted.
- **A task is stuck in `waiting_lead`:** read its question with `kaban_get`, answer with `kaban_answer`, or retry/cancel it from the UI.
- **The board paused:** recovery found a corrupt log, a sequence gap, or a snapshot mismatch. Inspect `.agentkaban/boards/<board-id>/`; do not resume on broken state.

## License

MIT
