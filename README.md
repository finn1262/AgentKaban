# OpenKaban

Agent-managed Kanban boards for **OpenCode Desktop** and **OpenCode Rune**. Each project gets a plain-Markdown `.openkaban/` board, and the desktop board shows every project in one place — the way T3 Code's task board groups work across projects instead of tying it to one session. A planner turns intent into prioritized tasks, a dispatcher hands ready tasks to sub-agents, and anything an agent cannot decide lands in **Needs Review** instead of stalling the board.

> Status: v0.2.1. The desktop board is project-wide, task creation supports rich fields and file attachments, and tasks can be edited in place. The GUI plugin API is experimental; this plugin pins its behavior to the installed OpenCode version's SDK.

## What it does

- Project-scoped boards stored as Markdown in `<project>/.openkaban/`, aggregated by a desktop board with **All projects** and a project rail.
- `inbox -> ready -> in_progress -> done` with `needs_review`, `blocked`, and `cancelled` lanes.
- Rich task composer: description, priority, type, risk, assignee, labels, `touches`, dependencies, and file attachments.
- Attachments are copied into `.openkaban/attachments/<task-id>/` and handed to workers with absolute paths.
- Inline task editing, search, Needs-you / Running filters, drag-and-drop, and a project-level pause switch.
- Planner agent decomposes Inbox goals into tasks with priority, dependencies, `touches` globs, labels, risk, and assignee.
- Dispatcher creates child sessions, gives each worker a task brief and a strict terminal-tool contract, and never runs two tasks whose `touches` globs may overlap.
- Needs Review cards ask the user a question, offer options, mark a recommended default, and can auto-apply a normal-risk default after a timeout.
- Autonomy presets (Strict / Balanced / Autonomous) change only soft limits. Hard guardrails stay on: depth limit, creation rate limit, attempt cap, per-task lease, kill switch, path confinement, high-risk always escalates.
- Windows-friendly atomic writes, CRLF-tolerant parser, external-edit adoption (humans win), stale-revision rejection, and invalid-file quarantine.

## Install on another device

### Windows one-liner

```powershell
irm https://raw.githubusercontent.com/finn1262/openkaban/main/install.ps1 | iex
```

### macOS / Linux one-liner

```bash
curl -fsSL https://raw.githubusercontent.com/finn1262/openkaban/main/install.sh | bash
```

Both clone into `~/.local/share/openkaban`, run `npm install`, build the GUI bundle, register the plugin in the global `~/.config/opencode/opencode.json(c)`, and — when OpenCode Rune is detected — install the Luau board into `%APPDATA%\rune-opencode\plugins\openkaban`.

### From a clone

```bash
git clone https://github.com/finn1262/openkaban.git
cd openkaban
npm install
npm run build
npm run setup:plugin        # add this checkout to global opencode.json(c)
```

Useful installer flags:

```bash
node scripts/install.mjs --global             # default
node scripts/install.mjs --project .          # project-local opencode.json(c)
node scripts/install.mjs --global --no-build  # skip npm install/build checks
node scripts/install.mjs --global --uninstall # remove the plugin entry
node scripts/install.mjs --global --rune      # force-install the Rune Luau board
node scripts/install.mjs --global --no-rune   # skip the Rune board
```

Restart or reload OpenCode Desktop after installing.

Existing v0.1 task files load unchanged; tasks without an `attachments` field simply have no attachments.

### OpenCode Rune

Rune does **not** load the official `./gui-experimental` bundle. It uses its own Luau plugin system, so OpenKaban ships two frontends:

- the OpenCode server plugin: tools, dispatcher, planner, file store, RPC;
- a Rune Luau board in `rune-plugin/` that calls the same RPC.

The installer copies the Luau board to:

```text
%APPDATA%\rune-opencode\plugins\openkaban
```

After a full restart, Rune shows **Enable plugin "OpenKaban"?** — click **Enable**. Then use the **OpenKaban** side-panel tab, the titlebar pill, or **OpenKaban: open board** in the command palette. If Rune was already running when you installed, also check **Settings → Extensions → Plugins → Reload**.

## Use

