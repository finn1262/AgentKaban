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

- A compact two-row header: title, board status, preset, refresh and halt/resume
  on row 1; board name and short id with compact count badges on row 2; a thin
  decorative status meter under them.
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
- Boards for the current folder, with the lead session's board selected by
  default and a board picker when the folder has more than one board.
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

## Layout

The panel is a full-height column: a compact header, then a body that fills the
remaining height. The body is either a split or a stack; both render the same
task list and detail components. In split mode the page itself never scrolls:
each pane owns its own scroll.

```text
┌ AgentKaban ────────────────────────────────────────────────────────────┐
│ AgentKaban [Active]                    [Balanced v] [Refresh] [Halt]   │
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

- Row 1: `AgentKaban` title, board status pill, spacer, preset select,
  Refresh, and Halt (Resume while paused).
- Row 2: board name and short id, the paused reason when present, spacer, the
  board picker when the folder has more than one board, then count badges.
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

The list is the fixed 320px pane in the split layout. It starts with `Tasks`, a
count and an "attention first" caption; the task rows scroll with the pane.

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
  view.luau     the panel UI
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

It copies `rune/view.luau` plus the fixtures in `scripts/rune-preview/` into a
temporary plugin directory, runs the installed Rune desktop binary twice (a
1000px panel that splits and a 620px panel that stacks) and writes:

```text
out/rune-panel-split.png
out/rune-panel-split.json
out/rune-panel-stacked.png
out/rune-panel-stacked.json
```

The harness reads the side-panel width out of each element tree and fails if
the split body is under 760px, the stacked body is 760px or wider, or either
body is not the expected one. The sample data covers every task status, a
waiting question, running progress, a finished result, the agent catalog and
long titles. The preview plugin
supplies its own `env`, so the session fixture renders sample data instead of
the no-server box. The script needs no server access; it exits non-zero with a
clear message when Rune is not installed. Set `KEEP=1` to keep the generated
preview plugin.
