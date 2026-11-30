# AgentKaban capability matrix (Phase 0)

Verified against **`@opencode/plugin` 2.4.3** in `node_modules/@opencode/plugin` on 2026-12-01. The desktop plugin API is experimental; re-check this table when the app or plugin version moves.

Legend: **Yes** means the capability is present in the typed plugin context. **No** means it is absent and AgentKaban needs a documented fallback.

| # | Capability | Host surface in 2.4.3 | Available | How AgentKaban uses it |
| --- | --- | --- | --- | --- |
| 1 | Create a child session | `ctx.session.create({ title, agent, model, parentID, location, metadata, permissions })` | Yes | `src/host/sessions.ts` creates a worker session per dispatch, with the lead session as `parentID` and the worktree directory as `location` when isolation requires it. |
| 2 | Prompt a session, including while busy | `ctx.session.prompt({ sessionID, text, delivery: "steer" \| "queue", resume })` | Yes | Initial worker briefs use `queue` semantics; lead answers and messages use `queue` or `steer` as appropriate. |
| 3 | Idle injection with a synthetic message | `ctx.session.synthetic({ sessionID, text, description, delivery, resume })`; the `experimental.idle` hook can admit input that runs in the same execution | Yes | The notifier wakes an idle lead with a coalesced `<kaban_event>` block. Idle workers receive a lease nudge the same way. |
| 4 | Piggyback on a tool result | `ctx.tool.hook("execute.after", ...)`; the hook receives the mutable `result` and `sessionID` | Yes | When the lead is mid-turn, queued notices are appended to the next `kaban_*` tool result instead of starting a separate model turn. |
| 5 | Compaction hook | `ctx.session.hook("compaction", ...)` with `SessionCompaction` (`system`, `messages`, optional `result`) | Yes | The hook injects a compact board status/digest into the compaction context so the lead can recover its board after a summary. It does not replace the model's summary. |
| 6 | Session idle hook | `ctx.session.hook("experimental.idle", ...)` with `{ sessionID, background }` | Yes, with caveats | Used for lead idle detection, final notice flush, and worker completion wake. It does **not** run after interruption, failure, or a manual compaction; recovery and leases cover those paths. |
| 7 | Worktrees | `ctx.worktree.create/remove/list` | Yes, with two API surfaces | `isolation: "worktree"` tasks are dispatched into a dedicated checkout and skip project lock checks. The plugin context takes `{ sourceDirectory, directory, branch? }`; the client HTTP API takes `{ projectID, from, branch, directory, name }`. See the note below. |
| 8 | Per-session model | `ctx.session.create({ model })`; `ctx.session.get` returns the session model; `ctx.session.switchModel`; `experimental.model.resolve` per request | Yes | Workers inherit the lead session's current model by default (`SessionHost.model`). A task that sets `model_tier` uses `board.config.model_tiers` instead. The value is resolved at dispatch. |
| 9 | Per-session tool visibility | None. `ctx.tool.add`/`transform` are global; `execute.before`/`execute.after` see `sessionID` but the tool list is already fixed. | **No** | Fallback: register all 16 tools globally (11 lead + 5 worker) and enforce role at execution time. A worker calling a lead tool, or a lead calling a worker tool, gets a structured `isError` response explaining the role. Identity comes from `context.sessionID`, never from an argument. |
| 10 | Session get / exists / interrupt / remove | `ctx.session.get`, `interrupt({ sessionID, resume })`, `remove({ sessionID })` | Yes | `exists` is the liveness check after restart; `interrupt` stops a cancelled or halted worker; `remove` cleans up ephemeral sessions when the board closes. |
| 11 | Event subscription | `ctx.event.subscribe(...)` returns an async iterable of typed events | Yes | The plugin listens for `session.deleted` (and related session events) to reconcile leases and drop dead bindings. |
| 12 | RPC and GUI contribution | `Rpc.define` / `ctx.rpc`, plugin `Plugin.define`, GUI `Plugin.define` | Yes | The monitoring UI reads boards through `src/rpc.ts` and receives `changed` events; all SDK calls stay in `src/gui/definition.ts`, `setup.tsx`, and `app.tsx`. |
| 13 | Subprocess verification | Node `child_process` (the plugin runs in the server process) | Yes | `NodeVerifierRunner` spawns `command` checks in the task workspace with a timeout and kills the process tree on Windows. |
| 14 | Durable local files | Node `fs/promises` | Yes | Event log, snapshot, artifacts, and per-task log tails live under `.agentkaban/boards/<lead-session-id>/`. |
| 15 | Project agent catalog | `ctx.agent.list(...)` | Yes | `src/host` adapts the host agent list to the `AgentCatalog` port (`list(directory?)` -> `AgentDescriptor[]`: id, name, description?, mode, hidden, model?). Feeds `kaban_agents`, agent-id validation/resolution at delegation, `task.agent`, and `boardView.agents`. A missing or failing catalog yields `[]`. |

