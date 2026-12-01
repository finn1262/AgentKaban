import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { isTerminal, type Board, type BoardStatus, type Check, type ModelRef, type Preset, type Status, type Task } from "../core/types"
import { describeEvent, type KabanEvent } from "../core/events"
import { normalizeConfig, presetPatch } from "../core/config"
import { withConfig } from "../core/reducer"
import { normalizeTaskRef, resolveTaskRef } from "../core/ids"
import { confinePath } from "../core/paths"
import { BoardStore, readBoardLockOwner, type EventInput } from "../store/board-store"
import { readSnapshot } from "../store/snapshot"
import { compileBrief } from "./brief"
import { creationAllowed, dispatchAllowed, estimateTaskTokens } from "./budget"
import { IdempotencyCache } from "./idempotency"
import { createLease, expired, needsNudge, renewLease } from "./leases"
import { LockTable } from "./locks"
import { Notifier } from "./notifier"
import {
  validateAmend,
  validateAnswer,
  validateBlock,
  validateDrafts,
  validateNote,
  validateProgress,
  validateResult,
  validateRetryNote,
  type DraftTask,
} from "./policy"
import { criticalPath, selectRunnable, unblockTasks } from "./scheduler"
import { formatVerification, verifyTask } from "./verifier"
import type {
  AgentCatalog,
  AgentDescriptor,
  Clock,
  SessionHost,
  VerifierRunner,
  WorktreeHandle,
  WorktreeHost,
} from "../core/ports"
import type {
  ActionResult,
  AgentsResult,
  AwaitItem,
  AwaitResult,
  DelegateResult,
  DelegateTaskResult,
  GetResult,
  Identity,
  KabanManagerApi,
  StatusResult,
  StatusRow,
  SummaryResult,
} from "./manager-types"
import type {
  AgentsInput,
  AmendInput,
  AnswerInput,
  AskInput,
  AwaitInput,
  BlockInput,
  CancelInput,
  DelegateInput,
  DoneInput,
  GetInput,
  HaltInput,
  MessageInput,
  NoteInput,
  ProgressInput,
  RetryInput,
  StatusInput,
} from "../tools/schemas"
import type { BoardDetailView, BoardSummaryView, EventView, LockView } from "../rpc"
import { capText, table, withMore } from "../tools/response"

const TICK_MS = 10_000
const MAX_AWAIT_S = 900
const MAX_STATUS_ROWS = 100
const DEFAULT_STATUS_PAGE = 20
const DEFAULT_LOG_LINES = 40
const REVIEW_TIMEOUT_MS = 120_000
const REVIEW_POLL_MS = 2_000
/** Terminal task worktrees kept for a retry are swept after this idle window. */
const WORKTREE_RETENTION_MS = 24 * 60 * 60_000
/** A failed removal is retried by the sweep after this short backoff. */
const WORKTREE_REMOVE_RETRY_MS = 60_000

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const clean = (value: string | undefined): string => (value ?? "").replace(/\s+/g, " ").trim()
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export interface KabanManagerOptions {
  /** Project root used when a session has no more specific working directory. */
  directory: string
  sessions: SessionHost
  /** Optional project agent catalog; when present, agent ids are validated. */
  agents?: AgentCatalog
  worktrees?: WorktreeHost
  verifier?: VerifierRunner
  clock?: Clock
  /** Maximum completed idempotent call results to keep. Defaults to 500. */
  idempotencyLimit?: number
  /** Resolve the lead session's project directory. Never guessed inside the manager. */
  resolveDirectory?(sessionID: string): Promise<string | undefined> | string | undefined
  onChanged?(boardID: string, kind: string): void
}

interface WorktreeEntry {
  directory: string
  handle: WorktreeHandle
  /** Set while a remove() call is in flight so the same worktree is never removed twice. */
  removing?: boolean
  /** When remove() last failed; the retention sweep retries after a short backoff. */
  remove_failed_at?: number
}

interface Runtime {
  store: BoardStore
  locks: LockTable
  worktrees: Map<string, WorktreeEntry>
  fixRounds: Map<string, number>
  /** Bounded findings shared by workers when config.share_findings is on. */
  findings: string[]
}

/** A board known only from its snapshot, without acquiring its lock. */
interface ReadOnlyBoard {
  board: Board
  reason: string
  ownerPid?: number
}

interface Binding {
  boardID: string
  taskID: string
  session: string
}

const isActive = (board: Board): boolean => board.status === "active"
const isSettledStatus = (status: Status): boolean => isTerminal(status) || status === "waiting_lead"

function compareIDs(left: string, right: string): number {
  const a = Number(left.replace(/\D/g, ""))
  const b = Number(right.replace(/\D/g, ""))
  if (Number.isFinite(a) && Number.isFinite(b) && left.startsWith("T-") && right.startsWith("T-")) return a - b
  return left < right ? -1 : left > right ? 1 : 0
}

function countsOf(board: Board): Record<Status, number> {
  const counts: Record<Status, number> = {
    pending: 0,
    ready: 0,
    running: 0,
    waiting_lead: 0,
    done: 0,
    failed: 0,
    cancelled: 0,
  }
  for (const task of Object.values(board.tasks)) counts[task.status] += 1
  return counts
}

function statsOf(board: Board): AwaitResult["stats"] {
  const counts = countsOf(board)
  return {
    running: counts.running,
    pending: counts.pending + counts.ready,
    waiting_lead: counts.waiting_lead,
    done: counts.done,
    failed: counts.failed,
  }
}

function summaryOf(board: Board): BoardSummaryView {
  const counts = countsOf(board)
  const summary: BoardSummaryView = {
    id: board.id,
    directory: board.directory,
    project: board.directory.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? board.directory,
    status: board.status,
    preset: board.preset,
    counts,
    running: counts.running,
    waitingLead: counts.waiting_lead,
    pending: counts.pending + counts.ready,
    done: counts.done,
    failed: counts.failed,
    createdAt: board.created_at,
    updatedAt: board.updated_at,
    budget: { ...board.budget },
    eventCount: board.last_seq,
    pausedReason: board.paused_reason,
    archivedAt: board.archived_at,
  }
  // Archived boards are never writable, even when this process happens to hold the lock.
  if (board.status === "archived") summary.readOnly = true
  return summary
}

function readOnlySummary(board: ReadOnlyBoard): BoardSummaryView {
  const summary = summaryOf(board.board)
  summary.readOnly = true
  if (board.ownerPid !== undefined) summary.ownerPid = board.ownerPid
  return summary
}

function eventView(event: KabanEvent): EventView {
  const view: EventView = {
    seq: event.seq,
    at: event.at,
    type: event.type,
    actor: event.actor,
    text: describeEvent(event),
  }
  if (event.task !== undefined) view.task = event.task
  return view
}

function oneLineTask(task: Task): string {
  const bits = [task.id, task.status, "agent=" + (task.agent || "default")]
  if (task.alias) bits.push("(" + task.alias + ")")
  bits.push(task.title)
  if (task.status === "waiting_lead" && task.waiting_reason) bits.push("[" + task.waiting_reason + "]")
  if (task.progress?.summary) bits.push("now: " + clean(task.progress.summary))
  if (task.result?.digest) bits.push("digest: " + clean(task.result.digest))
  return bits.join(" ")
}

const progressLine = (task: Task): string | undefined => {
  const progress = task.progress
  if (!progress || !progress.summary) return undefined
  const bits = [clean(progress.summary)]
  if (progress.step) bits.push(clean(progress.step))
  if (typeof progress.percent === "number") bits.push(progress.percent + "%")
  return bits.join(" · ")
}

const agentNameOf = (agents: readonly AgentDescriptor[], id: string): string | undefined => {
  const agent = agents.find((entry) => entry.id === id)
  return agent && agent.name && agent.name !== agent.id ? agent.name : undefined
}

const modelText = (agent: AgentDescriptor): string => {
  if (!agent.model) return "-"
  return agent.model.providerID + "/" + agent.model.id + (agent.model.variant ? "#" + agent.model.variant : "")
}

const compareAgents = (left: AgentDescriptor, right: AgentDescriptor): number =>
  left.name.localeCompare(right.name) || left.id.localeCompare(right.id)

function questionLine(task: Task): string | undefined {
  if (!task.question) return undefined
  const parts = ["ask: " + clean(task.question.text)]
  if (task.question.recommended) parts.push("recommended: " + clean(task.question.recommended))
  return parts.join(" ")
}

/**
 * The single orchestration layer. Tools, RPC and host hooks all call this class; nothing
 * else in the plugin mutates task status. All state changes are appended to the event log.
 */
export class KabanManager implements KabanManagerApi {
  private readonly options: KabanManagerOptions
  private readonly agentCatalog?: AgentCatalog
  private readonly sessions: SessionHost
  private readonly worktrees?: WorktreeHost
  private readonly verifier: VerifierRunner
  private readonly clock: Clock
  private readonly runtimes = new Map<string, Runtime>()
  private readonly opening = new Map<string, Promise<Runtime>>()
  /** Board id -> project directory used by snapshot-only reads when no runtime exists. */
  private readonly boardDirectories = new Map<string, string>()
  /** Boards this process cannot open (archived or locked elsewhere); never holds their lock. */
  private readonly readOnlyBoards = new Map<string, ReadOnlyBoard>()
  private readonly bindings = new Map<string, Binding>()
  private readonly idempotency: IdempotencyCache
  private readonly inflight = new Map<string, Promise<unknown>>()
  private readonly listeners = new Set<(boardID: string, kind: string) => void>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly scheduling = new Set<string>()
  private readonly dispatching = new Set<string>()
  private readonly resumeNotes = new Map<string, string>()
  private readonly activeLeads = new Set<string>()
  private readonly notifier: Notifier
  private timer?: ReturnType<typeof setInterval>
  private started = false
  private disposed = false

