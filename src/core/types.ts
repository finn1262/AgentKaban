/**
 * AgentKaban data model. Tasks and boards are plain serializable objects that live in
 * the append-only event log; this file is the single source of truth for their shape.
 *
 * Rules:
 * - No OpenCode imports here. This module must stay unit-testable in a bare Node process.
 * - Every field written to disk must be JSON-serializable.
 */

export const STATUSES = [
  "pending",
  "ready",
  "running",
  "waiting_lead",
  "done",
  "failed",
  "cancelled",
] as const

export type Status = (typeof STATUSES)[number]

export const TERMINAL_STATUSES = ["done", "failed", "cancelled"] as const
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number]

export const isTerminal = (status: Status): status is TerminalStatus =>
  (TERMINAL_STATUSES as readonly string[]).includes(status)

/** P0 is most urgent. */
export type Priority = 0 | 1 | 2 | 3

export type ModelTier = "fast" | "standard" | "deep"

export type Risk = "normal" | "high"

export type Isolation = "shared" | "worktree"

/** Delegation-time ambiguity policy. */
export type Autonomy = "assume" | "ask"

export type ReviewGate = "none" | "verify" | { agent: string }

export type Preset = "strict" | "balanced" | "autonomous"

export type BoardStatus = "active" | "paused" | "archived"

/** Who caused a state change. Used by the actor-aware state machine. */
export type Actor = "lead" | "worker" | "engine" | "system"

export type CheckKind = "command" | "file_exists" | "assert"

export interface Check {
  kind: CheckKind
  /**
   * - command: shell command, exit code 0 passes.
   * - file_exists: project-relative path that must exist.
   * - assert: "path::substring" — the file must contain the substring.
   */
  spec: string
}

export interface Touches {
  /** Globs that may be read. Held shared. */
  read: string[]
  /** Globs that may be written. Held exclusively. */
  write: string[]
}

export interface TaskBudget {
  max_turns?: number
  max_tokens?: number
  max_minutes?: number
}

export interface Lease {
  session: string
  /** Epoch milliseconds. */
  expires_at: number
  renewed_at: number
  /** How many idle nudges this lease has received. */
  nudges: number
}

export type ChangeOp = "add" | "mod" | "del"

export interface Change {
  path: string
  op: ChangeOp
}

export interface Followup {
  title: string
  why: string
}

/**
 * A live "what is the worker doing now" update. The worker owns the latest value;
 * it is replaced (not appended) so status, await and the UI can always show one line.
 */
export interface TaskProgress {
  /** <= 80 words. A short, current description of the work in flight. */
  summary: string
  /** Optional short phase or next step, for example "running tests". */
  step?: string
  /** Optional 0-100 completion estimate. */
  percent?: number
  updated_at: number
}

export interface Result {
  /** <= 60 words. This is the only text pushed to the lead on completion. */
  digest: string
  /** <= 300 words. Returned by kaban_get. */
  summary: string
  changes: Change[]
  artifacts: string[]
  verification: { check: string; ok: boolean; output_ref?: string }[]
  assumptions: string[]
  followups: Followup[]
}

export interface Question {
  text: string
  options?: string[]
  recommended?: string
}

export type WaitingReason =
  | "asked"
  | "blocked"
  | "lease_expired"
  | "no_terminal_call"
  | "verification_failed"
  | "dep_failed"
  | "spawn_failed"
  | "review_failed"
  | "lead_requested"

export interface VerificationState {
  attempted: number
  passed: boolean
  checks: { check: string; ok: boolean; output_ref?: string }[]
  last_run_at: number
  /** Set when a reviewer agent gate ran. */
  reviewer?: { agent: string; verdict: "pass" | "fail"; notes: string }
}

export interface Task {
  id: string
  /** Lead-chosen short name, unique per board, used for depends_on inside one batch. */
  alias?: string
  title: string
  /** Optional lead-facing summary of the task, distinct from the goal. */
  description?: string
  goal: string
  /** Paths, symbols or URLs. Never bulk inlined text. */
  context_refs: string[]
  accept: Check[]
  depends_on: string[]
  touches: Touches
  /** Worker agent type. Defaults to config.worker_agent. */
  agent: string
  model_tier?: ModelTier
  isolation: Isolation
  autonomy: Autonomy
  /** Defaults the worker may pick when autonomy is "assume". */
  assume_policy?: string
  priority: Priority
  budget: TaskBudget
  review: ReviewGate
  /** Reuse the worker session of a finished task with this id. */
  continue_in?: string
  risk: Risk
  status: Status
  attempt: number
  lease?: Lease
  /** Worker session id. */
  session?: string
  result?: Result
  /** Latest live update from the worker. Cleared when a new attempt starts. */
  progress?: TaskProgress
  question?: Question
  waiting_reason?: WaitingReason
  verification?: VerificationState
  /** Parent task when this task belongs to a sub-lead board. */
  parent_task?: string
  created_at: number
  updated_at: number
  started_at?: number
  ended_at?: number
  /** Per-task optimistic version, incremented on every patch. */
  version: number
}

export interface ModelRef {
  providerID: string
  id: string
  variant?: string
}

export interface BoardConfig {
  preset: Preset
  max_concurrent: number
  max_tasks_per_hour: number
  /** Depth cap for sub-lead delegation. v1 hard-caps at 1. */
  max_depth: number
  attempt_cap: number
  max_fix_rounds: number
  lease_ms: number
  idle_ms: number
  await_default_s: number
  debounce_ms: number
  budget_tokens: number
  budget_usd: number
  worker_agent: string
  default_autonomy: Autonomy
  review_default: ReviewGate
  share_findings: boolean
  auto_retry_on_expiry: number
  model_tiers: Partial<Record<ModelTier, ModelRef>>
}

export interface BoardBudget {
  tokens: number
  cost_usd: number
  tasks: number
}

export interface BoardCounters {
  /** Rolling window used by the per-hour creation limiter. */
  window_started_at: number
  window_tasks: number
}

export interface Board {
  /** The lead session id. This is the board key. */
  id: string
  /** Canonical project root. All task paths must resolve inside it. */
  directory: string
  status: BoardStatus
  preset: Preset
  config: BoardConfig
  tasks: Record<string, Task>
  /** Monotonic counter used for T-1, T-2... */
  next_task: number
  /** Highest applied event seq. */
  last_seq: number
  budget: BoardBudget
  counters: BoardCounters
  created_at: number
  updated_at: number
  paused_reason?: string
  archived_at?: number
}

export const taskLabel = (task: Pick<Task, "id" | "title">): string => task.id + " " + task.title

export const isTaskTerminal = (task: Pick<Task, "status">): boolean => isTerminal(task.status)

export const emptyBudget = (): BoardBudget => ({ tokens: 0, cost_usd: 0, tasks: 0 })