## Evidence

The rows above were checked against these declarations:

- `@opencode/plugin/dist/promise/plugin.d.ts` — `Context` exposes `session`, `worktree`, `tool`, `event`, `rpc`, and `location`.
- `@opencode/plugin/dist/promise/session.d.ts` — `SessionDomain` includes `create`, `prompt`, `synthetic`, `interrupt`, `remove`, `get`, `switchModel`, and `hook`; `SessionHooks` includes `compaction` and `experimental.idle`.
- `@opencode/plugin/dist/promise/tool.d.ts` — `ToolHooks["execute.after"]` carries a mutable `result` and the calling `sessionID`; `ToolEditor` has no per-session filter.
- `@opencode/plugin/dist/promise/worktree.d.ts` — `WorktreeDefinition.create` takes `{ sourceDirectory, directory, branch? }`; `remove` takes `{ directory, force }`.
- `@opencode/client/dist/promise/generated/types.d.ts` — `SessionCreateInput` includes `parentID`, `model`, `location`; `SessionSyntheticInput` includes `delivery` and `resume`; `WorktreeCreateInput` includes `projectID`, `from`, `branch`, `directory`, `name`.

## Phase 0 conclusion

AgentKaban's required mechanics are available:

- child sessions with a lead parent and a per-session model;
- synthetic input into an idle session and a hook before idle;
- notice piggybacking on tool results;
- a compaction hook for post-compaction board context;
- worktree isolation;
- RPC + GUI monitoring.

The only missing capability is **per-session tool visibility**. The fallback is intentional and is part of the contract: every tool executes with a role check derived from the calling session, and wrong-role calls return an explanatory error string instead of mutating the board. This is why the lead and worker tools are safe to register globally.

## Integration notes

- **Worktree signature.** CONTRACTS.md describes the adapter as wrapping `ctx.worktree.create({ projectID, name })`. In the 2.4.3 plugin context, `ctx.worktree.create` takes `{ sourceDirectory, directory, branch? }` and `remove` takes `{ directory, force }`. The `projectID`/name shape belongs to the client HTTP API. The host-worktrees workstream must own this mapping; callers should use the `WorktreeHost` port, not the raw plugin surface. If the integration branch assumes the client shape, reconcile it there rather than changing `src/core/ports.ts`.
- **Idle caveat.** `experimental.idle` does not run after interruption, failure, or manual compaction. Do not use it as the only cleanup or recovery path. Leases, `session.deleted` events, and the store's recovery pass are the durable paths.
- **Compaction caveat.** The hook runs on compaction requests. It can add board context to the request, but it cannot guarantee the model's summary keeps every task. The lead prompt therefore requires a `kaban_status` call after compaction.
- **Synthetic resume.** Use `resume: false` for notices that should wait for the next natural wake, and the default for immediate work. Notices recovered after a restart should wait rather than replay a stale turn.
- **Tool result mutation.** Piggybacking must append to `result.content` without changing the tool's semantic output. The notifier drains queued notices exactly once; a `more` cursor is preserved.