1. Open a project and a session.
2. Open the **OpenKaban** tab from the session side-panel **+** menu, the titlebar pill, or the command palette (**OpenKaban: open board**). On Rune, enable the Luau plugin first when prompted.
3. The header opens on **All projects**. Enable a project from its rail or with **Enable OpenKaban for this project**. This creates `.openkaban/` with `config.yml`, `tasks/`, `attachments/`, `activity/`, and a generated `.gitignore`.
4. Click **New task**. Add a title, description, priority, type, risk, assignee, labels, `touches`, dependencies, and any files. It lands in **Inbox**.
5. Click **Triage inbox** (or let auto-triage run in Balanced/Autonomous). The planner creates and prioritizes tasks.
6. The dispatcher runs ready tasks in child sessions. Workers finish by calling exactly one of `openkaban_complete`, `openkaban_ask`, or `openkaban_block`.
7. Answer anything in **Needs Review**. Answers resume the task; sign-offs finish it.
8. Use the titlebar pill badge to see how many items need you, and **Pause** as the kill switch.

### Project-wide board

The board is no longer tied to the session it is opened from. It remembers its last scope, starts on **All projects**, and can be narrowed with the selector or the project rail. Cards in All-projects mode carry a project badge, and drag targets include the project, so identical task ids in two projects never collide.

**Add project** opens a folder picker and enables OpenKaban for a directory that is not in the OpenCode project list yet. Manually added projects are remembered. Only projects with a `.openkaban/config.yml` show a board.

Agent tools follow the calling session's project, not the panel's current scope, so a worker spawned in project A still reads and writes project A's board. Each enabled project keeps its own autonomy, pause switch, concurrency, budget and agent settings; the aggregate board never overrides them.

### Composer and files

The New task dialog supports markdown details, priority P0–P3, task/goal type, normal/high risk, assignee, labels, `touches` globs, dependency ids, and attachments. Use **Add files** to open the desktop picker or drop files onto the dialog. The server copies files into the task's attachment folder, deduplicates names, and records size and MIME type in frontmatter. The task detail dialog can add or remove attachments later.

Attachments are project files, so they are visible to workers and are committed with the board unless you ignore `.openkaban/attachments/` yourself. There is a per-file limit of 50 MB and a per-task limit of 20 attachments.

### Settings

On Rune, OpenKaban also appears as a full-width sidebar row under **New session** (Rune’s plugin API has no insertion point between its built-in Automations and New session rows, and no top-level page/route contribution). Clicking that row opens and focuses the board panel instead of toggling it off.

On the official desktop GUI, **Settings > OpenKaban** edits autonomy, pause state, auto-triage, concurrency, creation rate, depth, attempt cap, daily budget, lease length, planner/worker agents, and labels that require sign-off. The Rune board exposes Plan / Pause / + Task in the panel; its settings live in `.openkaban/config.yml`.

## Agent interface

The server part registers an `openkaban` tool namespace:

| Tool | Purpose |
| --- | --- |
| `openkaban_list` | List tasks, optionally filtered by status/label/assignee |
| `openkaban_get` | Read one task; omitting `id` reads the worker's leased task |
| `openkaban_create` | Planner: create a task or goal in Inbox |
| `openkaban_update` | Planner: edit any field and promote to Ready; worker: edit its own task and make legal worker status moves |
| `openkaban_ask` | Ask the user; moves the task to Needs Review |
| `openkaban_complete` | Terminal: finish with a Result |
| `openkaban_block` | Terminal: mark blocked with a reason |
| `openkaban_comment` | Append a note to the task/activity log |

Tool paths are confined to the current project. A worker session can only act on the task its lease belongs to.

## Files

```text
.openkaban/
  config.yml            board settings; commit it
  tasks/
    OK-0042-add-rate-limiting.md
  attachments/
    OK-0042/            files copied from the New task dialog
  activity/
    2026-11.jsonl       append-only event log
  ids/                   ID reservation markers; gitignored
  locks/                 cross-process write lock; gitignored
  .cache/                spend + derived state; gitignored
  _invalid/              quarantined files; gitignored
  .gitignore             generated
```

Task files use frontmatter and two body sections:

```markdown
---
id: OK-0042
title: Add rate limiting to /api/upload
status: ready
priority: 1
priority_locked: false
kind: task
created_by: agent:plan
assignee: backend
parent: null
depends_on: [OK-0041]
touches: ["src/api/upload/**"]
labels: [api, security]
attachments:
  - name: upload-burst.png
    path: .openkaban/attachments/OK-0042/upload-burst.png
    size: 40213
    mime: image/png
risk: normal
revision: 7
lease: null
review: null
blocked_reason: null
created: 2026-11-30T10:00:00Z
updated: 2026-11-30T10:42:00Z
---

## Goal
Human- and agent-readable description and acceptance criteria.

## Result
Filled by the worker on completion.
```

