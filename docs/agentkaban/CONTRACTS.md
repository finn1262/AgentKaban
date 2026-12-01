# AgentKaban build contract

This document is the source of truth for the revamp. Read it before writing code.
The product is a session-scoped delegation board for one lead (orchestrator) agent,
plus a monitoring/intervention UI. There is no human planner, no Markdown task store,
and no Rune frontend.

## Repo and branch

- Repo: `C:\Users\daved\AgentKaban` (GitHub `finn1262/AgentKaban`)
- Integration branch: `revamp/agentkaban`
- Every workstream gets its own git worktree under `.worktrees/<name>` and its own
  branch `agentkaban/<name>`. Commit there. Do **not** merge, rebase, push, or touch `main`.

## Non-negotiable invariants

1. The event log is the database. All state changes go through `BoardStore.append()`
   and the reducer. No module writes task Markdown.
2. The state machine is actor-aware and is enforced by the reducer. The engine is the
   only actor that may move a task to `running` or `done`.
3. Workers may only affect their own leased task. Identity comes from the calling
   session, never from a tool argument.
4. All file paths in tools, `touches`, and `context_refs` stay inside the board's
   project root. Use `confinePath` / `assertConfinedGlob` from `src/core/paths.ts`.
5. Every mutating tool call accepts `idempotency_key`; a replay is a no-op.
6. All tool responses are token-capped and paginated with a `more` cursor when needed.
7. Fail closed: corrupt logs, unknown event types, or a snapshot/log disagreement
   pause the board. Never resume work on broken state.
8. No OpenCode imports in `src/core/**` or `src/store/**` except the host adapter.
9. Never inline large text in a task. Use `context_refs` and `artifacts`.
10. Digest cap: 60 words. Summary cap: 300 words.

## Shared files (do not edit)

If a change is genuinely required, report it in your final message instead of editing.

- `src/core/types.ts`, `events.ts`, `state.ts`, `reducer.ts`, `config.ts`,
  `glob.ts`, `paths.ts`, `ids.ts`, `ports.ts`
- `src/rpc.ts`
- `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`
- `docs/agentkaban/CONTRACTS.md` (this file)

## Layout and ownership

```
src/
  core/          contracts (lead-owned, complete)
  store/         log, snapshot, recovery, board-store, export-md
  engine/        locks, scheduler, leases, budget, policy, brief, notifier, verifier, manager
  host/          OpenCode session + worktree adapters
  tools/         schemas, response helpers, lead tools, worker tools
  plugin/        plugin entry, hooks, RPC registration
  gui/           AgentKaban desktop UI (Solid)
test/            unit, property, crash, simulation, integration
docs/agentkaban/ specs, capability matrix, lead prompt snippet
```

## Module contracts

### `src/store/log.ts`

```ts
export class EventLog {
  constructor(file: string)
  readAll(): Promise<{ events: KabanEvent[]; warnings: string[]; truncatedTail: boolean }>
  append(event: KabanEvent): Promise<void>   // one line + fsync
  close(): Promise<void>
}
```

- Drop a truncated final line with a warning. Any corrupt mid-log line, unknown type,
  or invalid JSON throws `LogCorruptError`.
- Use `fs.open` + `writeFile` + `sync` for the append. No `appendFile`.

### `src/store/snapshot.ts`

```ts
export async function readSnapshot(file: string): Promise<Board | undefined>
export async function writeSnapshot(file: string, board: Board): Promise<void>
export class SnapshotError extends Error {}
```

- Temp file -> fsync -> rename with Windows EPERM/EBUSY retry.
- Snapshot has `{ version: 1, board, seq }` and must agree with the log; a disagreement
  throws `SnapshotError`.

### `src/store/recovery.ts`

```ts
export interface RecoveryResult { board: Board; warnings: string[]; paused?: string }
export function recover(events: KabanEvent[], snapshot: Board | undefined, now: number): RecoveryResult
```

- Load snapshot, replay events after its `last_seq`.
- Running tasks with expired leases become `waiting_lead` / `lease_expired`.
- Running tasks whose lease is still valid are kept but their session is marked for
  reconciliation by the manager.
- A truncated tail is a warning; corruption is fatal (`paused`).

### `src/store/board-store.ts`

