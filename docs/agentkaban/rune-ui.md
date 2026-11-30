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

- Boards for the current folder, with the lead session's board selected by default.
- Board counts, status, pause reason and preset switch.
- Task list with status, attempts, risk, waiting reason, dependencies, the assigned
  agent's display name (from `board.agents`, falling back to `task.agent`) and a
  short live progress summary (`task.progress`) when the worker reports one.
- Task detail: optional task `description`, goal, a progress card ("Doing now"
  with summary, step, percent and updated time from `task.progress`), an agent
  card (id / name / mode / model / description resolved from `board.agents`),
  question and options, result digest/summary, changes and checks.
- Compact per-agent board summary: each agent's name plus running / done task
  counts, so the lead sees which sub-agent owns what at a glance.
- Actions: answer, retry, cancel, halt/resume, open worker session.
- Recent events for the board.
- A titlebar summary pill, `/kaban`, and **Ctrl/Cmd+Shift+K**.

The dependency graph and the full Electron settings page are not ported yet.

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