Status is frontmatter, not a folder, so links and Git history stay stable. External edits in Obsidian or an editor are adopted as truth; stale tool/GUI writes are rejected with a revision error.

## Development

```bash
npm install
npm run build        # writes dist/gui-experimental.cjs
npm run dev          # rebuild GUI on change; OpenCode reloads the GUI live
npm run typecheck
npm test
```

The package ships three parts from one directory:

- `.` -> `src/server/index.ts`: plugin entry, tools, RPC, dispatcher.
- `./rpc` -> `src/rpc.ts`: typed RPC contract.
- `./gui-experimental` -> `dist/gui-experimental.cjs`: Solid GUI bundle built by the OpenCode Vite preset.
- `rune-plugin/`: the Rune Luau window half. It is copied to Rune’s plugin folder by the installer and calls the server RPC with `Server:RpcAsync`.

### Architecture

- `src/core/`: schema, frontmatter parser/serializer, store, attachment copy/cleanup, state machine, locks, ID allocation, glob overlap. No OpenCode imports; unit-tested with Vitest.
- `src/server/`: engine (project-scoped board manager, cross-project RPC, tools, dispatcher, planner, leases, guardrails) and plugin entry. Agent tools resolve the caller session's project; the GUI can read any project through trusted RPC.
- `src/gui/`: host adapter surface. All SDK calls are in `definition.ts`, `setup.tsx`, and `board.tsx`; board data only flows through RPC. The board uses a global selected-scope store and a global compose request store.
- `scripts/install.mjs`: config installer.

The store is the only writer. Every mutation goes through a per-project in-process queue plus a `.openkaban/locks/board.lock` file for a second OpenCode process. Writes use temp-file + fsync + rename with Windows `EPERM`/`EBUSY` retries.

## Known limitations (v0.2.1)

- The engine runs only while OpenCode Desktop's background server is alive. Leases expire and work is recovered on the next start.
- The official desktop GUI API is experimental. The plugin pins `@opencode/plugin` `2.4.x`; a future app release may need adapter changes.
- The Rune board needs Rune contract **1.15+** for `Server:RpcAsync`. Older Rune builds show the server tools but no Rune board.
- The Rune board now has an All-projects scope, project select, aggregate cards and a shared Needs-you count. Its task dialog still creates title-only tasks and cannot attach files yet; the rich composer and attachments live in the official desktop GUI.
- There is no Automations navigation slot; the board is a side-panel tab + titlebar pill + command. The host adapter keeps this movable.
- The desktop board can add any folder through **Add project**, even if OpenCode does not list it. The settings page still edits the current routed project unless a project is selected on the board.
- Budget accounting is approximate: it sums child-session `cost` into `.cache/spend.json` and blocks new dispatches when the daily cap is reached. It does not interrupt an in-flight session.
- Attachments are copied, not linked. Editing the original file after attaching does not update the task copy.
- The attempt counter is in memory; after a full process restart, an expired lease is surfaced for review rather than silently retried forever.
- `touches` overlap detection is conservative: two globs with intersecting static prefixes serialize even when the actual file sets may not overlap.
- Dispatch uses the configured `planner_agent`/`worker_agent` ids; make sure those agents exist in your OpenCode config.

## Troubleshooting

- **Plugin not listed:** check that the absolute path is in `~/.config/opencode/opencode.json(c)` and that `dist/gui-experimental.cjs` exists. Run `npm run build`.
- **Rune has no enable option:** Rune discovers Luau plugins from `%APPDATA%\rune-opencode\plugins`. Check that `plugins\openkaban\plugin.toml` exists, restart Rune fully, and look for the **Enable plugin "OpenKaban"?** prompt. The server plugin in `opencode.json` is separate and has no Rune toggle.
- **OpenKaban icon does nothing:** open a project session first; a side panel needs a session. The titlebar pill opens the board for the current session.
- **Worker tasks do not start:** check the planner/worker agent ids in Settings, the Pause switch, and the daily budget. Failed spawns raise a Needs Review failure card.
- **Board missing after switching:** enable that project from the board header.
- **Windows file lock:** close editors that hold exclusive locks; the store retries `EPERM`/`EBUSY` and quarantines genuinely unparseable files.

## Documents

- [Architecture spec](docs/openkaban-spec.md)
- [Implementation plan](docs/openkaban-implementation-plan.md)

## License

MIT