```ts
export type EventInput = DistributiveOmit<KabanEvent, "seq" | "at"> & { at?: number }

export class BoardStore {
  readonly boardID: string
  readonly directory: string
  readonly root: string
  get state(): Board
  open(): Promise<{ board: Board; warnings: string[] }>
  append(input: EventInput): Promise<KabanEvent>          // assigns seq + at, fsyncs, reduces
  appendMany(inputs: EventInput[]): Promise<KabanEvent[]> // one buffered log write + one fsync
  readEvents(cursor?: number, limit?: number): Promise<{ events: KabanEvent[]; next?: number }> // page clamp: 200
  readAllEvents(): Promise<KabanEvent[]>                    // complete in-memory history, incl. archive
  logTail(taskID: string, lines?: number): Promise<string>
  writeArtifact(taskID: string, name: string, content: string): Promise<string> // returns project-relative ref
  artifactRef(taskID: string, name: string): string
  logRef(taskID: string): string
  snapshot(): Promise<void>
  exportMarkdown(): Promise<void>
  flush(): Promise<void>
  close(): Promise<void>
}
```

- Location: `<project>/.agentkaban/boards/<boardID>/`
  with `events.jsonl`, `events.archive.jsonl`, `snapshot.json`, `artifacts/`,
  `logs/<task>.tail`, `board.md`, `board.lock`.
- Single in-process write queue. Windows retry for snapshot rename. `board.lock` only
  stops a second server process from owning the board.
- `readEvents` is the UI paging contract and clamps a page to 200 events. `readAllEvents`
  returns the complete in-memory history (archive + active) after queued appends drain;
  `kaban_get` and `taskView` use it so older task events are not hidden by the page clamp.
- Snapshot every 50 events or 30 seconds, whichever is first. Export `board.md` on change,
  debounced by 250 ms; `snapshot()`, `exportMarkdown()`, `flush()`, and `close()` flush it
  deterministically (best effort; failure is a warning, not a board failure).
- After a snapshot at seq S is durable, accumulated events `<= S` are moved from
  `events.jsonl` to `events.archive.jsonl` once at least 200 of them are pending. The
  archive is written atomically first and the active log is then replaced atomically, so
  a crash can only duplicate events (deduped on open), never lose them. Recovery uses the
  snapshot plus the active tail; history reads merge archive + active.
- The archive keeps the newest 5000 entries (`archiveMaxEntries`); older history is
  dropped because the snapshot already represents that state. This bounds retention at
  the cost of not being able to replay very old events. `open()` creates the board (via
  `board.created`) when the log and archive are empty, using the lead session id and
  directory passed to the constructor; an unreadable archive without a snapshot fails
  loudly instead of resetting the board.

### `src/engine/locks.ts`

```ts
export class LockTable {
  add(task: Task): void
  remove(taskID: string): void
  clear(): void
  holders(): { taskID: string; session: string; read: string[]; write: string[]; isolation: Isolation }[]
  conflict(task: Pick<Task, "id" | "touches" | "isolation">): string | undefined
}
export function lockSets(task: Pick<Task, "touches">): LockSets
```

- Worktree tasks skip lock checks.
- Write overlaps write/read; read overlaps write only. Read/read is allowed.

### `src/engine/scheduler.ts`

```ts
export interface Transition { taskID: string; from: Status; to: Status; reason?: WaitingReason }
export function unblockTasks(board: Board): Transition[]        // pending -> ready, dep failures
export function readyCount(board: Board): number
export function criticalPathLength(board: Board, taskID: string): number
export function criticalPath(board: Board): string[]
export function selectRunnable(board: Board, locks: LockTable, capacity: number, now: number): Task[]
```

- `selectRunnable` returns `ready` tasks in order: priority asc, critical-path length
  desc, age asc, skipping lock conflicts and over-capacity.
- `unblockTasks` moves `pending` to `ready` when all deps are `done`; moves dependents
  of failed/cancelled deps to `waiting_lead` with `dep_failed`.

### `src/engine/leases.ts`

```ts
export function createLease(session: string, now: number, lease_ms: number): Lease
export function renewLease(lease: Lease, now: number, lease_ms: number): Lease
export function isExpired(task: Task, now: number): boolean
export function expired(board: Board, now: number): Task[]
export function needsNudge(task: Task, now: number, idle_ms: number): boolean
```

### `src/engine/budget.ts`

```ts
export function creationAllowed(board: Board, now: number): { ok: boolean; reason?: string }
export function dispatchAllowed(board: Board, task: Task): { ok: boolean; reason?: string }
export function estimateTaskTokens(task: Task): number
```

