import { conflictBetween } from "../core/glob"
import { parseTaskID } from "../core/ids"
import type { Board, Status, Task, WaitingReason } from "../core/types"

/**
 * Scheduling over an immutable board. These helpers never mutate state and never append
 * events; the manager turns the returned transitions and task selections into events.
 */

export interface Transition {
  taskID: string
  from: Status
  to: Status
  reason?: WaitingReason
}

/**
 * Structural subset of `LockTable` from engine/locks.ts. Declaring only what the scheduler
 * uses keeps this module independent of the lock workstream; a LockTable satisfies it.
 */
export interface SchedulerLocks {
  conflict(task: Pick<Task, "id" | "touches" | "isolation">): string | undefined
}

const DEP_FAILED: WaitingReason = "dep_failed"

/** Numeric task ids first (T-2 before T-10), then any non-standard ids lexicographically. */
function compareIDs(left: string, right: string): number {
  const a = parseTaskID(left)
  const b = parseTaskID(right)
  if (a !== undefined && b !== undefined) return a - b
  if (a !== undefined) return -1
  if (b !== undefined) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

const dependentCache = new WeakMap<Board, Map<string, string[]>>()

/** Reverse adjacency: task id -> direct dependents, deduplicated, numeric id order. */
function dependentsOf(board: Board): Map<string, string[]> {
  const cached = dependentCache.get(board)
  if (cached) return cached
  const map = new Map<string, string[]>()
  const ids = Object.keys(board.tasks).sort(compareIDs)
  for (const id of ids) map.set(id, [])
  for (const id of ids) {
    const seen = new Set<string>()
    for (const dependency of board.tasks[id].depends_on) {
      if (!board.tasks[dependency] || seen.has(dependency)) continue
      seen.add(dependency)
      const dependents = map.get(dependency)
      if (dependents) dependents.push(id)
    }
  }
  for (const dependents of map.values()) dependents.sort(compareIDs)
  dependentCache.set(board, map)
  return map
}

/**
 * Promote work whose dependencies are satisfied and park work whose dependencies can
 * never succeed. One pass only: returned transitions are not applied, so a chain unlocks
 * one level per pass as the manager commits and completes each level.
 */
export function unblockTasks(board: Board): Transition[] {
  const transitions: Transition[] = []
  for (const taskID of Object.keys(board.tasks).sort(compareIDs)) {
    const task = board.tasks[taskID]
    if (task.status !== "pending" && task.status !== "ready") continue
    if (task.depends_on.some((dependency) => isFailed(board.tasks[dependency]))) {
      transitions.push({ taskID, from: task.status, to: "waiting_lead", reason: DEP_FAILED })
      continue
    }
    if (task.status === "pending" && task.depends_on.every((dependency) => board.tasks[dependency]?.status === "done")) {
      transitions.push({ taskID, from: "pending", to: "ready" })
    }
  }
  return transitions
}

function isFailed(task: Task | undefined): boolean {
  return task?.status === "failed" || task?.status === "cancelled"
}

export function readyCount(board: Board): number {
  let count = 0
  for (const task of Object.values(board.tasks)) if (task.status === "ready") count += 1
  return count
}

interface ChainLength {
  length: number
  cycle: boolean
}

const lengthCache = new WeakMap<Board, Map<string, number>>()

function lengthMemo(board: Board): Map<string, number> {
  let memo = lengthCache.get(board)
  if (!memo) {
    memo = new Map<string, number>()
    lengthCache.set(board, memo)
  }
  return memo
}

/** Longest chain of dependents starting at id, counting id itself. */
function chainLength(
  board: Board,
  id: string,
  dependents: Map<string, string[]>,
  memo: Map<string, number>,
  visiting: Set<string>,
): ChainLength {
  const cached = memo.get(id)
  if (cached !== undefined) return { length: cached, cycle: false }
  if (visiting.has(id)) return { length: 0, cycle: true }
  const task = board.tasks[id]
  if (!task) return { length: 0, cycle: false }
  visiting.add(id)
  let best = 0
  let cycle = false
  for (const dependent of dependents.get(id) ?? []) {
    const next = chainLength(board, dependent, dependents, memo, visiting)
    if (next.cycle) cycle = true
    if (next.length > best) best = next.length
  }
  visiting.delete(id)
  const length = best + 1
  // Cycle-influenced lengths depend on the traversal root, so only cache clean subgraphs.
  if (!cycle) memo.set(id, length)
  return { length, cycle }
}

export function criticalPathLength(board: Board, taskID: string): number {
  if (!board.tasks[taskID]) return 0
  return chainLength(board, taskID, dependentsOf(board), lengthMemo(board), new Set()).length
}

function longestChain(board: Board, start: string, dependents: Map<string, string[]>): string[] {
  const memo = lengthMemo(board)
  const path: string[] = []
  const seen = new Set<string>()
  let current: string | undefined = start
  while (current && !seen.has(current)) {
    seen.add(current)
    path.push(current)
    let bestID: string | undefined
    let bestLength = 0
    for (const dependent of dependents.get(current) ?? []) {
      if (seen.has(dependent)) continue
      // Ties keep the first (smallest numeric id) because dependents are id-sorted.
      const { length } = chainLength(board, dependent, dependents, memo, new Set(seen))
      if (length > bestLength) {
        bestLength = length
        bestID = dependent
      }
    }
    current = bestID
  }
  return path
}

/** Longest root -> leaf chain, breaking ties by the numeric id of the earlier root/child. */
export function criticalPath(board: Board): string[] {
  const ids = Object.keys(board.tasks).sort(compareIDs)
  if (!ids.length) return []
  const dependents = dependentsOf(board)
  const roots = ids.filter((id) => board.tasks[id].depends_on.every((dependency) => !board.tasks[dependency]))
  const starts = roots.length ? roots : ids
  let best: string[] = []
  for (const start of starts) {
    const chain = longestChain(board, start, dependents)
    if (chain.length > best.length) best = chain
  }
  return best
}

/**
 * Ready tasks in dispatch order: priority asc, critical path length desc, created_at asc,
 * numeric id asc. `now` is accepted for call-site symmetry with the engine clock but the
 * order uses stored timestamps, so repeated calls at different ticks are identical.
 */
export function selectRunnable(board: Board, locks: SchedulerLocks, capacity: number, now: number): Task[] {
  if (!Number.isFinite(capacity)) return []
  const limit = Math.floor(capacity)
  if (limit < 1) return []
  const ranked = Object.values(board.tasks)
    .filter((task) => task.status === "ready")
    .map((task) => ({ task, critical: criticalPathLength(board, task.id) }))
  ranked.sort((left, right) => {
    if (left.task.priority !== right.task.priority) return left.task.priority - right.task.priority
    if (left.critical !== right.critical) return right.critical - left.critical
    if (left.task.created_at !== right.task.created_at) return left.task.created_at - right.task.created_at
    return compareIDs(left.task.id, right.task.id)
  })
  const selected: Task[] = []
  const batch: { read: string[]; write: string[] }[] = []
  for (const { task } of ranked) {
    if (selected.length >= limit) break
    if (locks.conflict(task)) continue
    if (task.isolation !== "worktree") {
      const touches = { read: task.touches.read, write: task.touches.write }
      if (batch.some((held) => conflictBetween(held, touches) !== undefined)) continue
      batch.push(touches)
    }
    selected.push(task)
  }
  return selected
}
