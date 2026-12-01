import type { Board, Task } from "../core/types"

/** The creation limiter counts tasks in a rolling one-hour window. */
export const WINDOW_MS = 60 * 60_000

export const ESTIMATE_BASE = 1200
export const ESTIMATE_PER_GOAL_WORD = 10
export const ESTIMATE_PER_CONTEXT_REF = 150
export const ESTIMATE_PER_ACCEPT = 80
export const ESTIMATE_MIN = 1000
export const ESTIMATE_MAX = 50_000

export interface BudgetDecision {
  ok: boolean
  reason?: string
  /** Tasks still allowed in the current creation window. Present on rate_limit rejections. */
  remaining?: number
  /** Tasks requested by this delegation batch. Present on rate_limit rejections. */
  requested?: number
  /** Configured hourly creation cap. Present on rate_limit rejections. */
  limit?: number
}

export interface BudgetRemaining {
  /** Tokens left before the hard cap. Infinity when budget_tokens is 0 (unlimited). */
  tokens: number
  /** USD left before the hard cap. Infinity when budget_usd is 0 (unlimited). */
  cost_usd: number
}

const countGoalWords = (goal: string): number => {
  const trimmed = goal.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

/**
 * Cheap, deterministic pre-dispatch estimate. It intentionally over-counts rather than
 * under-counts so a reservation is more likely to cover the real worker session.
 */
export function estimateTaskTokens(task: Task): number {
  const estimate =
    ESTIMATE_BASE +
    ESTIMATE_PER_GOAL_WORD * countGoalWords(task.goal) +
    ESTIMATE_PER_CONTEXT_REF * task.context_refs.length +
    ESTIMATE_PER_ACCEPT * task.accept.length
  return Math.min(ESTIMATE_MAX, Math.max(ESTIMATE_MIN, Math.round(estimate)))
}

/**
 * Creation rate check for a batch. Only the rolling window is consulted; session
 * budgets are enforced at dispatch time, when the estimated cost is known. The whole
 * batch must fit in the remaining allowance so one delegate call cannot overshoot the
 * hourly limit. A requested count above the cap is rejected even in a fresh window.
 */
export function creationAllowed(board: Board, now: number, requested = 1): BudgetDecision {
  const limit = board.config.max_tasks_per_hour
  const started = board.counters.window_started_at
  const elapsed = now - started
  const windowElapsed = !Number.isFinite(elapsed) || elapsed < 0 || elapsed >= WINDOW_MS
  const used = windowElapsed ? 0 : board.counters.window_tasks
  const remaining = Math.max(0, limit - used)
  if (requested > remaining) {
    return { ok: false, reason: "rate_limit", remaining, requested, limit }
  }
  return { ok: true }
}

/**
 * Reserve one task budget before dispatch. A session budget of 0 means unlimited; a
 * positive budget is a hard cap and the reservation must fit in what remains.
 */
export function dispatchAllowed(board: Board, task: Task): BudgetDecision {
  const estimate = estimateTaskTokens(task)
  const tokenLimit = board.config.budget_tokens
  if (tokenLimit > 0 && board.budget.tokens + estimate > tokenLimit) {
    return { ok: false, reason: "session_budget" }
  }
  const usdLimit = board.config.budget_usd
  if (usdLimit > 0 && board.budget.cost_usd + (estimate / 1000) * 0.01 > usdLimit) {
    return { ok: false, reason: "session_budget_usd" }
  }
  return { ok: true }
}

/** Remaining hard budget, clamped at zero. Unlimited dimensions report Infinity. */
export function boardBudgetRemaining(board: Board): BudgetRemaining {
  const tokenLimit = board.config.budget_tokens
  const usdLimit = board.config.budget_usd
  return {
    tokens: tokenLimit > 0 ? Math.max(0, tokenLimit - board.budget.tokens) : Infinity,
    cost_usd: usdLimit > 0 ? Math.max(0, usdLimit - board.budget.cost_usd) : Infinity,
  }
}
