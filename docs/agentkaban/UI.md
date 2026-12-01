# AgentKaban UI

The board is a **monitor and intervention surface** for one lead-owned delegation board.
The lead creates tasks; the UI never does. The UI answers questions, retries, cancels,
halts, resumes, changes the preset, and reads the graph, events, results and leases.
Everything shown comes from RPC (`src/rpc.ts`); the UI keeps no second copy of state.

Design direction: **dense technical calm**. Hairline borders, compact mono metadata,
muted surfaces, one accent, status colour used as a signal rather than decoration.
No imported fonts, no images, no network resources in `styles.css`.

## Layout

```
┌──────────────────────────────────────────────────────────────────────┐
│ akb-header                                                           │
│ [mark] AgentKaban      [chips...]              [halt][resume][sync]  │
│        project / board                                                │
├──────────┬─────────────────────────────────────┬─────────────────────┤
│ akb-rail │ akb-main                            │ akb-side            │
│ BOARDS   │ akb-graph                           │ EVENTS              │
│ ▸ board  │  toolbar: fit · zoom · critical     │ 12:04  task.status  │
│ ▸ board  │  ┌───────────────────────────────┐  │ 12:04  waiting_lead │
│ ▸ board  │  │ dot grid + DAG                │  │ 12:05  note         │
│          │  │  ○ lead → □ ready → ■ running │  │ ...                 │
│          │  └───────────────────────────────┘  │                     │
│          │                                     │ akb-section         │
├──────────┴─────────────────────────────────────┴─────────────────────┤
│                    akb-drawer (overlay, right, 430px)                 │
└──────────────────────────────────────────────────────────────────────┘
```

- **Panel**: host side panel `agentkaban`, default width 720. `.akb-root` fills the
  panel, `height: 100%`, `overflow: hidden`, two rows: header `auto`, body
  `minmax(0, 1fr)`.
- **Header**: 52px minimum. Brand left, status chips in a scrollable single row,
  actions right. Chips are allowed to scroll; actions never shrink. Preset is a ghost
  button or chip showing the current preset (`strict`/`balanced`/`autonomous`); it
  opens an accessible menu and calls `setPreset`. Halt is danger, resume is primary,
  refresh is a ghost icon button.
- **Body**: three columns when the panel is wide enough: rail `180px`, graph
  `minmax(0, 1fr)`, stream `256px`. The graph owns all remaining width.
- **Rail**: vertical board list, 42px rows, active row has a 2px accent bar.
  Each row is a real `<button>`, not a div.
- **Graph**: toolbar 36px, canvas fills the rest. The canvas has a 22px radial dot
  grid and a faint blue vignette. Graph nodes are SVG groups; the component controls
  positions and pan/zoom, CSS controls type, colour, borders and interaction.
- **Stream**: independently scrolling right column. A section title is sticky.
  Events are a two-column grid: 44px timestamp, flexible text.
- **Drawer**: absolutely positioned inside `.akb-root`, full height, right edge,
  width `min(430px, 100%)`. A translucent scrim pseudo-element covers the remaining
  panel. The drawer head is fixed; only `.akb-drawer-body` scrolls.
- **Density**: 12px body, 9–10px mono metadata, 4/6/8/10/12px spacing, 4–9px radii,
  1px `--akb-border-weak` rules. Avoid cards inside cards; use spacing and rules.

### Breakpoints

Responsiveness is measured two ways: `.akb-root` is a named inline-size container
(`container-name: akb`), so the 720px default panel reacts to its own width, and the
same thresholds are repeated as viewport media queries as a fallback.

| Panel / viewport width | Behaviour |
| --- | --- |
| `> 1100px` | Rail, graph and stream are three columns. |
| `<= 1100px` | Stream drops below the graph and spans rail + main; max height 260px; drawer narrows to 420px. |
| `<= 900px` | Body becomes one column: horizontal board rail, graph, then stream. Rail rows become 148–210px wide horizontal items. |
| `<= 620px` | Header wraps (chips on their own row), drawer is full width, drawer fields stack label over value, event timestamp column narrows. |

`styles.css` uses `@container akb (max-width: 1100px)`, `@container akb (max-width:
900px)` and `@container akb (max-width: 620px)`, mirrored by `@media` rules at the same
widths. The graph canvas scrolls rather than shrinking its SVG below a usable size.
Drawers are overlays, never another column. When changing one breakpoint, change both
forms so an embedded panel and a small window behave the same.