  constructor(options: KabanManagerOptions) {
    this.options = options
    this.agentCatalog = options.agents
    this.sessions = options.sessions
    this.worktrees = options.worktrees
    this.verifier = options.verifier ?? { run: async () => ({ code: 1, output: "no verifier configured", timedOut: false }) }
    this.clock = options.clock ?? { now: () => Date.now() }
    this.idempotency = new IdempotencyCache(options.idempotencyLimit)
    this.notifier = new Notifier({
      now: () => this.now(),
      debounce_ms: 2_000,
      isLeadIdle: (boardID) => !this.activeLeads.has(boardID),
      deliver: async (boardID, text) => {
        try {
          await this.sessions.synthetic({ sessionID: boardID, text })
        } catch {
          /* best effort: the notice stays readable through kaban_status */
        }
      },
    })
  }

  private now(): number {
    return this.clock.now()
  }

  private notify(boardID: string, text: string, priority: "immediate" | "deferred"): void {
    this.notifier.push({ boardID, at: this.now(), priority, text })
  }

  private formatNotices(boardID: string, notices: { at: number; text: string }[]): string {
    if (!notices.length) return ""
    const started = notices[0].at
    const seconds = Math.round((Math.max(0, this.now() - started) / 1000) * 10) / 10
    return "<kaban_event board=" + boardID + " t=+" + seconds + "s>\n" + notices.map((notice) => notice.text).join("\n") + "\n</kaban_event>"
  }

  private decorate(boardID: string, text: string): string {
    const notices = this.notifier.drain(boardID)
    if (!notices.length) return text
    const block = this.formatNotices(boardID, notices)
    return text ? text + "\n\n" + block : block
  }

  private statsLine(board: Board): string {
    const stats = statsOf(board)
    return (
      "stats: " +
      stats.running +
      " running, " +
      stats.waiting_lead +
      " waiting_lead, " +
      stats.pending +
      " pending, " +
      stats.done +
      " done, " +
      stats.failed +
      " failed"
    )
  }

  private signal(boardID: string, kind: string): void {
    const waiters = this.waiters.get(boardID)
    if (waiters) {
      for (const wake of [...waiters]) {
        try {
          wake()
        } catch {
          /* a waiter must never break the engine */
        }
      }
    }
    for (const listener of this.listeners) {
      try {
        listener(boardID, kind)
      } catch {
        /* listeners are observers */
      }
    }
    if (this.options.onChanged) {
      try {
        this.options.onChanged(boardID, kind)
      } catch {
        /* observers are never allowed to block state changes */
      }
    }
  }

  private async emit(runtime: Runtime, input: EventInput): Promise<KabanEvent> {
    const event = await runtime.store.append(input)
    if (event.type === "board.status" && event.data.status === "archived") {
      // An archived board is finished: replay state must not outlive it.
      this.clearIdempotency(runtime.store.boardID)
    }
    this.signal(runtime.store.boardID, event.type)
    return event
  }

  private async appendStatus(
    runtime: Runtime,
    task: Task,
    to: Status,
    actor: "lead" | "worker" | "engine" | "system",
    reason?: Task["waiting_reason"],
    patch?: Partial<Omit<Task, "id" | "status">>,
  ): Promise<KabanEvent> {
    const data: {
      from: Status
      to: Status
      reason?: Task["waiting_reason"]
      patch?: Partial<Omit<Task, "id" | "status">>
    } = { from: task.status, to }
    if (reason !== undefined) data.reason = reason
    if (patch !== undefined) data.patch = patch
    const input: EventInput = { type: "task.status", actor, task: task.id, data }
    return this.emit(runtime, input)
  }

  private async appendNote(
    runtime: Runtime,
    task: Task | undefined,
    text: string,
    kind: "note" | "message" | "finding" | "log" | "error" = "note",
    author?: string,
  ): Promise<void> {
    const input: EventInput = {
      type: "task.note",
      actor: kind === "message" ? "lead" : "engine",
      data: { text: capText(text, 4000), kind },
    }
    if (task) input.task = task.id
    if (author) input.data.author = author
    await this.emit(runtime, input)
  }

  private readOnlyError(boardID: string): Error | undefined {
    const board = this.readOnlyBoards.get(boardID)
    if (!board) return undefined
    const owner = board.ownerPid === undefined ? "" : " (process " + board.ownerPid + ")"
    return new Error(
      "board " + boardID + " is read-only: " + board.reason + owner + "; actions are rejected in this window",
    )
  }

  private runtime(boardID: string): Runtime {
    const runtime = this.runtimes.get(boardID)
    if (!runtime) throw this.readOnlyError(boardID) ?? new Error("no AgentKaban board for this session; call kaban_delegate first")
    return runtime
  }

  private board(boardID: string): Board {
    return this.runtime(boardID).store.state
  }

  private resolveTask(board: Board, ref: string): Task {
    const id = resolveTaskRef(board.tasks, ref)
    if (!id) throw new Error("unknown task " + ref + "; use a task id or alias from kaban_status")
    const task = board.tasks[id]
    if (!task) throw new Error("unknown task " + ref)
    return task
  }

  /** Drop replay entries for one board, or the whole cache when no board is given. */
  private clearIdempotency(boardID?: string): void {
    if (boardID === undefined) {
      this.idempotency.clear()
      this.inflight.clear()
      return
    }
    this.idempotency.clearBoard(boardID)
    const prefix = boardID + "\u0000"
    for (const key of this.inflight.keys()) {
      if (key.startsWith(prefix)) this.inflight.delete(key)
    }
  }

  private async idempotent<T>(boardID: string, key: string | undefined, run: () => Promise<T>): Promise<T> {
    if (!key) return run()
    const cacheKey = boardID + "\u0000" + key
    if (this.idempotency.has(cacheKey)) return this.idempotency.get(cacheKey) as T
    const pending = this.inflight.get(cacheKey)
    if (pending) return pending as Promise<T>
    const promise = run()
      .then((value) => {
        // A result that lands after archive/dispose must not repopulate the cache.
        if (!this.disposed && this.runtimes.get(boardID)?.store.state.status !== "archived") {
          this.idempotency.set(cacheKey, boardID, value)
        }
        return value
      })
      .finally(() => {
        this.inflight.delete(cacheKey)
      })
    this.inflight.set(cacheKey, promise)
    return promise
  }

  identity(sessionID: string): Identity {
    const runtime = this.runtimes.get(sessionID)
    if (runtime) return { role: "lead", sessionID, boardID: sessionID }
    const binding = this.bindings.get(sessionID)
    if (binding) {
      const board = this.runtimes.get(binding.boardID)?.store.state
      const task = board?.tasks[binding.taskID]
      if (task && task.status === "running" && task.session === sessionID) {
        return { role: "worker", sessionID, boardID: binding.boardID, taskID: binding.taskID }
      }
    }
    // A session that owns a loaded board is a lead even if it only reads it.
    return { role: "none", sessionID }
  }

  private requireLead(sessionID: string): Runtime {
    const runtime = this.runtimes.get(sessionID)
    if (!runtime) {
      throw this.readOnlyError(sessionID) ?? new Error("this session does not own an AgentKaban board; the lead must call kaban_delegate")
    }
    return runtime
  }

  /** Mutating lead actions must reject archived boards, even when this process owns the lock. */
  private requireWritableLead(sessionID: string): Runtime {
    const runtime = this.requireLead(sessionID)
    if (runtime.store.state.status === "archived") {
      throw new Error("board " + sessionID + " is archived and read-only; actions are rejected in this window")
    }
    return runtime
  }

  private requireWorker(sessionID: string): { runtime: Runtime; task: Task } {
    const binding = this.bindings.get(sessionID)
    if (!binding) throw new Error("this session is not an AgentKaban worker; worker tools only accept a leased task")
    const runtime = this.runtimes.get(binding.boardID)
    if (!runtime) throw new Error("the worker board is no longer loaded")
    const task = runtime.store.state.tasks[binding.taskID]
    if (!task || task.status !== "running" || task.session !== sessionID) {
      throw new Error("this worker session has no running lease; the task is " + (task?.status ?? "missing"))
    }
    return { runtime, task }
  }

  private async resolveDirectory(sessionID: string): Promise<string> {
    if (this.options.resolveDirectory) {
      const directory = await this.options.resolveDirectory(sessionID)
      if (directory) return directory
    }
    return this.options.directory
  }

  /** Host catalog, including hidden agents. A missing or failing host yields []. */
  private async catalog(directory: string | undefined): Promise<AgentDescriptor[]> {
    if (!this.agentCatalog) return []
    try {
      const list = await this.agentCatalog.list(directory)
      return Array.isArray(list) ? list.filter((agent) => !!agent && !!agent.id) : []
    } catch {
      return []
    }
  }

  /**
   * The lead session's current model. AgentKaban makes this the worker default so the
   * whole board runs on the model the user chose, unless a task names a configured tier.
   */
  private async leadModel(boardID: string): Promise<ModelRef | undefined> {
    if (!this.sessions.model) return undefined
    try {
      return await this.sessions.model(boardID)
    } catch {
      return undefined
    }
  }

  private resolveAgent(input: string, catalog: readonly AgentDescriptor[]): AgentDescriptor | undefined {
    const value = input.trim()
    if (!value) return undefined
    return (
      catalog.find((agent) => agent.id === value) ??
      catalog.find((agent) => agent.name === value) ??
      catalog.find((agent) => agent.id.toLowerCase() === value.toLowerCase()) ??
      catalog.find((agent) => agent.name.toLowerCase() === value.toLowerCase())
    )
  }

  /**
   * Resolve explicit agent names/ids to canonical ids before a batch is validated.
   * Only explicit assignments are checked; the board default is left to the host.
   */
  private async resolveAgentDrafts(
    directory: string,
    drafts: DraftTask[],
  ): Promise<{ tasks: DraftTask[]; errors: string[] }> {
    const catalog = await this.catalog(directory)
    if (!catalog.length) return { tasks: drafts, errors: [] }
    const errors: string[] = []
    const available = catalog.map((agent) => agent.id).sort().join(", ")
    const tasks = drafts.map((draft, index) => {
      if (!draft || typeof draft !== "object" || typeof draft.agent !== "string" || !draft.agent.trim()) {
        return draft
      }
      const agent = this.resolveAgent(draft.agent, catalog)
      if (!agent) {
        errors.push("task " + (index + 1) + " agent: unknown agent \"" + draft.agent + "\"; available: " + available)
        return draft
      }
      return { ...draft, agent: agent.id }
    })
    return { tasks, errors }
  }

