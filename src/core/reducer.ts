import { assertTransition } from "./state"
import type { KabanEvent } from "./events"
import type { Board, BoardConfig, Task } from "./types"
import { normalizeConfig } from "./config"

export class ReducerError extends Error {
  constructor(message: string, readonly seq?: number) {
    super(message)
    this.name = "ReducerError"
  }
}

function cloneBoard(board: Board): Board {
  return { ...board, tasks: { ...board.tasks }, config: { ...board.config } }
}

function cloneTask(task: Task): Task {
  return { ...task, depends_on: [...task.depends_on], context_refs: [...task.context_refs] }
}

function requireBoard(board: Board | undefined, event: KabanEvent): Board {
  if (!board) throw new ReducerError("event " + event.seq + " arrived before board.created", event.seq)
  return board
}

/**
 * Pure-ish reducer. It clones only the objects it touches and returns the new board.
 * It never writes to disk and never calls the host.
 */
export function reduce(previous: Board | undefined, event: KabanEvent): Board {
  switch (event.type) {
    case "board.created": {
      if (previous) throw new ReducerError("duplicate board.created at seq " + event.seq, event.seq)
      const config = normalizeConfig(event.data.config)
      return {
        id: event.data.id,
        directory: event.data.directory,
        status: "active",
        preset: event.data.preset,
        config,
        tasks: {},
        next_task: 1,
        last_seq: event.seq,
        budget: { tokens: 0, cost_usd: 0, tasks: 0 },
        counters: { window_started_at: event.at, window_tasks: 0 },
        created_at: event.at,
        updated_at: event.at,
      }
    }
    case "board.status": {
      const board = cloneBoard(requireBoard(previous, event))
      board.status = event.data.status
      board.paused_reason = event.data.reason
      if (event.data.status === "archived") board.archived_at = event.at
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "board.config": {
      const board = cloneBoard(requireBoard(previous, event))
      board.config = normalizeConfig({ ...board.config, ...event.data.patch })
      board.preset = board.config.preset
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "task.created": {
      const board = cloneBoard(requireBoard(previous, event))
      const task = cloneTask(event.data.task)
      if (board.tasks[task.id]) throw new ReducerError("duplicate task " + task.id, event.seq)
      board.tasks[task.id] = task
      const parsed = parseInt(task.id.replace(/\D/g, ""), 10)
      board.next_task = Math.max(board.next_task, Number.isFinite(parsed) ? parsed + 1 : 1)
      if (event.at - board.counters.window_started_at >= 3_600_000 || event.at < board.counters.window_started_at) {
        board.counters.window_started_at = event.at
        board.counters.window_tasks = 0
      }
      board.counters.window_tasks += 1
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "task.patch": {
      const board = cloneBoard(requireBoard(previous, event))
      const taskID = event.task
      if (!taskID) throw new ReducerError("task.patch has no task id", event.seq)
      const existing = board.tasks[taskID]
      if (!existing) throw new ReducerError("unknown task " + taskID, event.seq)
      const next = { ...cloneTask(existing), ...event.data.patch, updated_at: event.at, version: existing.version + 1 }
      board.tasks[taskID] = next
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "task.status": {
      const board = cloneBoard(requireBoard(previous, event))
      const taskID = event.task
      if (!taskID) throw new ReducerError("task.status has no task id", event.seq)
      const existing = board.tasks[taskID]
      if (!existing) throw new ReducerError("unknown task " + taskID, event.seq)
      if (existing.status !== event.data.from) {
        throw new ReducerError(
          "stale transition for " + taskID + ": log says " + event.data.from + ", state is " + existing.status,
          event.seq,
        )
      }
      assertTransition(event.data.from, event.data.to, event.actor)
      const next: Task = {
        ...cloneTask(existing),
        ...event.data.patch,
        status: event.data.to,
        updated_at: event.at,
        version: existing.version + 1,
      }
      if (event.data.to === "running") {
        next.started_at = event.at
        next.ended_at = undefined
        next.waiting_reason = undefined
        // A worker never starts with a stale question or result from a previous attempt.
        next.question = undefined
        next.result = undefined
        next.progress = undefined
        next.verification = undefined
      }
      if (event.data.to === "waiting_lead") {
        next.waiting_reason = event.data.reason
        // The worker is no longer running; keep its session for a warm resume.
        next.lease = undefined
      }
      if (event.data.to === "ready") {
        next.waiting_reason = undefined
        next.lease = undefined
        next.ended_at = undefined
        next.question = undefined
        next.verification = undefined
        // Reuse a session only when the transition explicitly carries one.
        if (!event.data.patch || !("session" in event.data.patch)) next.session = undefined
      }
      if (event.data.to === "done" || event.data.to === "failed" || event.data.to === "cancelled") {
        next.ended_at = event.at
        next.lease = undefined
      }
      if (event.data.to === "cancelled") {
        next.lease = undefined
        next.question = undefined
      }
      board.tasks[taskID] = next
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "task.note": {
      const board = cloneBoard(requireBoard(previous, event))
      if (event.task && !board.tasks[event.task]) throw new ReducerError("unknown task " + event.task, event.seq)
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
    case "budget": {
      const board = cloneBoard(requireBoard(previous, event))
      board.budget = {
        tokens: board.budget.tokens + (event.data.tokens ?? 0),
        cost_usd: board.budget.cost_usd + (event.data.cost_usd ?? 0),
        tasks: board.budget.tasks + (event.data.tasks ?? 0),
      }
      board.last_seq = event.seq
      board.updated_at = event.at
      return board
    }
  }
}

/** Replay, enforcing contiguous seq numbers. Used by recovery. */
export function replay(events: readonly KabanEvent[]): Board {
  let board: Board | undefined
  let expected = events.length ? events[0].seq : 1
  for (const event of events) {
    if (event.seq !== expected) {
      throw new ReducerError("event gap: expected seq " + expected + " but found " + event.seq, event.seq)
    }
    board = reduce(board, event)
    expected += 1
  }
  if (!board) throw new ReducerError("event log is empty")
  return board
}

/** Apply a config patch without an event (policy previews). */
export function withConfig(board: Board, patch: Partial<BoardConfig>): Board {
  const next = cloneBoard(board)
  next.config = normalizeConfig({ ...board.config, ...patch })
  next.preset = next.config.preset
  return next
}