## Host tokens

All colour, type and elevation comes from the host theme. The first choice is the
host's v2 token, then the v1 token, then a `light-dark()` fallback so the plugin still
renders in a bare browser.

| Local token | Host source (fallback chain) |
| --- | --- |
| `--akb-font-sans` | `--font-family-sans` → `--font-sans` → system UI stack |
| `--akb-font-mono` | `--font-family-mono` → `--font-mono` → system mono stack |
| `--akb-bg` / `--akb-bg-deep` | `--v2-background-bg-base` / `-deep` → `--background-base` / `-weak` |
| `--akb-surface` / `-raised` / `-active` | `--v2-background-bg-layer-01/02/03` → v1 surface tokens |
| `--akb-text` / `-strong` | `--v2-text-text-base` → `--text-base` / `--text-strong` |
| `--akb-muted` / `-faint` | `--v2-text-text-muted` / `-faint` → `--text-weak` / `-weaker` |
| `--akb-border` / `-weak` / `-strong` | `--v2-border-border-base` / `-muted` / `-strong` → v1 border tokens |
| `--akb-focus` | `--v2-border-border-focus` → `--border-focus` |
| `--akb-accent` | `--v2-background-bg-accent` → `--v2-blue-600` |
| `--akb-elevation` | `--v2-elevation-floating` → small local shadow |

Status tokens are scoped to `.akb-root` and default to the host's semantic state
tokens:

| Token | Meaning | Colour intent |
| --- | --- | --- |
| `--akb-pending` | `pending` | muted grey |
| `--akb-ready` | `ready` | blue |
| `--akb-running` | `running` | amber, pulsing |
| `--akb-waiting` | `waiting_lead` | orange/red |
| `--akb-done` | `done` | green |
| `--akb-failed` | `failed` | red |
| `--akb-cancelled` | `cancelled` | grey |
| `--akb-lead` | lead node | purple |

Rules:

- Never hard-code a surface or text colour in a component. Use `--akb-*` or currentColor.
- Borders and tints are mixed with `color-mix(in srgb, …)` so dark and light themes
  both work without a theme class.
- There are **no** `@import`, `@font-face`, `url()` or remote assets in `styles.css`.
- Status colours are always paired with text (badge/meta), never colour alone.

## Class inventory

The class names are part of the component contract. Do not rename them; components may
add host classes but must keep these.

### Shell, header and controls

| Class | Element | Notes |
| --- | --- | --- |
| `.akb-root` | root div | Token scope, two-row grid, full-size, relative for the drawer. |
| `.akb-header` | `<header>` | Brand/chips/actions row, 52px min, blurred surface. |
| `.akb-brand` | div | Grid with generated 24px mark in `::before`; title + subtitle. |
| `.akb-title` | span/h1 | 13px semibold product title. |
| `.akb-subtitle` | span | 9.5px mono uppercase project/board context, truncates. |
| `.akb-chips` | div | One-line horizontal scroller; hidden scrollbar. |
| `.akb-chip` | span | 20px pill with a status dot, mono 9.5px. |
| `.akb-chip--waiting` | span | Orange/red waiting count. |
| `.akb-chip--running` | span | Amber running count; animated dot. |
| `.akb-chip--budget` | span | Budget chip. Set inline `--akb-budget: 42%` for the meter fill. |
| `.akb-actions` | div | Right-aligned button group, never shrinks. |
| `.akb-btn` | `<button>` | 27px dense button. Add `data-icon` for a 27×27 icon-only button. |
| `.akb-btn--primary` | `<button>` | Filled accent, for resume/confirm. |
| `.akb-btn--danger` | `<button>` | Red-tinted halt/cancel. |
| `.akb-btn--ghost` | `<button>` | Transparent, for close/refresh/toolbar. |
| `.akb-badge` | span | Mono uppercase status token. Add `data-status="…"` for colour. |
| `.akb-kbd` | kbd | Keycap for shortcuts and tooltips. |
| `.akb-tooltip` | div | Supplementary popover; `data-side="top|right|bottom|left"`. |

### Board rail and split