  private async ensureBoard(boardID: string, directoryOverride?: string): Promise<Runtime> {
    const existing = this.runtimes.get(boardID)
    if (existing) return existing
    const opening = this.opening.get(boardID)
    if (opening) return opening
    const promise = (async () => {
      const directory = directoryOverride ?? (await this.resolveDirectory(boardID))
      this.boardDirectories.set(boardID, directory)
      const store = new BoardStore({ boardID, directory })
      const result = await store.open()
      this.readOnlyBoards.delete(boardID)
      const runtime: Runtime = {
        store,
        locks: new LockTable(),
        worktrees: new Map(),
        fixRounds: new Map(),
        findings: [],
      }
      this.runtimes.set(boardID, runtime)
      for (const task of Object.values(result.board.tasks)) {
        if (task.status === "running") {
          runtime.locks.add(task)
          if (task.session) this.bindings.set(task.session, { boardID, taskID: task.id, session: task.session })
        }
      }
      if (result.warnings.length && result.board.status !== "paused") {
        await this.appendNote(runtime, undefined, result.warnings.join("; "), "error").catch(() => undefined)
      }
      if (result.board.status === "paused" && result.board.paused_reason) {
        this.notify(boardID, "paused: " + result.board.paused_reason, "immediate")
      }
      return runtime
    })()
    this.opening.set(boardID, promise)
    try {
      return await promise
    } finally {
      this.opening.delete(boardID)
    }
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    await this.discover(this.options.directory)
    await this.reconcile()
    this.timer = setInterval(() => void this.tick().catch(() => undefined), TICK_MS)
    const handle = this.timer as unknown as { unref?: () => void }
    if (typeof handle.unref === "function") handle.unref()
  }

  /** Read a board snapshot and lock owner without opening the store or taking a lock. */
  private async inspectSnapshot(directory: string, boardID: string): Promise<ReadOnlyBoard | undefined> {
    if (
      !boardID ||
      boardID === "." ||
      boardID === ".." ||
      boardID.endsWith(".") ||
      /[\\/:]/.test(boardID) ||
      /[\x00-\x1f]/.test(boardID)
    ) {
      return undefined
    }
    const root = join(directory, ".agentkaban", "boards", boardID)
    let board: Board | undefined
    try {
      board = await readSnapshot(join(root, "snapshot.json"))
    } catch {
      return undefined
    }
    if (
      !board ||
      board.id !== boardID ||
      !board.tasks ||
      typeof board.tasks !== "object" ||
      !board.config ||
      typeof board.config !== "object" ||
      !["active", "paused", "archived"].includes(board.status)
    ) {
      return undefined
    }
    const lock = await readBoardLockOwner(join(root, "board.lock"))
    const reason = board.status === "archived" ? "archived" : lock ? "open in another window" : "snapshot-only view"
    return {
      board,
      reason,
      ...(lock === undefined ? {} : { ownerPid: lock.pid }),
    }
  }

  private async inspectBoard(boardID: string): Promise<ReadOnlyBoard | undefined> {
    const directories = new Set<string>()
    const known = this.boardDirectories.get(boardID)
    if (known) directories.add(known)
    directories.add(this.options.directory)
    for (const directory of directories) {
      const inspection = await this.inspectSnapshot(directory, boardID)
      if (inspection) return inspection
    }
    return undefined
  }

  private rememberReadOnly(board: ReadOnlyBoard): void {
    this.readOnlyBoards.set(board.board.id, board)
  }

  private async readOnlyBoard(boardID: string): Promise<ReadOnlyBoard | undefined> {
    const inspection = await this.inspectBoard(boardID)
    if (inspection) {
      this.rememberReadOnly(inspection)
      return inspection
    }
    return this.readOnlyBoards.get(boardID)
  }