- Session budget is a hard cap when > 0. Creation rate uses a rolling one-hour window.
- Reserve one task budget before dispatch; deny if the remaining session budget is lower.

### `src/engine/policy.ts`

```ts
export interface DraftTask { /* the kaban_delegate input shape, see tools/schemas.ts */ }
export function buildTask(board: Board, draft: DraftTask, now: number): Task
export function validateDrafts(board: Board, drafts: DraftTask[], now: number): {
  ok: boolean; errors: { index?: number; field?: string; message: string }[]; tasks?: Task[]
}
export function validateResult(task: Task, result: Result): { ok: boolean; errors: string[] }
export function validateAmend(task: Task, patch: Record<string, unknown>): { ok: boolean; errors: string[] }
export function validateProgress(input: { summary: string; step?: string; percent?: number }): { ok: boolean; errors: string[] }
```

- Validate aliases unique, cycles, deps exist, path confinement, touches, budgets,
  depth, model tier, review/autonomy. Risk high forces ask + verify.
- `validateResult` matches every `changes[].path` against `touches.write`
  (empty write rejects reported changes; read-only paths fail). This is
  reported-change enforcement on textual paths, not a symlink sandbox. Artifacts
  are refs: only project-root confinement applies, not `touches.write`.
- Digest 60 words, summary 300 words, `assume` requires at least one assumption field
  (may be empty only when nothing was assumed).

### `src/engine/brief.ts`

```ts
export const BRIEF_PREFIX: string
export function compileBrief(input: {
  board: Board; task: Task; deps: Task[]; dependencyLimit?: number
}): string
```

- Stable prefix first (contract, tools, terminal calls, result schema, path rules),
  task-specific last. Dependency digests + artifact refs only. Never inline summaries.

### `src/engine/notifier.ts`

```ts
export interface Notice { boardID: string; at: number; priority: "immediate" | "deferred"; text: string }
export class Notifier {
  constructor(options: {
    now(): number
    debounce_ms: number
    isLeadIdle(boardID: string): boolean
    deliver(boardID: string, text: string): Promise<void>
  })
  push(notice: Notice): void
  drain(boardID: string): Notice[]
  flush(boardID: string): Promise<void>
  dispose(): void
}
```

- Coalesce deferred events for the debounce window into one `<kaban_event>` block.
  Immediate events flush on the next tick. `drain` powers piggybacking on tool results.

### `src/engine/verifier.ts`

```ts
export function NodeVerifierRunner(): VerifierRunner
export async function verifyTask(input: {
  task: Task
  workspace: string
  runner: VerifierRunner
  timeout_ms: number
  writeOutput(text: string): Promise<string>
}): Promise<VerificationState>
export function formatVerification(state: VerificationState): string
```

- `command`: run in workspace, exit 0.
- `file_exists`: confined path exists.
- `assert`: `path::substring` file must contain substring.
- Save each failing output via `writeOutput`; return its artifact ref.

### `src/host/sessions.ts`

```ts
export class OpenCodeSessionHost implements SessionHost { constructor(ctx: Plugin.Context) ... }
export function createSessionHost(ctx: Plugin.Context): SessionHost
export function modelForTier(ctx: Plugin.Context, board: Board, task: Task): Promise<ModelRef | undefined>
```

- `create` uses `ctx.session.create({ title, agent, model, parentID: leadSessionID, location: wantDirectory ? { directory } : undefined })`.
  Pass the lead session explicitly through a constructor option or per-call map; do not
  guess. Keep all host calls in this file.
- `prompt` / `synthetic` use `ctx.session.prompt` / `ctx.session.synthetic`.
- `exists` uses `ctx.session.get` and returns false on not-found.

### `src/host/worktrees.ts`

```ts
export function createWorktreeHost(ctx: Plugin.Context): WorktreeHost
```

- Wraps `ctx.worktree.create({ projectID, name })` and `ctx.worktree.remove({ projectID, directory, force })`.
  Keep projectID from `ctx.location.project.id`; never invent one.

### Tools

`src/tools/schemas.ts` exports JSON Schema objects named:
`delegateInput`, `agentsInput`, `awaitInput`, `statusInput`, `getInput`, `answerInput`,
`amendInput`, `messageInput`, `retryInput`, `cancelInput`, `haltInput`,
`noteInput`, `progressInput`, `doneInput`, `askInput`, `blockInput`.
Also export the TypeScript input types. `TOOL_NAMES` lists all 16 tool names
(`LEAD_TOOL_NAMES` 11 + `WORKER_TOOL_NAMES` 5).