| Class | Element | Notes |
| --- | --- | --- |
| `.akb-body` | div | Grid shell for rail/main/side; owns overflow. |
| `.akb-rail` | `<nav>` | Scrollable board list; horizontal at <=900px. |
| `.akb-rail-title` | div | 9px mono uppercase "Boards" label; hidden when the rail is horizontal. |
| `.akb-board-item` | `<button>` | 42px minimum board row; hover/active surface. |
| `.akb-board-item--active` | `<button>` | Selected board; accent bar in `::before`, `aria-current="true"`. |
| `.akb-board-name` | span | 11.5px board/project name, truncates. |
| `.akb-board-meta` | span | 9px mono counts/status, truncates. |
| `.akb-dot` | span | 6px status dot. Add `data-status`; can pulse when running. |
| `.akb-split` | div | Optional flex split area. `data-direction="column"` for stacked panes. |
| `.akb-divider` | div | 1px draggable rule; 8px invisible hit area; focusable. |
| `.akb-scroll` | div | Standard contained scroll region; use on event/graph/drawer bodies. |

### Graph

| Class | Element | Notes |
| --- | --- | --- |
| `.akb-main` | `<main>` | Graph column, flex, hides overflow. |
| `.akb-graph` | section | Toolbar + canvas. |
| `.akb-graph-toolbar` | div | 36px toolbar; contains `.akb-btn`, `.akb-badge`, filters. |
| `.akb-graph-canvas` | div | Scrollable dot-grid canvas with a 260px minimum height. |
| `.akb-node` | `<g>` or `<rect>` | DAG node. CSS supports SVG groups/rects and HTML fallbacks. |
| `.akb-node--lead` | same | Lead/orchestrator node, purple accent, stronger stroke. |
| `.akb-node--pending` | same | Muted, 76% opacity, no pulse. |
| `.akb-node--ready` | same | Blue border/signal. |
| `.akb-node--running` | same | Amber border plus a 2.4s glow pulse. |
| `.akb-node--waiting_lead` | same | Orange/red border and a faint warning halo. |
| `.akb-node--done` | same | Green signal, 90% opacity. |
| `.akb-node--failed` | same | Red border and signal. |
| `.akb-node--cancelled` | same | Grey, 58% opacity, dashed stroke, struck title. |
| `.akb-node-title` | `<text>`/span | 12px semibold node label; `fill` and `color` both set. |
| `.akb-node-meta` | `<text>`/span | 9px mono uppercase id/status/budget/lease. Second line carries `@agent`, third line progress percent (`NN%`) plus `attempt N`. |
| `.akb-edge` | `<path>` | Default dependency edge, 1.2px, 24% text mix. |
| `.akb-edge--active` | `<path>` | Active flow, blue dashed, animated dash offset. |

Node modifiers are orthogonal: a node can be `.akb-node--lead` and
`.akb-node--running`. When both are present the status modifier wins the colour because
it is later in the stylesheet. Text elements must carry `.akb-node-title` /
`.akb-node-meta` so the SVG fill does not inherit the node body fill.

### Stream, drawer and content

| Class | Element | Notes |
| --- | --- | --- |
| `.akb-side` | `<aside>` | Right event stream; scrolls; becomes a bottom strip <=1100px. |
| `.akb-section` | section | Padded group with a sticky heading and top rule between sections. |
| `.akb-section-title` | h2/div | 9px mono uppercase heading with a trailing hairline. |
| `.akb-event` | article | 44px time + text grid; hover surface. |
| `.akb-event--immediate` | article | Orange left bar and tint for lead-attention events. |
| `.akb-event-time` | time | 9.5px mono, tabular numerals, one line. |
| `.akb-event-text` | div | 11px, wraps anywhere, supports inline `code`/`strong`. |
| `.akb-drawer` | `<aside role="dialog">` | Right overlay, 430px, shadow + scrim. |
| `.akb-drawer-head` | header | Fixed head with title, badges and close ghost button. |
| `.akb-drawer-body` | div | Scrollable 14px padded content column. |
| `.akb-field` | div | 84px label + value grid; stacks at <=620px. |
| `.akb-label` | label/div | 9.5px mono uppercase field label. |
| `.akb-value` | div | 11.5px value, wraps long paths. |
| `.akb-question` | section | Orange/red question callout with inset bar. |
| `.akb-options` | div | Wrapping option row. |
| `.akb-option` | `<button>` | Dense answer choice; `aria-pressed` supported. |
| `.akb-option--recommended` | `<button>` | Accent border/dot for the recommended answer. |
| `.akb-answer` | div | Submitted/available answer callout, blue inset bar. |
| `.akb-textarea` | `<textarea>` | Resizable answer input; 86px minimum; focus ring. |
| `.akb-result` | section | Bordered result card with digest, changes, verification. |
| `.akb-digest` | p | 12px, max 68ch, the 60-word completion digest. |
| `.akb-code` | pre/code | Mono block, inset surface, wraps and scrolls. |
| `.akb-list` | ul | Dash-marked lists for changes, artifacts, assumptions, followups. |
| `.akb-empty` | div | Dashed, centred empty state. |
| `.akb-error` | div | Red inset-bar error message. |
| `.akb-loading` | div | Spinner + label; spinner stops under reduced motion. |

