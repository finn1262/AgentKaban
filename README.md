# OpenKaban

Agent-managed Kanban boards for **OpenCode Desktop** and **OpenCode Rune**. Each project gets a plain-Markdown `.openkaban/` board. A planner turns intent into prioritized tasks, a dispatcher hands ready tasks to sub-agents, and anything an agent cannot decide lands in **Needs Review** instead of stalling the board.

> Status: v0.1, working prototype. The GUI plugin API is experimental; this plugin pins its behavior to the installed OpenCode version's SDK.

## What it does

- Project-scoped board stored as Markdown in `<project>/.openkaban/`.
- `inbox -> ready -> in_progress -> done` with `needs_review`, `blocked`, and `cancelled` lanes.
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
3. If the board is not enabled yet, click **Enable OpenKaban for this project**. This creates `.openkaban/` with `config.yml`, `tasks/`, `activity/`, and a generated `.gitignore`.
4. Type a task or a goal into the quick-add field. It lands in **Inbox**.
5. Click **Triage inbox** (or let auto-triage run in Balanced/Autonomous). The planner creates and prioritizes tasks.
6. The dispatcher runs ready tasks in child sessions. Workers finish by calling exactly one of `openkaban_complete`, `openkaban_ask`, or `openkaban_block`.
7. Answer anything in **Needs Review**. Answers resume the task; sign-offs finish it.
8. Use the titlebar pill badge to see how many items need you, and **Pause** as the kill switch.

### Project switching

The selector in the board header lists projects known to the desktop app. The board is project-scoped even though the panel lives inside a session. Only projects with an enabled `.openkaban/` show a board; the **Enable** button scaffolds the selected project.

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
| `openkaban_update` | Planner: edit any field and promote to Ready; worker: edit only its own task, never status |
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

- `src/core/`: schema, frontmatter parser/serializer, store, state machine, locks, ID allocation, glob overlap. No OpenCode imports; unit-tested with Vitest.
- `src/server/`: engine (board manager, RPC, tools, dispatcher, planner, leases, guardrails) and plugin entry.
- `src/gui/`: host adapter surface. All SDK calls are in `definition.ts`, `setup.tsx`, and `board.tsx`; board data only flows through RPC.
- `scripts/install.mjs`: config installer.

The store is the only writer. Every mutation goes through a per-project in-process queue plus a `.openkaban/locks/board.lock` file for a second OpenCode process. Writes use temp-file + fsync + rename with Windows `EPERM`/`EBUSY` retries.

## Known limitations (v0.1)

- The engine runs only while OpenCode Desktop's background server is alive. Leases expire and work is recovered on the next start.
- The official desktop GUI API is experimental. The plugin pins `@opencode/plugin` `2.4.x`; a future app release may need adapter changes.
- The Rune board needs Rune contract **1.15+** for `Server:RpcAsync`. Older Rune builds show the server tools but no Rune board.
- The Rune board currently follows the routed session’s project. The official GUI has the project dropdown.
- There is no Automations navigation slot; the board is a side-panel tab + titlebar pill + command. The host adapter keeps this movable.
- Project switching reuses the desktop app's project list; a project that is not known to the app cannot be added from the panel.
- Budget accounting is approximate: it sums child-session `cost` into `.cache/spend.json` and blocks new dispatches when the daily cap is reached. It does not interrupt an in-flight session.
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