`src/tools/lead.ts` exports `registerLeadTools(ctx, manager)` and registers
`kaban_delegate, kaban_agents, kaban_await, kaban_status, kaban_get, kaban_answer, kaban_amend,
kaban_message, kaban_retry, kaban_cancel, kaban_halt`.

`src/tools/worker.ts` exports `registerWorkerTools(ctx, manager)` and registers
`kaban_note, kaban_progress, kaban_done, kaban_ask, kaban_block`.

16 tools total: 11 lead + 5 worker.

- `kaban_agents` input `agentsInput` = `{ include_hidden?: boolean }`.
- `kaban_progress` input `progressInput` = `{ summary, step?, percent?, idempotency_key? }`.
- `kaban_delegate` tasks accept optional `description`.
- `kaban_amend` patch accepts optional `description`.
- `kaban_get` `fields` enum includes `progress`.

`kaban_get` always includes the task `description` and `goal` text; `progress` is also
returned when present. With `fields` omitted it returns a compact row. `fields` accepts
`result`, `question`, `progress`, `log_tail`, `verification`, `brief`.

### Task fields

Defined in `src/core/types.ts`. Tasks are plain serializable JSON in the event log.

- `description?: string` — optional lead-facing summary of the task, distinct from `goal`.
  Set at `kaban_delegate`, changeable with `kaban_amend`. Shown on the board.
- `progress?: TaskProgress` — latest live update from the worker; replaced, not appended;
  cleared when a new attempt starts. Surfaced by `kaban_status`, `kaban_await`, `kaban_get`,
  `boardView`, and the UI. `TaskProgress` = `{ summary: string; step?: string; percent?: number; updated_at: number }`.
  `summary` is <= 80 words; `step` is a short phase or next step; `percent` is 0-100.
  Workers set it with `kaban_progress`; it does not change task status. The progress
  schema caps `summary` at 600 chars and `step` at 120 chars.

### Worker model inheritance

- `SessionHost` has an optional `model(sessionID): Promise<ModelRef | undefined>` method that reads the host's current session model.
- On dispatch, a task that sets `model_tier` uses `board.config.model_tiers[tier]` exactly; if that tier is unset the host/agent default applies.
- A task without `model_tier` inherits the lead session's current model via `SessionHost.model(board.id)`. If the host cannot report a model, dispatch falls back to the agent default.
- This makes the whole board run on the model the user chose for the lead without extra configuration; the value is resolved at each dispatch, so a lead model switch affects subsequent workers.

### Agent catalog

Narrow host port in `src/core/ports.ts`:

```ts
export interface AgentDescriptor {
  id: string
  name: string
  description?: string
  mode: string
  hidden: boolean
  model?: ModelRef
}

export interface AgentCatalog {
  list(directory?: string): Promise<AgentDescriptor[]> | AgentDescriptor[]
}
```

- The manager takes optional `agents?: AgentCatalog`. A missing or failing catalog yields `[]`.
- When a catalog is present, an explicit task `agent` is validated and resolved to a canonical
  id (match id, name, then case-insensitive id/name); unknown agents are rejected. The board
  default (`config.worker_agent`) is left to the host. Same for `kaban_amend.agent`.
- `kaban_agents` returns the catalog (hidden omitted unless `include_hidden`), sorted, with
  per-agent task counts and which is the board default; `ctx.agent.list` feeds it.
- RPC `boardView` exposes `agents: AgentView[]` (`boardView.agents`, `src/rpc.ts` `agentSchema`:
  `id`, `name`, `description?`, `mode`, `hidden`, `model?`; `agentkaban.board` `board` output
  `agents`). Board rows show the assigned `agent` (+ `agent_name` when known).

Tool rules:
- Identity from `context.sessionID`; reject mismatches with a structured error string.
- Every mutating call accepts `idempotency_key`, including `kaban_note`; a replay is a no-op.
- Input and result caps are enforced by both JSON Schema and policy: `goal` and `answer` <= 20k chars;
  `note` <= 500 words and 4k chars; `retry.note` <= 2k; `block.evidence` <= 4k; result strings <= 4k;
  result paths <= 1k; result arrays are capped at 500 changes/artifacts, 100 verification entries, and
  50 assumptions/followups.