## States

### Task status

| Status | Node treatment | Signal text |
| --- | --- | --- |
| `pending` | Muted grey, 76% opacity, no pulse. Waiting on dependencies. | `pending` in badge/meta |
| `ready` | Blue border and blue status dot. Runnable, not yet leased. | `ready` |
| `running` | Amber border, stronger stroke, 2.4s glow pulse, pulsing dot. | `running` + lease |
| `waiting_lead` | Orange/red border, warning halo, immediate event emphasis. | `waiting_lead` + reason |
| `done` | Green border, 90% opacity. Result digest available. | `done` |
| `failed` | Red border, red dot. Retry is available to the lead. | `failed` |
| `cancelled` | Grey, dashed, 58% opacity, struck title. | `cancelled` |

The same statuses use `data-status` on `.akb-dot` and `.akb-badge`; the app must not
invent new names. Status text is always rendered next to the colour so the board is
readable in monochrome and for colour-blind users.

### Other states

- **Chips**: `.akb-chip--waiting` for waiting-lead count, `.akb-chip--running` for
  active count (pulsing dot), `.akb-chip--budget` for token/USD spend. Budget fill
  comes from the inline `--akb-budget` percentage; the label should include the
  numeric spend so the meter is decorative.
- **Budget**: if no cap is configured, show spend only and omit the meter fill.
- **Board**: `active` → normal; `paused` → danger/halt action visible and paused
  reason in the subtitle or a chip; `archived` → no resume, dim the rail item.
- **Immediate events**: waiting_lead/failed transitions, questions, halts, paused
  boards and verification failures use `.akb-event--immediate`. Deferred notes and
  budget events do not.
- **Drawer**: open/closed is controlled by rendering `.akb-drawer`. Do not animate
  layout height; the drawer overlays. Buttons are disabled while an RPC mutation is
  in flight; show `.akb-error` on failure, not a toast that disappears.
- **Empty/loading/error**: `.akb-empty` for "no boards" / "select a board";
  `.akb-loading` for the first fetch; `.akb-error` for failed RPC and corrupt board
  state. Never render a broken board as empty.
- **Paused/corrupt**: the manager pauses the board; the UI shows the paused reason and
  offers only resume/export/diagnostics actions. Never enable answer/retry on a
  paused or corrupt board.

## Component split

```
src/gui.tsx              entry: Plugin.define({ ...definition, setup })
src/gui/definition.ts    panel/titlebar/commands/settings metadata, icons, i18n
src/gui/setup.tsx        host setup, panel registration, stylesheet registration
src/gui/client.ts        RPC client creation and change subscription
src/gui/app.tsx          shell: header, rail, body, selected ids, RPC state
src/gui/graph.tsx        DAG canvas, toolbar, node/edge rendering, pan/zoom
src/gui/task.tsx         task drawer: question/answer/result/verification/lease
src/gui/events.tsx       event stream: formatting, paging, live region
src/gui/styles.css       all classes above; imported once
```

### `app.tsx`

Owns the page: `.akb-root` → `.akb-header` + `.akb-body` and the optional
`.akb-drawer`. Fetches the board list and the selected `BoardDetailView` through the
RPC client, subscribes to `changed`, keeps `selectedBoardID` and `selectedTaskID`,
and passes data down. It also owns halt/resume/preset/refresh actions, focus
restoration, and the drawer open state. No task creation form: the lead delegates.

Header mapping:

