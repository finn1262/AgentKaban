# AgentKaban on OpenCode (Rune)

AgentKaban has two desktop surfaces:

- **Electron / OpenCode Desktop**: `dist/gui-experimental.cjs`, built from `src/gui/`.
- **OpenCode (Rune)**: the native Luau panel in `rune/`.

Rune does not load Electron's `./gui-experimental` plugin API yet
([opencode-rune#1633](https://github.com/anomalyco/opencode-rune/issues/1633)).
The server part of AgentKaban is unchanged and still owns the board; the Rune
panel talks to it over the existing `agentkaban.board` RPC.

## Install

Run the normal installer:

```sh
node scripts/install.mjs
```

On Windows it copies `rune/` to:

```text
%APPDATA%\rune-opencode\plugins\agentkaban\
```

On macOS and Linux it uses the Rune data directory for the platform. Then:

1. Restart Rune.
2. Open **Settings > Extensions > Plugins**.
3. Enable **AgentKaban**. Rune asks once, with the folder and its SHA-256.

Skip the Rune copy with `node scripts/install.mjs --no-rune` or
`install.ps1 -NoRune`.

## What the panel provides

- A compact two-row header: title, a three-button view-mode selector, board
  status, preset, refresh and halt/resume on row 1; board name and short id
  with compact count badges on row 2; a thin decorative status meter under
  them.
- Three view modes: **This session** (the strict default), **All sessions**
  (an aggregate traditional kanban across every live board in the folder), and
  **Specific** (one picked board in the split list and detail view).
- A grouped task list ordered for attention: Waiting for you, Running, Queued,
  Finished. Rows wrap the title instead of truncating it and show the status,
  assigned agent, attempts, risk, dependencies, waiting reason and the worker's
  one-line progress with a thin progress bar.
- An independently scrolling detail pane with a top action row. Below the
  actions come Doing now, Question, Result, Description, Goal, Agent, Execution
  and recent events.
- One component tree with two layouts: a 320px task list beside a flexible detail
  pane at 760px and wider (outside mobile placement), and a single stacked
  scrolling column below that.
- Boards for the current folder. This session mode selects only the board
  owned by the current session; specific mode adds an always-visible Session
  picker.
- Task detail: optional task `description`, goal, a Doing now card (summary,
  step, percent and updated time from `task.progress`), an agent card (id / name
  / mode / model / description resolved from `board.agents`), question and
  options, result digest/summary, changes and checks.
- Compact per-agent board summary: each agent's name plus running / done task
  counts, so the lead sees which sub-agent owns what at a glance.
- Actions: answer, retry, cancel, halt/resume, open worker session.
- Recent events for the board.
- A titlebar summary pill, `/kaban`, and **Ctrl/Cmd+Shift+K**.

The dependency graph and the full Electron settings page are not ported yet.

## View modes

The header has a three-button selector: **This session**, **All sessions** and
**Specific**. The mode lives in panel state, so switching views does not restart
the panel or reload the folder. The default is **This session**, and the panel
resets to it when the folder or OpenCode session changes.

### This session (default)

Shows only the board whose id equals the panel's `sessionId` (the lead session
that opened the panel). It never falls back to another board in the folder.

- If the board exists, the normal split or stacked task list and detail render.
- If no board matches, the body shows **No board for this session**. When other
  live boards exist in the folder, a primary **View all sessions** button calls
  `setMode("all")`; otherwise the empty state explains that the board appears
  once the session starts delegating with the kaban tools. Refresh stays
  available.

This strict rule prevents a new session from silently showing another lead's
tasks.

### All sessions

An aggregate, traditional kanban board built from every non-archived board in
the current folder. The panel fetches `boards(directory)` once and then one
board detail per live board, preserving the RPC order (newest updated first).
Archived boards are omitted; the header may show how many were hidden.

- **Sessions strip** - a full-width row labelled `Sessions` with the live board
  count and one small ghost button per board. The label reads
  `<board name> . <n> running . <n> waiting . <n> tasks`, using only the parts
  that are non-zero. Pressing a chip opens that board in specific mode. The
  strip scrolls horizontally on wide panels and wraps on narrow ones.
- **Lanes** - five columns, in this order:

  | Lane | Statuses | Hint | Tone |
  | --- | --- | --- | --- |
  | Needs you | `waiting_lead` | waiting on you | warning |
  | Running | `running` | in flight | accent |
  | Queued | `ready`, `pending` | ready to start | info |
  | Done | `done` | shipped | success |
  | Failed | `failed`, `cancelled` | needs attention | danger |

  Each lane header has a 3px tone rule, the label, a count badge and the hint.
  The lane keys are `column-waiting_lead`, `column-running`,
  `column-queued`, `column-done` and `column-failed` so the preview and
  tests can find them.
- **Wide layout** - at 760px and wider (outside mobile placement) the lanes sit
  in one non-wrapping horizontal scroller. Each lane is a fixed 300px column
  with its own vertical card scroller, so only the cards scroll.
- **Narrow layout** - below 760px the lanes stack inside one vertical page
  scroller, with their cards inline. There is still only one scroll region.

Cards are real buttons: pressing one opens that task in specific mode with the
task selected. Each card shows, in order:

- the task id in mono, a board chip with the board name and short id, a priority
  badge when priority is above zero, and `high risk` when relevant;
- the wrapped title, never truncated;
- the assigned agent as `@name`, the status word, and an attempt badge when the
  attempt is above one;
- the waiting reason in the warning colour when present;
- the one-line progress summary with a 3px progress bar when
  `task.progress.percent` exists;
- a footer with dependencies (`after T-1, T-2`) and the relative updated time.

Sorting inside a lane is priority ascending, then `created_at`, then id. Done
and failed lanes cap at 40 cards and append
`+N more in session boards`, so old history cannot make the board unusable.

A lane with no tasks shows a quiet `Nothing here` line. If any board detail
failed to load, a warning line above the lanes says
`N session boards could not be read.` and the loaded boards still render. If
the folder has no live boards at all the body shows **No sessions on the
board**; when every board is archived it says so explicitly. All mode never
shows the board-specific action buttons.

### Specific

The existing split list and detail view for exactly one board. The board picker
is always in the header in this mode - even when the folder has one board - and
its label is **Session**. Changing the picker calls `selectBoard`, which keeps
the panel in specific mode. Specific keeps the current board when it is still
valid, then falls back to the session board, then the first live board.

Chips in the all-sessions strip and cards in the all-sessions lanes both switch
to specific mode through `openBoard` / `openTask`; `openTask` also selects
the pressed task.

## Layout

The panel is a full-height column: a compact header, then a body that fills the
remaining height. This session and specific modes use a split or a stack; both
render the same task list and detail components. All sessions replaces the body
with the aggregate kanban. In split mode the page itself never scrolls: each
pane owns its own scroll.

```text
┌ AgentKaban ────────────────────────────────────────────────────────────┐
│ AgentKaban [This|All|Specific] [Active] [Balanced v] [Refresh] [Halt]  │
│ agentkaban · dd1e    [7 tasks] [1 run] [1 wait] [2 done] [3 failed]    │
│ ▓▓▓▓▓▓▓▓░░░░░░░░░░░░░░░░░░  status meter, 4px, decorative              │
├────────────────────────┬───────────────────────────────────────────────┤
│ Tasks [7] attention    │ T-3  Rework the Rune panel layout   [Running] │
│ first                  │ [Retry] [Cancel task] [Open worker session]   │
│                        │                                               │
│ Waiting for you [1]    │ Doing now                                     │
│ ▸ T-4  Answer the ...  │ Rewriting the header and task list            │
│   waiting · general    │ Step: layout        45%   ▓▓▓▓▓░░░░░          │
│   · summary ...   45%  │ Updated 12:34:56 UTC                          │
│   ▓▓▓▓▓░░░░░░░░        │ ──────────────────────────────────────────    │
│ Running [1]            │ Question                                      │
│ ▸ T-3  Rework ...      │ ...                                           │
│ ...                    │ Result · Description · Goal · Agent ...       │
│ ▲ scrolls on its own   │ ▲ scrolls on its own                          │
└────────────────────────┴───────────────────────────────────────────────┘
   320px fixed list                           1px divider   flexible detail
```

`[This|All|Specific]` is the mode selector with the full labels **This
session**, **All sessions** and **Specific**. All sessions drops the split and
renders one aggregate board:

```text
┌ AgentKaban ────────────────────────────────────────────────────────────┐
│ AgentKaban [This|All|Specific]                  [Refresh]              │
│ All sessions [3]   [12 tasks] [4 run] [2 wait] [5 done] [1 failed]     │
│ ▓▓▓▓▓▓▓▓▓▓▓▓░░░░░░░░░░░░░  status meter, 4px, decorative              │
├────────────────────────────────────────────────────────────────────────┤
│ Sessions [3]  [AgentKaban . 1 running . 2 tasks] [Rune . 3 tasks] ...  │
│ ┌ Needs you 2 ┐ ┌ Running 1 ┐ ┌ Queued 3 ┐ ┌ Done 5 ┐ ┌ Failed 1 ┐    │
│ │ T-5 ...     │ │ T-2 ...   │ │ T-6 ...  │ │ T-1... │ │ T-9 ...  │    │
│ │ ▲ cards     │ │ ▲ cards   │ │ ▲ cards  │ │ ▲ cards│ │ ▲ cards  │    │
│ └─────────────┘ └───────────┘ └──────────┘ └────────┘ └──────────┘    │
└────────────────────────────────────────────────────────────────────────┘
```

The lanes scroll horizontally as a group on wide panels; each lane's card list
scrolls vertically. On narrow panels the lanes stack inside one page scroller.

### Breakpoint

```text
wide   = props.placement ~= "mobile" and props.width >= 760
narrow = otherwise
```

- `props.width` is the panel's own width, not the window's. A wide window with
  a narrow side panel is narrow; a 1000px panel opened on its own is wide.
- Wide: a fixed 320px list (`w = 320`, no shrink), a 1px vertical divider, and
  a detail pane that takes the rest (`grow = 1`, `shrink = true`, `minW = 0`).
  The row and both panes fill the body height (`h = "full"`, `minH = 0`,
  `clip = true`).
- Narrow: one scrolling column that renders the task list, a divider, then the
  detail. The inner pane scrolls are disabled here, so there is one scroll
  region rather than nested scroll traps.
- Do not put a shared page scroll around both panes in split mode. Two
  independent scrolling regions are what keep a 320px list usable next to a
  long detail.

### Header

Two compact rows plus a 4px meter, then a divider. Below 700px (or in mobile
placement) the counts take a third short row instead of wrapping row 2.

- Row 1: `AgentKaban` title, the view-mode selector (This session, All
  sessions, Specific), board status pill in session/specific mode, spacer,
  preset select in session/specific mode, Refresh, and Halt (Resume while
  paused) in session/specific mode. The active mode button is primary; the
  other two are ghost. Every mode button carries help text.
- Row 2, session mode: board name and short id, the paused reason when present,
  spacer, then count badges. No Session picker.
- Row 2, specific mode: board name and short id, the paused reason when present,
  spacer, the always-visible Session picker (even with one board), then count
  badges.
- Row 2, all mode: `All sessions`, the live session count, a hidden-archived
  hint when relevant, spacer, then aggregate count badges. No board name,
  preset, status pill, Session picker, Halt or Resume.
- Header counts and the 4px meter use `env.tasks()` in session/specific mode
  and every `env.allDetails()[i].tasks` entry flattened in all mode.
- The preset appears exactly once, as the row-1 select. Do not repeat
  "preset balanced" (or any preset name) as text elsewhere.
- Board name is `board.project` when the payload has one, otherwise the folder
  name, followed by the short board id. The full directory is the tooltip. Never
  show a lone folder name.
- Counts are compact badges: tasks, running, waiting, done, failed. Every count
  stays available as text.
- The status meter is a 4px rounded bar segmented by waiting / running / done /
  failed / queued counts with semantic tokens. It is decorative and must never
  be the only place a count appears.

### Task list

In session and specific modes the list is the fixed 320px pane in the split
layout. It starts with `Tasks`, a count and an "attention first" caption; the
task rows scroll with the pane. All sessions uses the kanban lanes instead.

Groups, in order:

1. **Waiting for you** - `waiting_lead`.
2. **Running** - `running`.
3. **Queued** - `ready` and `pending`.
4. **Finished** - `done`, `failed` and `cancelled`.

Empty groups are omitted. Within a group, sort by `priority` ascending, then
`created_at` ascending, then `id`. Group headers are the words above plus a
count badge.

Each row is one compact block, keyed `task-<id>`, with `role = "button"`,
`focusable = true` and `help` set to the task description or goal:

- Title first: 13 medium, full width, `wrap = true`. Never truncate a task title.
- Meta line: the task id in mono, the agent display name resolved from
  `board.agents` (falling back to `task.agent`), the status word in its status
  colour, an attempt badge when `attempt > 1`, and a high-risk word.
- Extra line when dependencies or a waiting reason exist: dependencies as
  `after T-1, T-2` and the waiting reason in the warning colour.
- Progress line, when `task.progress` exists: the summary on one line
  (ellipsised), then a thin 3-4px progress bar on `surface-4` filled with
  `accent` and a `NN%` label. When only a summary exists there is no bar.
  Percent is clamped to 0-100.
- Done and cancelled rows are dimmed; the status word stays readable.

Selection uses a `surface-selected` fill, a 3px accent rule at the left and a
strong border. Selecting a row changes only the detail pane; it does not
reorder the list.

### Detail

With no selected task the pane shows a centered "Select a task" empty state. On
load and refresh the panel still auto-selects the first waiting or running task.
The pane scrolls on its own and caps its content at roughly 760px wide.

The header is the task id in mono, the status pill, the title (16-17 semibold,
wrapping), then a chip row for agent, priority, isolation, autonomy, attempt,
high risk and dependencies.

The top action row sits directly under the header, before any task content:

- **Retry** for done, failed or cancelled tasks.
- **Cancel task** for any task that is not done, failed or cancelled.
- **Open worker session** when `task.session` exists.

Buttons disable while an action is in flight (`env.busy()`).

Sections, in order:

1. **Doing now** - from `task.progress`: summary, step, percent as a bar, and
   the updated time. Omitted when there is no progress.
2. **Question** - `questionSection` for `waiting_lead`: question text, option
   badges, the recommended option and the Answer button.
3. **Result** - `resultSection` when `task.result`: digest, summary, changes
   and verification checks with pass/fail text.
4. **Description** - `task.description` when present.
5. **Goal** - `task.goal`.
6. **Agent** - name, id, mode, model and description from `board.agents`,
   falling back to `task.agent`.
7. **Execution** - dependencies, isolation, autonomy, lease/session when
   present, and the task's updated time.
8. **Recent events** - `eventList`, newest first, last 8, compact.

Prefer section labels, spacing and `ui.divider` over nesting every section in a
bordered card. Question and Result stay distinct tinted cards.

### States and accessibility

- Loading, no-board, error (including an unreadable or corrupt board payload)
  and paused states keep their existing boxes. Paused swaps Halt for Resume and shows the
  pause reason in the header.
- Empty states are mode-aware:
  - **This session** with no matching board shows `No board for this session`.
    When other live boards exist, a primary **View all sessions** button calls
    `setMode("all")`; otherwise the guidance points at the kaban tools. Refresh
    stays available, and no other board is ever shown in this mode.
  - **Specific** with no board selected shows `No session board selected`; an
    empty folder shows `No AgentKaban boards in this folder`. Both keep
    Refresh.
  - **All sessions** with no live boards shows `No sessions on the board` with
    guidance; if every board is archived it says so. A lane with no tasks shows
    `Nothing here`, and a partial read adds the failed-board warning line above
    the lanes.
- Status is always a word in a pill or badge, never colour alone. Counts,
  percent and group membership all have text labels.
- Task rows are `role = "button"`, focusable and labelled. Selection is marked
  visually and by the detail pane.
- Wrapped titles and the 320px list are the contract. If a change only fits by
  truncating titles or widening the list, change the layout instead.

## Board payload fields used by the panel

The `agentkaban.board` board snapshot includes, in addition to tasks, events
and locks:

- `agents`: `{ id, name, description?, mode, hidden, model? }[]`. `model`, when
  present, is `{ providerID, id, variant? }`. The panel resolves a task's
  assigned agent (`task.agent`) against this array for display name, mode,
  model and description, and falls back to the raw `task.agent` value when no
  matching agent is listed.
- Each task may carry `description?: string`, an optional lead-facing summary
  distinct from `goal`.
- Each task may carry `progress?: { summary, step?, percent?, updated_at }`,
  the worker's latest live update ("doing now"). `summary` is a short current
  description; `step` is an optional short phase or next step; `percent` is an
  optional 0-100 completion estimate; `updated_at` is epoch milliseconds. It
  is replaced, not appended, and cleared when a new attempt starts.

## Architecture

```text
rune/
  plugin.toml   Rune manifest (contract 1.15, id agentkaban)
  init.luau     state, polling, actions, command/panel/titlebar contributions
  api.luau      Server:RpcAsync wrapper for agentkaban.board
  view.luau     the panel UI, header and split/stacked bodies
  kanban.luau   the aggregate all-sessions lanes, cards and sessions strip
```

Rune 1.0 sends the RPC input as the raw request body; the OpenCode server expects
`{ "input": ... }`. `api.luau` detects the resulting `rpc.invalid_input` and
retries with the envelope, so the same panel keeps working when the host starts
wrapping it itself.

The panel calls:

```text
POST /api/rpc/agentkaban.board/boards
POST /api/rpc/agentkaban.board/board
POST /api/rpc/agentkaban.board/answer
POST /api/rpc/agentkaban.board/retry
POST /api/rpc/agentkaban.board/cancel
POST /api/rpc/agentkaban.board/halt
POST /api/rpc/agentkaban.board/resume
POST /api/rpc/agentkaban.board/setPreset
POST /api/rpc/agentkaban.board/summary
```

It refreshes every 5 seconds while the panel is visible and every 15 seconds for
the titlebar summary. Server-side board events remain the source of truth; the
panel just reads the current snapshot.

## Development

Load the folder directly without installing or trusting it:

```sh
opencode-desktop --plugin-dir "<repo>/rune"
```

Headless checks (same renderer as the window):

```sh
# Does the titlebar pill register?
opencode-desktop --plugin-dir "<repo>/rune" --scene session --tree out/tree.json --at 2

# Open the panel and dump its tree
opencode-desktop --plugin-dir "<repo>/rune" --scene session \
  --script open.json --tree out/panel.json --snap out/panel.png --at mark:end
```

`open.json`:

```json
{"events":[{"t":0.5,"type":"tap","key":"plugin-titlebar-agentkaban.summary"},{"t":2.5,"type":"mark","name":"end"}]}
```

The `session` scene is a fixture with no server, so the panel correctly shows
"This window has no server" there. Use a real window to exercise the RPC.

### Preview harness

`scripts/preview-rune-panel.mjs` renders the real `rune/view.luau` with sample
board data, so layout changes can be screenshotted without a live server:

```sh
node scripts/preview-rune-panel.mjs
```

It copies `rune/view.luau`, `rune/kanban.luau` plus the fixtures in
`scripts/rune-preview/` into a temporary plugin directory, runs the installed
Rune desktop binary three times and writes:

```text
out/rune-panel-split.png      1000px, session mode, split body
out/rune-panel-split.json
out/rune-panel-stacked.png    620px, session mode, stacked body
out/rune-panel-stacked.json
out/rune-panel-all.png        about 1200px, all mode, aggregate kanban
out/rune-panel-all.json
```

The harness reads the side-panel width out of each element tree and fails if
the split body is under 760px, the stacked body is 760px or wider, or either
session body is not the expected one. The all-sessions tree must contain
`kanban-all`, all five lane keys (`column-waiting_lead`, `column-running`,
`column-queued`, `column-done`, `column-failed`), a card from a non-primary
board and the `All sessions` header.

The sample data covers every task status, a waiting question, running progress,
a finished result, the agent catalog and long titles. For the all preview it
provides at least two boards and tasks in several lanes. The preview plugin
supplies its own `env`, so the session fixture renders sample data instead of
the no-server box. The script needs no server access; it exits non-zero with a
clear message when Rune is not installed. Set `KEEP=1` to keep the generated
preview plugin.