  private async discover(directory: string): Promise<void> {
    const root = join(directory, ".agentkaban", "boards")
    let entries: string[]
    try {
      const list = await readdir(root, { withFileTypes: true })
      entries = list.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch {
      return
    }
    for (const boardID of entries) {
      if (this.runtimes.has(boardID)) continue
      this.boardDirectories.set(boardID, directory)
      const snapshot = await this.inspectSnapshot(directory, boardID)
      // Archived boards stay visible through the snapshot, but must not be opened or locked.
      if (snapshot?.board.status === "archived") {
        this.rememberReadOnly(snapshot)
        continue
      }
      try {
        await this.ensureBoard(boardID, directory)
      } catch {
        // A locked or otherwise unavailable board remains listable from its snapshot.
        if (snapshot) this.rememberReadOnly(snapshot)
        else this.readOnlyBoards.delete(boardID)
      }
    }
  }

  private async reconcile(): Promise<void> {
    for (const runtime of [...this.runtimes.values()]) {
      const board = runtime.store.state
      if (!isActive(board)) continue
      for (const task of Object.values(board.tasks)) {
        if (task.status !== "running") continue
        const session = task.session
        if (!session) {
          await this.appendStatus(runtime, task, "waiting_lead", "engine", "lease_expired")
          runtime.locks.remove(task.id)
          continue
        }
        let alive = false
        try {
          alive = await this.sessions.exists(session)
        } catch {
          alive = true
        }
        if (!alive) {
          await this.appendStatus(runtime, task, "waiting_lead", "engine", "lease_expired")
          runtime.locks.remove(task.id)
          this.notify(board.id, "waiting_lead " + task.id + " worker session disappeared", "immediate")
        } else {
          this.bindings.set(session, { boardID: board.id, taskID: task.id, session })
        }
      }
      void this.schedule(board.id).catch(() => undefined)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.clearIdempotency()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.notifier.dispose()
    for (const runtime of this.runtimes.values()) {
      // Stop live workers before closing so no checkout disappears under a session.
      for (const task of Object.values(runtime.store.state.tasks)) {
        if (task.status !== "running" || !task.session) continue
        await this.sessions.interrupt({ sessionID: task.session }).catch(() => undefined)
      }
      // Closing the board drops every checkout it still tracks.
      await this.removeAllWorktrees(runtime, "dispose")
      await runtime.store.close().catch(() => undefined)
    }
    this.runtimes.clear()
  }

  private async tick(): Promise<void> {
    if (this.disposed) return
    for (const runtime of [...this.runtimes.values()]) {
      await this.sweepWorktrees(runtime)
      const board = runtime.store.state
      if (!isActive(board)) continue
      for (const task of expired(board, this.now())) {
        await this.appendStatus(runtime, task, "waiting_lead", "engine", "lease_expired")
        runtime.locks.remove(task.id)
        this.notify(board.id, "waiting_lead " + task.id + " lease expired", "immediate")
      }
      const current = runtime.store.state
      for (const task of Object.values(current.tasks)) {
        if (task.status !== "running" || !task.lease) continue
        if (!needsNudge(task, this.now(), current.config.idle_ms)) continue
        if (task.lease.nudges >= 1) {
          await this.appendStatus(runtime, task, "waiting_lead", "engine", "no_terminal_call")
          runtime.locks.remove(task.id)
          this.notify(current.id, "waiting_lead " + task.id + " no terminal call", "immediate")
          continue
        }
        const lease = renewLease({ ...task.lease, nudges: 1 }, this.now(), current.config.lease_ms)
        await this.emit(runtime, { type: "task.patch", actor: "engine", task: task.id, data: { patch: { lease } } })
        try {
          await this.sessions.prompt({
            sessionID: task.lease.session,
            text:
              "AgentKaban nudge: task " +
              task.id +
              " is still running. Continue, and finish with exactly one terminal call: kaban_done, kaban_ask, or kaban_block.",
          })
        } catch {
          /* lease expiry will escalate it */
        }
      }
      void this.schedule(current.id).catch(() => undefined)
    }
  }

  async schedule(boardID: string): Promise<void> {
    if (this.disposed || this.scheduling.has(boardID)) return
    this.scheduling.add(boardID)
    try {
      for (let pass = 0; pass < 25; pass += 1) {
        const runtime = this.runtimes.get(boardID)
        if (!runtime) return
        const board = runtime.store.state
        if (!isActive(board)) return
        const transitions = unblockTasks(board)
        for (const transition of transitions) {
          const task = board.tasks[transition.taskID]
          if (!task || task.status !== transition.from) continue
          await this.appendStatus(runtime, task, transition.to, "engine", transition.reason)
          if (transition.to === "waiting_lead") {
            this.notify(boardID, "waiting_lead " + task.id + " dependency failed", "immediate")
          } else if (transition.to === "ready") {
            this.signal(boardID, "ready")
          }
        }
        const current = runtime.store.state
        const running = Object.values(current.tasks).filter((task) => task.status === "running").length
        const capacity = current.config.max_concurrent - running
        if (capacity < 1) return
        const runnable = selectRunnable(current, runtime.locks, capacity, this.now())
        if (!runnable.length) {
          if (!transitions.length) return
          continue
        }
        for (const task of runnable) {
          await this.dispatch(runtime, task)
        }
      }
    } catch (error) {
      const runtime = this.runtimes.get(boardID)
      if (runtime) {
        await this.appendNote(runtime, undefined, "engine error: " + messageOf(error), "error").catch(() => undefined)
      }
    } finally {
      this.scheduling.delete(boardID)
    }
  }

  private async workspaceFor(runtime: Runtime, task: Task): Promise<{ directory: string; worktree?: WorktreeEntry }> {
    if (task.isolation !== "worktree") return { directory: runtime.store.directory }
    const existing = runtime.worktrees.get(task.id)
    if (existing) return { directory: existing.directory, worktree: existing }
    if (!this.worktrees) throw new Error("worktree isolation is not available in this host")
    const name = "agentkaban-" + task.id.toLowerCase() + "-" + (task.attempt + 1)
    const handle = await this.worktrees.create({
      directory: join(runtime.store.directory, ".worktrees", "agentkaban", name),
      name,
      source: runtime.store.directory,
    })
    const entry: WorktreeEntry = { directory: handle.directory, handle }
    runtime.worktrees.set(task.id, entry)
    return { directory: entry.directory, worktree: entry }
  }

  /**
   * Remove one tracked worktree. The entry is marked while the host call runs so a
   * concurrent transition or sweep never issues a second remove for the same
   * directory. Failures are recorded as a note and leave the entry tracked so a
   * later sweep can retry; they never escape into a task transition.
   */
  private async removeWorktree(
    runtime: Runtime,
    taskID: string,
    reason: "done" | "cancelled" | "retention" | "archive" | "dispose",
  ): Promise<boolean> {
    const entry = runtime.worktrees.get(taskID)
    if (!entry || entry.removing) return false
    entry.removing = true
    try {
      await entry.handle.remove()
      runtime.worktrees.delete(taskID)
      return true
    } catch (error) {
      entry.removing = false
      entry.remove_failed_at = this.now()
      const task = runtime.store.state.tasks[taskID]
      await this.appendNote(
        runtime,
        task,
        "worktree cleanup failed for " + taskID + " (" + reason + "): " + messageOf(error),
        "error",
      ).catch(() => undefined)
      return false
    }
  }

  private async removeAllWorktrees(
    runtime: Runtime,
    reason: "archive" | "dispose",
  ): Promise<void> {
    for (const taskID of [...runtime.worktrees.keys()]) {
      await this.removeWorktree(runtime, taskID, reason)
    }
  }

  /**
   * Retention sweep for worktrees that outlive their task: terminal tasks older
   * than WORKTREE_RETENTION_MS (failed worktrees are kept that long for a retry)
   * plus prompt retries of removals that failed earlier. Running and waiting
   * tasks are never swept because a worker session may still use their checkout.
   */
  private async sweepWorktrees(runtime: Runtime): Promise<void> {
    const board = runtime.store.state
    const now = this.now()
    for (const [taskID, entry] of [...runtime.worktrees]) {
      if (entry.removing) continue
      const task = board.tasks[taskID]
      if (task) {
        if (!isTerminal(task.status)) continue
        const ended = task.ended_at ?? task.updated_at
        const retryRemoval =
          entry.remove_failed_at !== undefined && now - entry.remove_failed_at >= WORKTREE_REMOVE_RETRY_MS
        if (!retryRemoval && now - ended < WORKTREE_RETENTION_MS) continue
      }
      await this.removeWorktree(runtime, taskID, "retention")
    }
  }

  private async dispatch(runtime: Runtime, task: Task): Promise<void> {
    if (this.dispatching.has(task.id)) return
    this.dispatching.add(task.id)
    try {
      const board = runtime.store.state
      const fresh = board.tasks[task.id]
      if (!fresh || fresh.status !== "ready") return
      if (fresh.attempt >= board.config.attempt_cap) {
        await this.appendStatus(runtime, fresh, "failed", "engine")
        this.notify(board.id, "failed " + fresh.id + " attempt cap reached", "immediate")
        return
      }
      const budget = dispatchAllowed(board, fresh)
      if (!budget.ok) {
        this.notify(board.id, "budget throttle: " + (budget.reason ?? "no capacity") + " (dispatch paused)", "deferred")
        return
      }
      let workspace: { directory: string; worktree?: WorktreeEntry }
      try {
        workspace = await this.workspaceFor(runtime, fresh)
      } catch (error) {
        await this.appendStatus(runtime, fresh, "waiting_lead", "engine", "spawn_failed", {
          question: { text: "worktree creation failed: " + messageOf(error) },
        })
        this.notify(board.id, "waiting_lead " + fresh.id + " worktree failed", "immediate")
        return
      }

      const continueTask = fresh.continue_in ? board.tasks[fresh.continue_in] : undefined
      let sessionID: string | undefined
      let reused = false
      const candidates = [continueTask?.session, fresh.session].filter((value): value is string => !!value)
      for (const candidate of candidates) {
        try {
          if (await this.sessions.exists(candidate)) {
            sessionID = candidate
            reused = true
            break
          }
        } catch {
          /* try the next candidate */
        }
      }
      if (!sessionID) {
        // A task may pin a configured model tier. Otherwise workers inherit the lead's
        // current model, so the user does not have to configure a second model.
        const model: ModelRef | undefined = fresh.model_tier
          ? board.config.model_tiers[fresh.model_tier]
          : await this.leadModel(board.id)
        try {
          const created = await this.sessions.create({
            title: "AgentKaban " + fresh.id + " " + fresh.title,
            agent: fresh.agent,
            directory: workspace.directory,
            parentID: board.id,
            ...(model ? { model } : {}),
          })
          sessionID = created.id
        } catch (error) {
          await this.appendStatus(runtime, fresh, "waiting_lead", "engine", "spawn_failed", {
            question: { text: "worker session creation failed: " + messageOf(error) },
          })
          this.notify(board.id, "waiting_lead " + fresh.id + " spawn failed", "immediate")
          return
        }
      }

      const lease = createLease(sessionID, this.now(), board.config.lease_ms)
      // attempt counts started runs: retry bumps it before requeue, first dispatch starts at 1.
      const attempt = fresh.attempt === 0 ? 1 : fresh.attempt
      const claimed = await this.appendStatus(runtime, fresh, "running", "engine", undefined, {
        session: sessionID,
        lease,
        attempt,
        result: undefined,
        verification: undefined,
        question: undefined,
      })
      void claimed
      runtime.locks.add({ ...fresh, status: "running", session: sessionID, lease, attempt })
      this.bindings.set(sessionID, { boardID: board.id, taskID: fresh.id, session: sessionID })
      await this.emit(runtime, {
        type: "budget",
        actor: "engine",
        data: { tokens: estimateTaskTokens(fresh) },
      })

      const updated = runtime.store.state.tasks[fresh.id]
      const deps = updated.depends_on
        .map((id) => runtime.store.state.tasks[id])
        .filter((dep): dep is Task => !!dep)
      const shared =
        runtime.store.state.config.share_findings
          ? runtime.findings.filter((finding) => !finding.startsWith(fresh.id + ":")).slice(0, 5)
          : []
      const baseBrief = compileBrief({ board: runtime.store.state, task: updated, deps })
      const compiled = shared.length
        ? baseBrief + "\n\n## Shared findings from this board\n" + shared.map((finding) => "- " + finding).join("\n")
        : baseBrief
      const note = this.resumeNotes.get(fresh.id)
      this.resumeNotes.delete(fresh.id)
      const prompt =
        reused && note
          ? "Lead update for " + updated.id + ":\n" + note + "\n\nContinue the task and finish with exactly one terminal call (kaban_done, kaban_ask, or kaban_block).\n\n" + compiled
          : compiled
      try {
        await this.sessions.prompt({ sessionID, text: prompt })
      } catch (error) {
        await this.appendNote(runtime, updated, "worker prompt failed: " + messageOf(error), "error")
        await this.appendStatus(runtime, runtime.store.state.tasks[fresh.id], "waiting_lead", "engine", "spawn_failed")
        runtime.locks.remove(fresh.id)
        this.notify(board.id, "waiting_lead " + fresh.id + " prompt failed", "immediate")
      }
    } catch (error) {
      const runtimeNow = this.runtimes.get(runtime.store.boardID)
      if (runtimeNow) await this.appendNote(runtimeNow, task, "dispatch failed: " + messageOf(error), "error").catch(() => undefined)
    } finally {
      this.dispatching.delete(task.id)
    }
  }

  async delegate(sessionID: string, input: DelegateInput): Promise<DelegateResult> {
    if (!this.runtimes.has(sessionID) && this.readOnlyBoards.has(sessionID)) {
      throw this.readOnlyError(sessionID) ?? new Error("board is read-only")
    }
    const runtime = await this.ensureBoard(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      let board = runtime.store.state
      if (board.status === "paused") throw new Error("board is paused: " + (board.paused_reason ?? "repair required"))
      if (board.status === "archived") throw new Error("board is archived")
      const patch: Record<string, unknown> = {}
      if (input.preset && input.preset !== board.preset) {
        Object.assign(patch, { preset: input.preset }, presetPatch(input.preset))
      }
      if (typeof input.share_findings === "boolean") patch.share_findings = input.share_findings
      // Validate against the proposed config first. Emitting board.config before the
      // batch is accepted would let a rejected delegation change the board policy.
      const proposed = Object.keys(patch).length ? withConfig(board, patch as never) : board
      const resolved = await this.resolveAgentDrafts(board.directory, input.tasks as DraftTask[])
      if (resolved.errors.length) {
        throw new Error("delegation rejected:\n" + resolved.errors.slice(0, 12).map((error) => "  " + error).join("\n"))
      }
      const validated = validateDrafts(proposed, resolved.tasks, this.now())
      if (!validated.ok || !validated.tasks) {
        const lines = validated.errors
          .slice(0, 12)
          .map((error) => "  " + (error.index === undefined ? "" : "task " + (error.index + 1) + " ") + (error.field ?? "") + ": " + error.message)
        throw new Error("delegation rejected:\n" + lines.join("\n") + (validated.errors.length > 12 ? "\n  (" + (validated.errors.length - 12) + " more)" : ""))
      }
      // The whole batch must fit: validateDrafts may not change the count, but using the
      // created tasks keeps the check tied to what is actually about to be written.
      const rate = creationAllowed(proposed, this.now(), validated.tasks.length)
      if (!rate.ok) {
        const remaining = rate.remaining ?? 0
        const requested = rate.requested ?? validated.tasks.length
        const limit = rate.limit ?? proposed.config.max_tasks_per_hour
        throw new Error(
          "creation rate limit reached: " +
            requested +
            " task" +
            (requested === 1 ? "" : "s") +
            " requested but only " +
            remaining +
            " of " +
            limit +
            " remain in this hour; try again after the window resets",
        )
      }
      if (Object.keys(patch).length) {
        await this.emit(runtime, { type: "board.config", actor: "lead", data: { patch } })
        board = runtime.store.state
      }
      const created: DelegateTaskResult[] = []
      for (const task of validated.tasks) {
        await this.emit(runtime, { type: "task.created", actor: "lead", data: { task } })
        created.push({
          id: task.id,
          alias: task.alias,
          title: task.title,
          description: task.description,
          goal: task.goal,
          agent: task.agent,
          status: "pending",
          priority: task.priority,
        })
      }
      await this.emit(runtime, { type: "budget", actor: "engine", data: { tasks: validated.tasks.length } })
      const current = runtime.store.state
      void this.schedule(sessionID).catch(() => undefined)
      const path = criticalPath(current)
      const lines = created.map(
        (task) =>
          task.id +
          (task.alias ? " (" + task.alias + ")" : "") +
          " [" +
          task.agent +
          "] " +
          task.title,
      )
      const text =
        "delegated " +
        created.length +
        " task" +
        (created.length === 1 ? "" : "s") +
        " on board " +
        sessionID +
        "\n" +
        lines.join("\n") +
        (path.length > 1 ? "\ncritical path (" + path.length + "): " + path.join(" -> ") : "")
      return { boardID: sessionID, tasks: created, critical_path: path, text: this.decorate(sessionID, text) }
    })
  }

  async agents(sessionID: string, input: AgentsInput): Promise<AgentsResult> {
    const directory = await this.resolveDirectory(sessionID)
    const catalog = await this.catalog(directory)
    if (!catalog.length) {
      return {
        agents: [],
        text:
          "agent catalog is unavailable in this host; pass an agent id directly to kaban_delegate.agent or omit it to use the board default",
      }
    }
    const includeHidden = input.include_hidden === true
    const list = catalog
      .filter((agent) => includeHidden || !agent.hidden)
      .sort(compareAgents)
    const board = this.runtimes.get(sessionID)?.store.state
    const total = new Map<string, number>()
    const running = new Map<string, number>()
    if (board) {
      for (const task of Object.values(board.tasks)) {
        total.set(task.agent, (total.get(task.agent) ?? 0) + 1)
        if (task.status === "running") running.set(task.agent, (running.get(task.agent) ?? 0) + 1)
      }
    }
    const rows = list.map((agent) => [
      agent.id === board?.config.worker_agent ? agent.id + " (default)" : agent.id,
      agent.name,
      agent.mode,
      modelText(agent),
      board ? (total.get(agent.id) ?? 0) + (running.get(agent.id) ? " (" + running.get(agent.id) + " running)" : "") : "-",
      agent.description ?? "-",
    ])
    const text =
      "agents for " +
      directory +
      " (" +
      list.length +
      (includeHidden ? "" : "; hidden omitted") +
      "):\n" +
      table(rows, ["id", "name", "mode", "model", "tasks", "description"]) +
      "\nuse an id in kaban_delegate.agent; omit it to use the board default"
    return { agents: list, text: capText(text) }
  }

  async await(sessionID: string, input: AwaitInput): Promise<AwaitResult> {
    const runtime = this.requireLead(sessionID)
    const board = runtime.store.state
    const selected: Task[] = []
    if (input.tasks && input.tasks.length) {
      for (const ref of input.tasks) selected.push(this.resolveTask(board, ref))
    } else {
      for (const task of Object.values(board.tasks)) if (!isTerminal(task.status)) selected.push(task)
    }
    const timeout_s = Math.min(MAX_AWAIT_S, Math.max(1, input.timeout_s ?? board.config.await_default_s))
    // Await timeouts are wall-clock, not the injectable engine clock.
    const started = Date.now()
    const selectedIDs = new Set(selected.map((task) => task.id))
    const isDone = (task: Task): boolean => {
      if (task.status === "waiting_lead") return true
      return input.wait_for === "any" ? isSettledStatus(task.status) : isTerminal(task.status)
    }
    this.activeLeads.add(sessionID)
    try {
      while (true) {
        const current = runtime.store.state
        const items = [...selectedIDs].map((id) => current.tasks[id]).filter((task): task is Task => !!task)
        if (items.length === 0 || items.every(isDone)) break
        if (Date.now() - started >= timeout_s * 1000) break
        await new Promise<void>((resolve) => {
          const set = this.waiters.get(sessionID) ?? new Set<() => void>()
          let settled = false
          const wake = () => {
            if (settled) return
            settled = true
            set.delete(wake)
            resolve()
          }
          set.add(wake)
          this.waiters.set(sessionID, set)
          setTimeout(wake, Math.min(1_000, Math.max(50, timeout_s * 1000 - (Date.now() - started))))
        })
      }
    } finally {
      this.activeLeads.delete(sessionID)
    }
    const current = runtime.store.state
    const items: AwaitItem[] = [...selectedIDs]
      .map((id) => current.tasks[id])
      .filter((task): task is Task => !!task)
      .map((task) => {
        const item: AwaitItem = { id: task.id, title: task.title, status: task.status, agent: task.agent }
        if (input.include !== "status" && task.result?.digest) item.digest = task.result.digest
        const progress = progressLine(task)
        if (input.include !== "digests" && progress) item.progress = progress
        if (task.waiting_reason) item.waiting_reason = task.waiting_reason
        return item
      })
    const waiting = items.filter((item) => !isTerminal(item.status as Status) && item.status !== "waiting_lead")
    const timedOut = items.length > 0 && !items.every((item) => isSettledStatus(item.status as Status))
    const lines = items.map((item) => {
      const bits = [item.status, item.id]
      if (item.agent) bits.push("@" + item.agent)
      if (item.progress) bits.push("now: " + item.progress)
      if (item.digest) bits.push("digest: " + item.digest)
      if (item.waiting_reason) bits.push("[" + item.waiting_reason + "]")
      if (item.status === "waiting_lead") {
        const task = current.tasks[item.id]
        const question = task ? questionLine(task) : undefined
        if (question) bits.push(question)
      }
      return bits.join(" ")
    })
    const text =
      (timedOut ? "timed_out after " + timeout_s + "s" : "settled") +
      "\n" +
      (lines.length ? lines.join("\n") : "(no tasks)") +
      "\n" +
      this.statsLine(current)
    return {
      timed_out: timedOut,
      items,
      waiting,
      stats: statsOf(current),
      text: this.decorate(sessionID, text),
    }
  }

  async status(sessionID: string, input: StatusInput): Promise<StatusResult> {
    const runtime = this.requireLead(sessionID)
    const board = runtime.store.state
    const all = Object.values(board.tasks).sort((left, right) => compareIDs(left.id, right.id))
    const filtered = input.statuses && input.statuses.length ? all.filter((task) => input.statuses!.includes(task.status)) : all
    const limit = Math.max(1, Math.min(MAX_STATUS_ROWS, input.limit ?? DEFAULT_STATUS_PAGE))
    const start = Math.max(0, Math.floor(input.cursor ?? 0))
    const slice = filtered.slice(start, start + limit)
    const agents = await this.catalog(board.directory)
    const rows: StatusRow[] = slice.map((task) => {
      const detail =
        task.status === "running"
          ? progressLine(task) ?? task.description ?? task.lease?.session ?? ""
          : task.result?.digest ?? task.question?.text ?? task.waiting_reason ?? task.description ?? ""
      const row: StatusRow = {
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        agent: task.agent,
        attempt: task.attempt,
        detail: clean(detail),
      }
      const name = agentNameOf(agents, task.agent)
      if (name) row.agent_name = name
      if (task.description) row.description = task.description
      const progress = progressLine(task)
      if (progress) row.progress = progress
      if (input.verbose) {
        if (task.lease) {
          row.lease = {
            session: task.lease.session,
            expires_at: task.lease.expires_at,
            nudges: task.lease.nudges,
          }
        }
        row.budget = { ...task.budget }
        if (task.verification) row.verification = task.verification
      }
      return row
    })
    const counts = countsOf(board)
    const lines = rows.map((row) => {
      let line =
        row.id +
        " P" +
        row.priority +
        " " +
        row.status +
        " @" +
        row.agent +
        " " +
        row.title +
        (row.detail ? " - " + row.detail : "")
      if (row.lease) line += " [lease " + row.lease.session + " until " + row.lease.expires_at + "]"
      if (row.verification) {
        line +=
          " [verify " +
          (row.verification.passed ? "pass" : "fail") +
          " " +
          row.verification.checks.filter((entry) => entry.ok).length +
          "/" +
          row.verification.checks.length +
          "]"
      }
      if (row.budget && Object.keys(row.budget).length) line += " [budget " + JSON.stringify(row.budget) + "]"
      return line
    })
    const next = start + slice.length < filtered.length ? start + slice.length : undefined
    const body = [
      "board " + board.id + " " + board.status + " preset=" + board.preset,
      "counts: " + Object.entries(counts).map(([status, count]) => status + "=" + count).join(" "),
      "budget: " + board.budget.tokens + " tokens, $" + board.budget.cost_usd.toFixed(4) + ", " + board.budget.tasks + " tasks",
      "critical path: " + (criticalPath(board).join(" -> ") || "(none)"),
      lines.length ? lines.join("\n") : "(no tasks)",
    ].join("\n")
    const text = withMore(this.decorate(sessionID, body), next)
    return {
      rows,
      counts,
      budget: { ...board.budget },
      text,
      ...(next === undefined ? {} : { next }),
    }
  }

  async get(sessionID: string, input: GetInput): Promise<GetResult> {
    const runtime = this.requireLead(sessionID)
    const board = runtime.store.state
    const task = this.resolveTask(board, input.task)
    const fields = input.fields && input.fields.length ? input.fields : []
    const wantsProgress = fields.includes("progress")
    const events = (await runtime.store.readAllEvents())
      .filter((event) => event.task === task.id)
      .map(eventView)
    const sections: string[] = [oneLineTask(task)]
    if (task.description) sections.push("description:\n" + task.description)
    sections.push("goal:\n" + task.goal)
    if (task.progress && !wantsProgress) {
      sections.push("progress:\n" + JSON.stringify(task.progress, null, 2))
    }
    let logTail: string | undefined
    let brief: string | undefined
    let next: number | undefined
    for (const field of fields) {
      switch (field) {
        case "result":
          sections.push("result:\n" + JSON.stringify(task.result ?? null, null, 2))
          break
        case "question":
          sections.push("question:\n" + JSON.stringify(task.question ?? null, null, 2))
          break
        case "progress":
          sections.push("progress:\n" + JSON.stringify(task.progress ?? null, null, 2))
          break
        case "verification":
          sections.push("verification:\n" + JSON.stringify(task.verification ?? null, null, 2))
          break
        case "brief": {
          const deps = task.depends_on.map((id) => board.tasks[id]).filter((dep): dep is Task => !!dep)
          brief = compileBrief({ board, task, deps })
          sections.push("brief:\n" + brief)
          break
        }
        case "log_tail": {
          const all = await this.logLines(runtime, task.id)
          const cursor = Math.max(0, Math.floor(input.cursor ?? 0))
          const page = all.slice(cursor, cursor + DEFAULT_LOG_LINES)
          logTail = page.join("\n")
          if (cursor + page.length < all.length) next = cursor + page.length
          sections.push("log_tail:\n" + (logTail || "(empty)"))
          break
        }
      }
    }
    if (events.length) sections.push("events:\n" + events.slice(-20).map((event) => event.text).join("\n"))
    const text = withMore(this.decorate(sessionID, capText(sections.join("\n\n"))), next)
    const result: GetResult = { task, events, text }
    if (logTail !== undefined) result.log_tail = logTail
    if (brief !== undefined) result.brief = brief
    if (next !== undefined) result.next = next
    return result
  }

  private async logLines(runtime: Runtime, taskID: string): Promise<string[]> {
    try {
      const file = join(runtime.store.root, "logs", taskID + ".tail")
      const text = await readFile(file, "utf8")
      return text.replace(/\r\n/g, "\n").split("\n").filter((line, index, all) => line.length > 0 || index < all.length - 1)
    } catch {
      return []
    }
  }

  async answer(sessionID: string, input: AnswerInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const board = runtime.store.state
      const task = this.resolveTask(board, input.task)
      if (task.status !== "waiting_lead") throw new Error(task.id + " is " + task.status + "; only a waiting_lead task can be answered")
      const answerCheck = validateAnswer(input.answer)
      if (!answerCheck.ok) throw new Error("answer rejected:\n" + answerCheck.errors.join("\n"))
      const patch: Partial<Omit<Task, "id" | "status">> = {}
      if (input.amend) {
        const check = validateAmend(task, input.amend as Record<string, unknown>, board)
        if (!check.ok) throw new Error("answer rejected:\n" + check.errors.join("\n"))
        if (input.amend.goal !== undefined) patch.goal = input.amend.goal
        if (input.amend.touches !== undefined) patch.touches = { ...task.touches, ...input.amend.touches }
        if (input.amend.budget !== undefined) patch.budget = input.amend.budget
        if (input.amend.accept !== undefined) patch.accept = input.amend.accept as Check[]
      }
      if (task.session) patch.session = task.session
      this.resumeNotes.set(task.id, "Answer: " + input.answer)
      await this.appendStatus(runtime, task, "ready", "lead", undefined, patch)
      await this.appendNote(runtime, task, "lead answered: " + input.answer, "message", "lead")
      void this.schedule(sessionID).catch(() => undefined)
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(sessionID, "answered " + task.id + "; requeued") }
    })
  }

  async amend(sessionID: string, input: AmendInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const board = runtime.store.state
      const task = this.resolveTask(board, input.task)
      if (isTerminal(task.status)) throw new Error(task.id + " is " + task.status + " and cannot be amended")
      const patch: Record<string, unknown> = { ...input.patch }
      if (typeof patch.agent === "string") {
        const catalog = await this.catalog(board.directory)
        if (catalog.length) {
          const agent = this.resolveAgent(patch.agent, catalog)
          if (!agent) {
            throw new Error(
              "unknown agent \"" +
                patch.agent +
                "\"; available: " +
                catalog.map((entry) => entry.id).sort().join(", "),
            )
          }
          patch.agent = agent.id
        }
      }
      const check = validateAmend(task, patch, board)
      if (!check.ok) throw new Error("amend rejected:\n" + check.errors.join("\n"))
      if (patch.touches !== undefined) patch.touches = { ...task.touches, ...(input.patch.touches ?? {}) }
      await this.emit(runtime, {
        type: "task.patch",
        actor: "lead",
        task: task.id,
        data: { patch: patch as Partial<Omit<Task, "id" | "status">> },
      })
      void this.schedule(sessionID).catch(() => undefined)
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(sessionID, "amended " + task.id) }
    })
  }

  async message(sessionID: string, input: MessageInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const task = this.resolveTask(runtime.store.state, input.task)
      if (task.status !== "running" || !task.session) throw new Error(task.id + " is not running; use kaban_answer or kaban_amend")
      await this.appendNote(runtime, task, input.text, "message", "lead")
      if (task.lease && task.session) {
        const lease = renewLease(task.lease, this.now(), runtime.store.state.config.lease_ms)
        await this.emit(runtime, { type: "task.patch", actor: "engine", task: task.id, data: { patch: { lease } } })
      }
      try {
        await this.sessions.prompt({ sessionID: task.session, text: "Lead message for " + task.id + ": " + input.text })
      } catch {
        /* the note is still recorded for the worker's next turn */
      }
      return { ok: true, text: this.decorate(sessionID, "message queued for " + task.id) }
    })
  }

  async retry(sessionID: string, input: RetryInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const board = runtime.store.state
      const task = this.resolveTask(board, input.task)
      if (!["waiting_lead", "failed", "cancelled"].includes(task.status)) {
        throw new Error(task.id + " is " + task.status + "; only waiting_lead, failed or cancelled tasks can be retried")
      }
      const noteCheck = validateRetryNote(input.note)
      if (!noteCheck.ok) throw new Error("retry rejected:\n" + noteCheck.errors.join("\n"))
      if (task.attempt >= board.config.attempt_cap) {
        throw new Error(task.id + " reached attempt cap " + board.config.attempt_cap + "; amend it or delegate a new task")
      }
      const patch: Partial<Omit<Task, "id" | "status">> = { attempt: task.attempt + 1 }
      if (input.continue_in) {
        const source = this.resolveTask(board, input.continue_in)
        if (source.session) patch.session = source.session
        patch.continue_in = source.id
      }
      this.resumeNotes.set(task.id, input.note ? "Retry note: " + input.note : "Lead requested a retry.")
      await this.appendStatus(runtime, task, "ready", "lead", undefined, patch)
      if (input.changes && input.changes.length) {
        await this.appendNote(runtime, task, "retry changes: " + input.changes.join("; "), "message", "lead")
      }
      void this.schedule(sessionID).catch(() => undefined)
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(sessionID, "retried " + task.id + " (attempt " + (task.attempt + 1) + ")") }
    })
  }

  async cancel(sessionID: string, input: CancelInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const board = runtime.store.state
      const task = this.resolveTask(board, input.task)
      const targets = new Set<string>([task.id])
      if (input.cascade) {
        let changed = true
        while (changed) {
          changed = false
          for (const candidate of Object.values(board.tasks)) {
            if (targets.has(candidate.id)) continue
            if (candidate.depends_on.some((dependency) => targets.has(dependency))) {
              targets.add(candidate.id)
              changed = true
            }
          }
        }
      }
      const cancelled: string[] = []
      for (const id of targets) {
        const current = runtime.store.state.tasks[id]
        if (!current || isTerminal(current.status)) continue
        if (current.session && current.status === "running") {
          try {
            await this.sessions.interrupt({ sessionID: current.session })
          } catch {
            /* the session may already be gone */
          }
        }
        await this.appendStatus(runtime, current, "cancelled", "lead")
        runtime.locks.remove(id)
        if (current.session) this.bindings.delete(current.session)
        // Cancelling may discard uncommitted work, so the checkout is disposable.
        await this.removeWorktree(runtime, id, "cancelled")
        cancelled.push(id)
      }
      void this.schedule(sessionID).catch(() => undefined)
      return {
        ok: true,
        task: runtime.store.state.tasks[task.id],
        text: this.decorate(sessionID, cancelled.length ? "cancelled " + cancelled.join(", ") : task.id + " was already terminal"),
      }
    })
  }

  async halt(sessionID: string, input: HaltInput): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    return this.idempotent(sessionID, input.idempotency_key, async () => {
      const board = runtime.store.state
      if (board.status === "paused") return { ok: true, text: "board already paused" }
      await this.emit(runtime, {
        type: "board.status",
        actor: "lead",
        data: { status: "paused", reason: input.reason ?? "halted by lead" },
      })
      this.notify(sessionID, "paused: " + (input.reason ?? "halted by lead"), "immediate")
      return { ok: true, text: this.decorate(sessionID, "board paused; no new dispatch") }
    })
  }

  async resume(sessionID: string): Promise<ActionResult> {
    const runtime = this.requireLead(sessionID)
    const board = runtime.store.state
    if (board.status === "active") return { ok: true, text: "board already active" }
    if (board.status === "archived") throw new Error("archived boards cannot be resumed")
    await this.emit(runtime, { type: "board.status", actor: "lead", data: { status: "active" } })
    void this.schedule(sessionID).catch(() => undefined)
    return { ok: true, text: this.decorate(sessionID, "board resumed") }
  }

  async setPreset(sessionID: string, preset: Preset): Promise<ActionResult> {
    const runtime = this.requireWritableLead(sessionID)
    await this.emit(runtime, {
      type: "board.config",
      actor: "lead",
      data: { patch: { preset, ...presetPatch(preset) } },
    })
    void this.schedule(sessionID).catch(() => undefined)
    return { ok: true, text: this.decorate(sessionID, "preset set to " + preset) }
  }

  async note(sessionID: string, input: NoteInput): Promise<ActionResult> {
    const { runtime, task } = this.requireWorker(sessionID)
    return this.idempotent(runtime.store.boardID, input.idempotency_key, async () => {
      const check = validateNote(input.text)
      if (!check.ok) throw new Error("note rejected:\n" + check.errors.join("\n"))
      await this.appendNote(runtime, task, input.text, input.finding ? "finding" : "note", "worker")
      const lease = task.lease ? renewLease(task.lease, this.now(), runtime.store.state.config.lease_ms) : undefined
      if (lease) await this.emit(runtime, { type: "task.patch", actor: "worker", task: task.id, data: { patch: { lease } } })
      if (input.finding && runtime.store.state.config.share_findings) {
        runtime.findings.unshift(task.id + ": " + clean(input.text))
        runtime.findings.splice(5)
        this.notify(runtime.store.boardID, "finding " + task.id + ": " + clean(input.text), "deferred")
      }
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(runtime.store.boardID, "noted " + task.id) }
    })
  }

  async progress(sessionID: string, input: ProgressInput): Promise<ActionResult> {
    const { runtime, task } = this.requireWorker(sessionID)
    return this.idempotent(runtime.store.boardID, input.idempotency_key, async () => {
      const check = validateProgress({
        summary: input.summary,
        step: input.step,
        percent: input.percent,
      })
      if (!check.ok) {
        throw new Error("progress rejected, shorten it and call kaban_progress again:\n" + check.errors.join("\n"))
      }
      const now = this.now()
      const progress: Task["progress"] = {
        summary: clean(input.summary),
        ...(input.step !== undefined && input.step.trim() ? { step: clean(input.step) } : {}),
        ...(input.percent !== undefined ? { percent: input.percent } : {}),
        updated_at: now,
      }
      const patch: Partial<Omit<Task, "id" | "status">> = { progress }
      if (task.lease) patch.lease = renewLease(task.lease, now, runtime.store.state.config.lease_ms)
      await this.emit(runtime, {
        type: "task.patch",
        actor: "worker",
        task: task.id,
        data: { patch },
      })
      return {
        ok: true,
        task: runtime.store.state.tasks[task.id],
        text: this.decorate(
          runtime.store.boardID,
          "progress saved for " + task.id + ": " + clean(progress.summary),
        ),
      }
    })
  }

  async done(sessionID: string, input: DoneInput): Promise<ActionResult> {
    const { runtime, task } = this.requireWorker(sessionID)
    return this.idempotent(runtime.store.boardID, input.idempotency_key, async () => {
      const check = validateResult(task, input.result)
      if (!check.ok) {
        throw new Error("result rejected, fix and call kaban_done again:\n" + check.errors.join("\n"))
      }
      let verification = task.verification
      const needsVerify = task.review !== "none"
      if (needsVerify) {
        const workspace = runtime.worktrees.get(task.id)?.directory ?? runtime.store.directory
        let outputIndex = 0
        const state = await verifyTask({
          task,
          workspace,
          runner: this.verifier,
          timeout_ms: 60_000,
          writeOutput: async (text) =>
            runtime.store.writeArtifact(task.id, "verify-" + task.attempt + "-" + ++outputIndex + ".txt", text),
        })
        verification = state
        if (!state.passed) {
          const rounds = runtime.fixRounds.get(task.id) ?? 0
          if (rounds < runtime.store.state.config.max_fix_rounds) {
            runtime.fixRounds.set(task.id, rounds + 1)
            await this.emit(runtime, {
              type: "task.patch",
              actor: "engine",
              task: task.id,
              data: { patch: { verification: state } },
            })
            await this.appendNote(runtime, task, formatVerification(state), "error")
            try {
              await this.sessions.prompt({
                sessionID,
                text:
                  "Verification failed for " +
                  task.id +
                  ":\n" +
                  formatVerification(state) +
                  "\nFix the failures, then call kaban_done again. Do not call kaban_done until the checks pass.",
              })
            } catch {
              /* the next lease tick escalates */
            }
            return { ok: false, task: runtime.store.state.tasks[task.id], text: "verification failed; fix round " + (rounds + 1) + " of " + runtime.store.state.config.max_fix_rounds }
          }
          await this.appendStatus(runtime, task, "waiting_lead", "engine", "verification_failed", {
            result: input.result,
            verification: state,
          })
          runtime.locks.remove(task.id)
          this.notify(runtime.store.boardID, "waiting_lead " + task.id + " verification failed: " + formatVerification(state), "immediate")
          return { ok: false, task: runtime.store.state.tasks[task.id], text: this.decorate(runtime.store.boardID, "verification failed; escalated to lead") }
        }
      }
      const reviewer = task.review && typeof task.review === "object" ? task.review.agent : undefined
      if (reviewer) {
        const verdict = await this.runReviewer(runtime, task, input.result, reviewer)
        if (!verdict.ok) {
          await this.appendStatus(runtime, task, "waiting_lead", "engine", "review_failed", {
            result: input.result,
            verification,
            question: { text: "reviewer " + reviewer + ": " + verdict.notes },
          })
          runtime.locks.remove(task.id)
          this.notify(runtime.store.boardID, "waiting_lead " + task.id + " reviewer failed: " + clean(verdict.notes), "immediate")
          return { ok: false, task: runtime.store.state.tasks[task.id], text: this.decorate(runtime.store.boardID, "review failed; escalated to lead") }
        }
        if (verification) verification = { ...verification, reviewer: { agent: reviewer, verdict: "pass", notes: verdict.notes } }
      }
      await this.appendStatus(runtime, task, "done", "engine", undefined, {
        result: input.result,
        ...(verification ? { verification } : {}),
      })
      runtime.locks.remove(task.id)
      this.bindings.delete(sessionID)
      // The worker has submitted its result; its checkout is no longer needed.
      await this.removeWorktree(runtime, task.id, "done")
      const verified = verification ? " verified " + verification.checks.filter((item) => item.ok).length + "/" + verification.checks.length : ""
      this.notify(runtime.store.boardID, "done " + task.id + " '" + task.title + "' digest: " + clean(input.result.digest) + verified, "deferred")
      void this.schedule(runtime.store.boardID).catch(() => undefined)
      return {
        ok: true,
        task: runtime.store.state.tasks[task.id],
        text: this.decorate(runtime.store.boardID, "accepted " + task.id + ". Stop now; the lead has the digest."),
      }
    })
  }

  private async runReviewer(
    runtime: Runtime,
    task: Task,
    result: DoneInput["result"],
    agent: string,
  ): Promise<{ ok: boolean; notes: string }> {
    const verdictName = "review-" + task.attempt + ".txt"
    const verdictRef = runtime.store.artifactRef(task.id, verdictName)
    const verdictPath = confinePath(runtime.store.directory, verdictRef)
    let session: string | undefined
    try {
      const created = await this.sessions.create({
        title: "AgentKaban reviewer " + task.id,
        agent,
        directory: workspaceForReview(runtime, task),
        parentID: runtime.store.boardID,
      })
      session = created.id
      await this.sessions.prompt({
        sessionID: session,
        text:
          "You are a read-only reviewer for AgentKaban task " +
          task.id +
          ". Review the implementation against the goal and acceptance checks.\nGoal: " +
          task.goal +
          "\nAcceptance: " +
          JSON.stringify(task.accept) +
          "\nResult: " +
          JSON.stringify(result) +
          "\nWrite exactly one line to " +
          verdictPath +
          ": PASS <short note> or FAIL <short reason>. Do not modify project files.",
      })
      const deadline = this.now() + REVIEW_TIMEOUT_MS
      while (this.now() < deadline) {
        try {
          const text = await readFile(verdictPath, "utf8")
          const line = text.split(/\r?\n/).find((value) => value.trim().length > 0)?.trim() ?? ""
          if (/^PASS\b/i.test(line)) return { ok: true, notes: line.slice(4).trim() }
          if (/^FAIL\b/i.test(line)) return { ok: false, notes: line.slice(4).trim() }
        } catch {
          /* the reviewer has not written the verdict yet */
        }
        await sleep(REVIEW_POLL_MS)
      }
      return { ok: false, notes: "reviewer timed out after " + Math.round(REVIEW_TIMEOUT_MS / 1000) + "s" }
    } catch (error) {
      return { ok: false, notes: "reviewer failed: " + messageOf(error) }
    } finally {
      if (session) await this.sessions.remove({ sessionID: session }).catch(() => undefined)
    }
  }

  async ask(sessionID: string, input: AskInput): Promise<ActionResult> {
    const { runtime, task } = this.requireWorker(sessionID)
    return this.idempotent(runtime.store.boardID, input.idempotency_key, async () => {
      if (task.autonomy !== "ask" && task.risk !== "high") {
        throw new Error(
          task.id + " uses autonomy=assume. Do not ask; choose the option matching assume_policy, log it in result.assumptions, and continue.",
        )
      }
      if (input.options && input.options.length < 2) throw new Error("kaban_ask needs at least two concrete options")
      if (input.recommended && input.options && !input.options.includes(input.recommended)) {
        throw new Error("recommended must be one of the provided options")
      }
      const question = {
        text: input.question,
        ...(input.options ? { options: input.options } : {}),
        ...(input.recommended ? { recommended: input.recommended } : {}),
      }
      await this.appendStatus(runtime, task, "waiting_lead", "worker", "asked", { question })
      runtime.locks.remove(task.id)
      this.bindings.delete(sessionID)
      this.notify(runtime.store.boardID, "waiting_lead " + task.id + " ask: '" + clean(input.question) + "'" + (input.recommended ? " recommended: " + clean(input.recommended) : ""), "immediate")
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(runtime.store.boardID, "question submitted for " + task.id + ". Stop now; the lead will answer.") }
    })
  }

  async block(sessionID: string, input: BlockInput): Promise<ActionResult> {
    const { runtime, task } = this.requireWorker(sessionID)
    return this.idempotent(runtime.store.boardID, input.idempotency_key, async () => {
      const check = validateBlock({ reason: input.reason, evidence: input.evidence })
      if (!check.ok) throw new Error("block rejected:\n" + check.errors.join("\n"))
      await this.appendNote(runtime, task, "blocked: " + input.reason + (input.evidence ? " | evidence: " + input.evidence : ""), "error")
      await this.appendStatus(runtime, task, "waiting_lead", "worker", "blocked", {
        question: { text: input.reason + (input.evidence ? " (" + input.evidence + ")" : "") },
      })
      runtime.locks.remove(task.id)
      this.bindings.delete(sessionID)
      this.notify(runtime.store.boardID, "waiting_lead " + task.id + " blocked: " + clean(input.reason), "immediate")
      return { ok: true, task: runtime.store.state.tasks[task.id], text: this.decorate(runtime.store.boardID, "blocker recorded for " + task.id + ". Stop now.") }
    })
  }

  async boards(directory?: string): Promise<BoardSummaryView[]> {
    if (directory) await this.discover(directory)
    const views = [...this.runtimes.values()].map((runtime) => summaryOf(runtime.store.state))
    const seen = new Set(views.map((view) => view.id))
    for (const boardID of this.boardDirectories.keys()) {
      if (seen.has(boardID) || this.runtimes.has(boardID)) continue
      const inspection = await this.readOnlyBoard(boardID).catch(() => undefined)
      if (!inspection) continue
      views.push(readOnlySummary(inspection))
      seen.add(boardID)
    }
    return views.sort((left, right) => right.updatedAt - left.updatedAt)
  }

  async boardView(boardID: string): Promise<BoardDetailView> {
    const runtime = this.runtimes.get(boardID)
    if (runtime) return this.liveBoardView(runtime)
    const readOnly = await this.readOnlyBoard(boardID)
    if (!readOnly) {
      throw this.readOnlyError(boardID) ?? new Error("no AgentKaban board for this session; call kaban_delegate first")
    }
    const board = readOnly.board
    const agents = await this.catalog(board.directory)
    return {
      board: readOnlySummary(readOnly),
      config: board.config,
      agents,
      tasks: Object.values(board.tasks).sort((left, right) => compareIDs(left.id, right.id)),
      events: [],
      locks: [],
      critical_path: criticalPath(board),
    }
  }

  private async liveBoardView(runtime: Runtime): Promise<BoardDetailView> {
    const board = runtime.store.state
    const agents = await this.catalog(board.directory)
    const events: EventView[] = []
    const page = await runtime.store.readEvents(Math.max(1, board.last_seq - 49), 50)
    for (const event of page.events) events.push(eventView(event))
    const locks: LockView[] = runtime.locks.holders().map((holder) => ({
      taskID: holder.taskID,
      session: holder.session,
      read: holder.read,
      write: holder.write,
      isolation: holder.isolation,
    }))
    return {
      board: summaryOf(board),
      config: board.config,
      agents,
      tasks: Object.values(board.tasks).sort((left, right) => compareIDs(left.id, right.id)),
      events,
      locks,
      critical_path: criticalPath(board),
    }
  }

  async taskView(boardID: string, taskID: string): Promise<{ task: Task; events: EventView[] }> {
    const runtime = this.runtimes.get(boardID)
    if (!runtime) {
      const readOnly = await this.readOnlyBoard(boardID)
      if (!readOnly) {
        throw this.readOnlyError(boardID) ?? new Error("no AgentKaban board for this session; call kaban_delegate first")
      }
      const task = readOnly.board.tasks[taskID]
      if (!task) throw new Error("unknown task " + taskID)
      return { task, events: [] }
    }
    const board = runtime.store.state
    const task = board.tasks[taskID]
    if (!task) throw new Error("unknown task " + taskID)
    const events = (await runtime.store.readAllEvents()).filter((event) => event.task === task.id).map(eventView)
    return { task, events }
  }

  async events(boardID: string, cursor?: number, limit?: number): Promise<{ events: EventView[]; next?: number }> {
    const runtime = this.runtimes.get(boardID)
    if (!runtime) {
      const readOnly = await this.readOnlyBoard(boardID)
      if (!readOnly) {
        throw this.readOnlyError(boardID) ?? new Error("no AgentKaban board for this session; call kaban_delegate first")
      }
      // Snapshot-only views have no event log tail; paging stays empty by design.
      return { events: [] }
    }
    const page = await runtime.store.readEvents(cursor ?? 1, limit ?? 50)
    return { events: page.events.map(eventView), ...(page.next === undefined ? {} : { next: page.next }) }
  }

  async rpcAnswer(boardID: string, taskID: string, answer: string, idempotency_key?: string): Promise<{ ok: boolean; task: Task }> {
    const result = await this.answer(boardID, { task: taskID, answer, ...(idempotency_key ? { idempotency_key } : {}) })
    return { ok: result.ok, task: result.task ?? this.board(boardID).tasks[taskID] }
  }

  async rpcRetry(boardID: string, taskID: string, note?: string, idempotency_key?: string): Promise<{ ok: boolean }> {
    const result = await this.retry(boardID, { task: taskID, ...(note ? { note } : {}), ...(idempotency_key ? { idempotency_key } : {}) })
    return { ok: result.ok }
  }

  async rpcCancel(boardID: string, taskID: string, cascade?: boolean, idempotency_key?: string): Promise<{ ok: boolean }> {
    const result = await this.cancel(boardID, {
      task: taskID,
      ...(cascade === undefined ? {} : { cascade }),
      ...(idempotency_key ? { idempotency_key } : {}),
    })
    return { ok: result.ok }
  }

  async rpcHalt(boardID: string): Promise<{ ok: boolean }> {
    const result = await this.halt(boardID, { reason: "halted from AgentKaban UI" })
    return { ok: result.ok }
  }

  async rpcResume(boardID: string): Promise<{ ok: boolean }> {
    return { ok: (await this.resume(boardID)).ok }
  }

  async rpcSetPreset(boardID: string, preset: Preset, idempotency_key?: string): Promise<{ ok: boolean }> {
    const runtime = this.requireLead(boardID)
    return this.idempotent(boardID, idempotency_key, async () => ({ ok: (await this.setPreset(runtime.store.boardID, preset)).ok }))
  }

  async summary(directory?: string): Promise<SummaryResult> {
    const boards = await this.boards(directory)
    const result: SummaryResult = { boards: boards.length, running: 0, waitingLead: 0, done: 0, failed: 0 }
    for (const board of boards) {
      result.running += board.running
      result.waitingLead += board.waitingLead
      result.done += board.done
      result.failed += board.failed
    }
    return result
  }

  async sessionIdle(sessionID: string): Promise<void> {
    const binding = this.bindings.get(sessionID)
    if (!binding) {
      if (this.runtimes.has(sessionID)) await this.leadIdle(sessionID)
      return
    }
    const runtime = this.runtimes.get(binding.boardID)
    if (!runtime) return
    const task = runtime.store.state.tasks[binding.taskID]
    if (!task || task.status !== "running" || task.session !== sessionID) return
    const board = runtime.store.state
    if (!task.lease) {
      await this.appendStatus(runtime, task, "waiting_lead", "engine", "lease_expired")
      runtime.locks.remove(task.id)
      this.notify(board.id, "waiting_lead " + task.id + " no lease", "immediate")
      return
    }
    if (task.lease.nudges >= 1) {
      await this.appendStatus(runtime, task, "waiting_lead", "engine", "no_terminal_call")
      runtime.locks.remove(task.id)
      this.notify(board.id, "waiting_lead " + task.id + " no terminal call", "immediate")
      return
    }
    const lease = renewLease({ ...task.lease, nudges: 1 }, this.now(), board.config.lease_ms)
    await this.emit(runtime, { type: "task.patch", actor: "engine", task: task.id, data: { patch: { lease } } })
    try {
      await this.sessions.synthetic({
        sessionID,
        text:
          "AgentKaban: you stopped without a terminal call for " +
          task.id +
          ". Continue, then finish with exactly one of kaban_done, kaban_ask, or kaban_block.",
      })
    } catch {
      /* the lease timer escalates */
    }
  }

  async leadIdle(sessionID: string): Promise<void> {
    this.activeLeads.delete(sessionID)
    await this.notifier.flush(sessionID).catch(() => undefined)
  }

  async compactionDigest(sessionID: string): Promise<string | undefined> {
    const runtime = this.runtimes.get(sessionID)
    if (!runtime) return undefined
    const board = runtime.store.state
    const waiting = Object.values(board.tasks).filter((task) => task.status === "waiting_lead")
    const running = Object.values(board.tasks).filter((task) => task.status === "running")
    const lines = [
      "AgentKaban board " + board.id + " (" + board.status + ")",
      this.statsLine(board),
    ]
    for (const task of running.slice(0, 6)) {
      const progress = progressLine(task)
      lines.push(
        "running " +
          task.id +
          " @" +
          task.agent +
          " " +
          task.title +
          (progress ? " - now: " + progress : ""),
      )
    }
    if (running.length > 6) lines.push("(" + (running.length - 6) + " more running; call kaban_status)")
    for (const task of waiting.slice(0, 8)) {
      const question = questionLine(task)
      lines.push(
        "waiting_lead " + task.id + " @" + task.agent + " " + task.title + (question ? " - " + question : ""),
      )
    }
    if (waiting.length > 8) lines.push("(" + (waiting.length - 8) + " more waiting_lead; call kaban_status)")
    lines.push("After compaction, call kaban_status before assuming board state.")
    return lines.join("\n")
  }

  onChanged(listener: (boardID: string, kind: string) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async leadGone(sessionID: string): Promise<void> {
    const runtime = this.runtimes.get(sessionID)
    if (!runtime) return
    // Stop every live worker before its checkout disappears.
    for (const task of Object.values(runtime.store.state.tasks)) {
      if (task.status !== "running") continue
      if (task.session) await this.sessions.interrupt({ sessionID: task.session }).catch(() => undefined)
      await this.appendStatus(runtime, task, "cancelled", "engine")
      runtime.locks.remove(task.id)
      if (task.session) this.bindings.delete(task.session)
    }
    this.clearIdempotency(runtime.store.boardID)
    const board = runtime.store.state
    if (board.status !== "archived") {
      await this.emit(runtime, {
        type: "board.status",
        actor: "system",
        data: { status: "archived", reason: "lead session ended" },
      })
    }
    // Archiving ends the board lifecycle: no checkout outlives it.
    await this.removeAllWorktrees(runtime, "archive")
  }
}

function workspaceForReview(runtime: Runtime, task: Task): string {
  return runtime.worktrees.get(task.id)?.directory ?? runtime.store.directory
}

export function createManager(options: KabanManagerOptions): KabanManager {
  return new KabanManager(options)
}