```tsx
<header class="akb-header">
  <div class="akb-brand">
    <span class="akb-title">AgentKaban</span>
    <span class="akb-subtitle">{project} / {board.id.slice(0, 8)}</span>
  </div>
  <div class="akb-chips">
    <span class="akb-chip">{board.status}</span>
    <span class="akb-chip akb-chip--waiting">{board.waitingLead} waiting</span>
    <span class="akb-chip akb-chip--running">{board.running} running</span>
    <span class="akb-chip akb-chip--budget" style={{ "--akb-budget": budgetPct }}>
      {formatTokens(board.budget.tokens)} tok
    </span>
  </div>
  <div class="akb-actions">
    <button class="akb-btn akb-btn--danger">Halt</button>
    <button class="akb-btn akb-btn--primary">Resume</button>
    <button class="akb-btn akb-btn--ghost" data-icon aria-label="Refresh">…</button>
  </div>
</header>
```

### `graph.tsx`

Renders the DAG. The component computes ranks/positions (or consumes them from the
board view), then emits a single `<svg>` inside `.akb-graph-canvas`. Keep the edge
layer first and `aria-hidden="true"`; render nodes as focusable groups.

```tsx
<g class={`akb-node akb-node--${task.status} ${task.id === boardLead ? "akb-node--lead" : ""}`}
   role="button" tabindex={focused === task.id ? 0 : -1}
   aria-label={`${task.id} ${task.title}, ${task.status}`}
   onKeyDown={onNodeKeyDown} onClick={() => onSelect(task.id)}>
  <rect width={w} height={h} rx="8" />
  <text class="akb-node-title" x="10" y="22">{task.title}</text>
  <text class="akb-node-meta" x="10" y="40">{task.id} · {task.status} · @{task.agent}</text>
</g>
```

Each node also renders `@agent` (`@general`, …) on the meta line, a `NN%` progress
percentage on the third line when `task.progress.percent` is known, and `attempt N`
for retries. `LayoutTask` carries optional `agent`, `description` and `progress`;
`LayoutNode` exposes `agent` and `progress`. The native `<title>` tooltip keeps
`id title, status` and adds `@agent`, the full `task.description`, and the full
progress summary (`Doing now: summary · step: … · NN%`) when present. Node
`role="button"`, roving `tabindex`, click and keyboard behavior are unchanged.

The toolbar uses `akb-btn akb-btn--ghost` and `akb-badge` (e.g. "critical path 4").
Run/stop pulse is pure CSS; do not animate node transforms (it would move hit targets).
Node drag is not required; pan/zoom uses the canvas scroll and SVG viewBox.

### `task.tsx`

Renders the drawer content only. It receives the task, its events, an `agents`
catalog (`BoardDetailView.agents`, `AgentView[]`, passed down by `app.tsx`), and
callbacks for answer/retry/cancel. It owns the textarea draft and the focus trap;
it does not call the SDK. Fields use `.akb-field` with `.akb-label` + `.akb-value`
pairs.

Task content shown: assigned agent id plus, when the catalog has a matching entry,
its display name, `mode`, `model` (`providerID/id` + `:variant`) and `description`;
`Description` field for `task.description` (`board.description`); `Goal`; and, when
`task.progress` exists, a prominent **Doing now** section (`board.progress`)
rendered with the existing `akb-result` class: `summary`, optional `step`,
optional `percent`, and `updated_at` (relative + clock, in a `<time>`). Completed
tasks keep showing the final `task.result` exactly as before. The question block
uses `.akb-question` → `.akb-options` → `.akb-option`; the selected or recommended
option is an accent variant, not a hidden behaviour. The result block uses
`.akb-result` → `.akb-digest`, then lists changes/artifacts/verification with
`.akb-list` and `.akb-code`.

```tsx
<aside class="akb-drawer" role="dialog" aria-modal="true" aria-labelledby="akb-task-title">
  <header class="akb-drawer-head">
    <div>
      <div id="akb-task-title" class="akb-title">T-4 Fix lease recovery</div>
      <div class="akb-subtitle"><span class="akb-badge" data-status="waiting_lead">waiting_lead</span></div>
    </div>
    <button class="akb-btn akb-btn--ghost" data-icon aria-label="Close">…</button>
  </header>
  <div class="akb-drawer-body">
    <div class="akb-question">…</div>
    <div class="akb-options">…</div>
    <label class="akb-label" for="akb-answer">Answer</label>
    <textarea id="akb-answer" class="akb-textarea" />
    <div class="akb-result">…</div>
  </div>
</aside>
```

### `events.tsx`

