import type { Actor, BoardConfig, BoardStatus, Task, WaitingReason, Status } from "./types"

/**
 * The event log is the database. Every mutation is one of these records, appended with a
 * monotonically increasing seq. The reducer is the only thing that turns events into state.
 */
export interface EventBase {
  seq: number
  at: number
  actor: Actor
  /** Task id for task-scoped events. */
  task?: string
  /** Optional idempotency key carried through from the tool call. */
  idempotency_key?: string
}

export interface BoardCreatedEvent extends EventBase {
  type: "board.created"
  data: {
    id: string
    directory: string
    preset: BoardConfig["preset"]
    config: BoardConfig
  }
}

export interface BoardStatusEvent extends EventBase {
  type: "board.status"
  data: { status: BoardStatus; reason?: string }
}

export interface BoardConfigEvent extends EventBase {
  type: "board.config"
  data: { patch: Partial<BoardConfig> }
}

export interface TaskCreatedEvent extends EventBase {
  type: "task.created"
  data: { task: Task }
}

/** Non-status task fields: title, goal, deps, touches, budget, result, question, lease... */
export interface TaskPatchEvent extends EventBase {
  type: "task.patch"
  data: { patch: Partial<Omit<Task, "id" | "status">> }
}

/** A status transition, plus any fields that must change atomically with it. */
export interface TaskStatusEvent extends EventBase {
  type: "task.status"
  data: {
    from: Status
    to: Status
    reason?: WaitingReason
    patch?: Partial<Omit<Task, "id" | "status">>
  }
}

/** A human/agent-readable note. Notes are events; they do not mutate the task row. */
export interface TaskNoteEvent extends EventBase {
  type: "task.note"
  data: {
    text: string
    kind: "note" | "message" | "finding" | "log" | "error"
    author?: string
  }
}

export interface BudgetEvent extends EventBase {
  type: "budget"
  data: { tokens?: number; cost_usd?: number; tasks?: number }
}

export type KabanEvent =
  | BoardCreatedEvent
  | BoardStatusEvent
  | BoardConfigEvent
  | TaskCreatedEvent
  | TaskPatchEvent
  | TaskStatusEvent
  | TaskNoteEvent
  | BudgetEvent

export type KabanEventType = KabanEvent["type"]

export const KNOWN_EVENT_TYPES: readonly KabanEventType[] = [
  "board.created",
  "board.status",
  "board.config",
  "task.created",
  "task.patch",
  "task.status",
  "task.note",
  "budget",
]

export const isKabanEvent = (value: unknown): value is KabanEvent => {
  if (!value || typeof value !== "object") return false
  const event = value as { type?: unknown; seq?: unknown; at?: unknown; actor?: unknown; data?: unknown }
  return (
    typeof event.type === "string" &&
    (KNOWN_EVENT_TYPES as readonly string[]).includes(event.type) &&
    typeof event.seq === "number" &&
    typeof event.at === "number" &&
    typeof event.actor === "string" &&
    !!event.data &&
    typeof event.data === "object"
  )
}

/** Human text for the event stream UI and for kaban_get's log_tail. */
export function describeEvent(event: KabanEvent): string {
  switch (event.type) {
    case "board.created":
      return "board created for " + event.data.directory
    case "board.status":
      return "board " + event.data.status + (event.data.reason ? " (" + event.data.reason + ")" : "")
    case "board.config":
      return "config updated: " + Object.keys(event.data.patch).join(", ")
    case "task.created":
      return "created " + event.data.task.id + " " + event.data.task.title
    case "task.patch": {
      const progress = event.data.patch.progress
      if (progress) {
        const percent = typeof progress.percent === "number" ? " (" + progress.percent + "%)" : ""
        return "progress: " + progress.summary.replace(/\s+/g, " ").trim() + percent
      }
      const keys = Object.keys(event.data.patch)
      return keys.length ? "updated " + keys.join(", ") : "updated"
    }
    case "task.status":
      return event.data.from + " -> " + event.data.to + (event.data.reason ? " (" + event.data.reason + ")" : "")
    case "task.note":
      return event.data.kind + ": " + event.data.text
    case "budget":
      return "budget +" + (event.data.tokens ?? 0) + " tokens"
  }
}