- Responses are compact, token-capped, and end with a `more` cursor when truncated.
- Return `{ content }`. Do not throw for validation errors the model can fix; return
  `isError: true` content with a clear next step where the host supports it.
- Lead tools are only meaningful for a lead board; worker tools only for the leased task.
  If the caller has the wrong role, return an explanatory error (the host has no
  per-session tool visibility).

### Manager (integration, lead-owned)

`src/engine/manager.ts` exports `KabanManager` with the methods used by tools and RPC:
`identity, start, dispose, delegate, agents, await, status, get, answer, amend, message, retry,
cancel, halt, note, progress, done, ask, block, boards, boardView, taskView, events,
rpcAnswer, rpcRetry, rpcCancel, rpcHalt, rpcResume, rpcSetPreset, summary,
sessionIdle, leadIdle, compactionDigest, onChanged`.
No other module should implement orchestration.


- Worktree lifecycle: `done` and `cancelled` remove the task checkout after the
  transition. `failed` and `waiting_lead` keep it for a retry; a retry reuses the
  live checkout or creates a fresh one when it is gone. Archive/`leadGone` and
  `dispose` interrupt live workers and remove every checkout for the board. The tick
  sweep retries failed removals after a short backoff and drops terminal checkouts
  older than 24h. Removal failures are board notes; they never fail a transition.


### Multi-window and read-only boards

- Discovery reads `snapshot.json` before opening a board. A board whose snapshot says
  `status: "archived"` is never opened or locked at startup.
- When another process holds `board.lock`, or the board is archived, `boards()` exposes a
  snapshot-only summary with optional `readOnly: true` and `ownerPid`. No lock is taken.
- `boardView()` falls back to the snapshot when no runtime is loaded: `config`, `tasks` and
  `critical_path` come from the snapshot, `events` and `locks` are empty, and
  `board.readOnly` is true. `taskView()` serves the snapshot task with no events; `events()`
  returns an empty page. Mutating actions fail with a read-only error because no lock is held.
- Snapshot views can lag the owning process by up to the last snapshot interval. They are
  informational; the owning process remains the only writer.


### Plugin entry

`src/plugin/index.ts`:
- creates the manager, registers lead + worker tools, registers RPC, wires hooks:
  `ctx.session.hook("experimental.idle", ...)`, `ctx.session.hook("compaction", ...)`,
  `ctx.event.subscribe` for session deletion, and cleanup.
- plugin id: `agentkaban`.

### RPC and UI

`src/rpc.ts` is fixed. `src/plugin/rpc.ts` adapts the manager to it and emits
`changed` events.

UI (Solid, `@opencode/plugin/gui`):
- panel `agentkaban` (side panel, width 720), titlebar item, command palette entries,
  settings page. Board list per project directory. Live detail: summary chips, DAG,
  task drawer (result/question/verification/lease), event stream, controls
  (answer / retry / cancel / halt / resume / preset). No task creation composer:
  the lead owns delegation.
- files: `src/gui.tsx` (entry), `src/gui/definition.ts` (stores/icons/i18n),
  `src/gui/setup.tsx`, `src/gui/client.ts`, `src/gui/app.tsx`, `src/gui/graph.tsx`,
  `src/gui/task.tsx`, `src/gui/events.tsx`, `src/gui/styles.css`,
  `src/gui/icons/kanban.svg`.
- follow the host adapter patterns in the previous version (read from git history:
  `git show main:src/gui/setup.tsx`). All SDK calls stay in `definition.ts`,
  `setup.tsx`, and `app.tsx`; data flows through RPC.

## Testing

- Vitest, `test/**/*.test.ts`. No OpenCode host in tests: use fakes for SessionHost,
  WorktreeHost, Clock, VerifierRunner.
- Store tests use a temp directory under `test/.tmp`.
- Property tests for the reducer: no sequence of legal events reaches an illegal
  transition; every event round-trips through JSON.
- Crash tests: kill a writer mid-append (simulate a truncated file) and recover.
- Simulation: 50-task DAG, fake clock, no overlapping writes, no double dispatch.

## Definition of done for a workstream

1. Files compile in isolation (targeted `npx vitest run test/<your>.test.ts` passes).
2. Tests cover the contract above, including error paths.
3. Commit on your branch with message `agentkaban(<name>): <summary>`.
4. Final message lists files, exports, test command/result, and any integration notes.
   Do not edit shared files. Do not push.