Formats `EventView` records and renders the right stream. Newest events may appear
first, but timestamps must stay locally formatted and tabular. Use `.akb-event` with
`.akb-event--immediate` for lead-attention events. The list is a
`role="log" aria-live="polite"` region; initial history is rendered with `aria-live`
off, then the live region is enabled. Page with the `events` RPC cursor; keep at most
200 items in the DOM while the loaded pages stay in memory, with a "load older" affordance.
Mute the live region while a history page loads so the batch is not announced row by row.

## Accessibility

- **Landmarks and names**: `.akb-root` is a labelled region; rail is `<nav
  aria-label="Boards">`; graph is `<main aria-label="Delegation graph">` or a labelled
  section; stream is `<aside aria-label="Event stream">`. The header uses a real
  `<header>`.
- **Buttons and links**: board items, options, drawer close, graph toolbar and all
  actions are real buttons. Icon-only buttons have `aria-label` and `data-icon`.
  Active board item gets `aria-current="true"`.
- **Graph keyboard**: one roving tab stop. Left/right/up/down move focus between nodes
  in reading/DAG order; Enter or Space opens the drawer; `Home`/`End` jump to first or
  last node. Do not put every node in the tab order.
- **SVG semantics**: each node has `role="button"`, an accessible label and a
  `<title>`; node title/meta text is `pointer-events: none`. The edge layer and
  decorative grid are `aria-hidden="true"`. Status is in the label, not just colour.
- **Focus**: `:focus-visible` uses a 2px `--akb-focus` ring with 2px offset. SVG
  nodes use stroke + drop-shadow because an outline is unreliable on SVG in some
  engines. Never remove focus without replacing it. Focus returns to the invoking node
  when the drawer closes.
- **Drawer**: `role="dialog"`, `aria-modal="true"`, labelled by the task title. Move
  focus to the question/textarea or close button on open, trap Tab, close on Escape,
  restore focus on close, and prevent background scroll. The scrim is decorative;
  clicking it is optional, the close button and Escape are mandatory.
- **Live events**: `role="log"` with `aria-live="polite"`; do not use assertive for
  routine notes. Announce a waiting-lead/failed change once, not once per render.
  Remove the live attribute while rendering history.
- **Forms**: the answer textarea has a visible/associated `.akb-label`; errors are
  linked with `aria-describedby` and `.akb-error`; option buttons use `aria-pressed`
  when they represent a selection. Disabled actions explain why in text.
- **Tooltips**: `.akb-tooltip` is supplementary. Bind it to hover and focus, expose
  the same text through `aria-describedby`, and never put an essential action only in
  a tooltip. `.akb-kbd` is not the only instruction for a shortcut.
- **Motion**: `prefers-reduced-motion: reduce` collapses all animations and transitions
  to 0.01ms, leaves a static amber border for running nodes and a static dashed edge
  for active flow. No information is conveyed only by the pulse.
- **Contrast**: host v2 state tokens are used for status text; node text uses
  `--akb-text-strong`. Pending/cancelled opacity never hides the status word. The
  `forced-colors` media query adds `CanvasText`/Highlight borders and keeps the running
  outline.
- **Zoom/reflow**: at 200% zoom the graph scrolls, the drawer becomes full width at
  small widths, and no metadata is clipped without an accessible title/aria-label.
  Do not rely on hover for result or question text.

## Integration notes

- Status names and transitions come from `src/core/types.ts` / `state.ts`. The UI never
  changes state locally; after any mutation it refreshes the board view or waits for a
  `changed` event.
- `BoardDetailView`, `BoardSummaryView` and `EventView` are defined in `src/rpc.ts`.
  The UI uses `board.tasks`, `board.events`, `board.locks` and `critical_path` as-is.
- A board summary may be snapshot-only (`readOnly: true`, with optional `ownerPid`). Archived
  or locked boards still render their tasks, but events and locks are empty and mutating
  actions must stay disabled; the drawer shows the read-only reason.
- The event stream has no priority field in the RPC shape. Derive immediacy from event
  type/status (waiting_lead, failed, board paused, question/ask note) or expose a
  manager-side kind later; do not change the fixed RPC here.
- The graph may be empty for a board with no tasks: show `.akb-empty`, not a blank
  canvas. A corrupt/paused board shows the paused reason and does not render tasks as
  actionable.
- `styles.css` is the only visual source of truth. Components must not add inline
  colours; only small dynamic custom properties such as `--akb-budget` and
  `data-status` are allowed.
- Import the stylesheet once (entry/setup). There is no CSS-in-JS, no CSS modules, no
  font import and no icon font; icons are inline SVG using `currentColor`.
