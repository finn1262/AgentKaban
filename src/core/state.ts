import type { Actor, Status } from "./types"

/**
 * Actor-aware state machine. The engine is the only actor allowed to start or finish work:
 * workers submit intentions through kaban_done / kaban_ask / kaban_block, and the engine
 * performs the transition after its gate passes.
 */
const TRANSITIONS: Record<Status, Partial<Record<Status, readonly Actor[]>>> = {
  pending: {
    ready: ["engine"],
    waiting_lead: ["engine"], // dependency failed; the lead must decide
    cancelled: ["lead", "engine"],
  },
  ready: {
    running: ["engine"],
    waiting_lead: ["engine"], // dependency failed after the task was already ready
    cancelled: ["lead", "engine"],
  },
  running: {
    done: ["engine"],
    waiting_lead: ["worker", "engine"],
    failed: ["engine"],
    cancelled: ["lead", "engine"],
  },
  waiting_lead: {
    ready: ["lead"],
    failed: ["lead", "engine"],
    cancelled: ["lead", "engine"],
  },
  done: {},
  failed: {
    ready: ["lead"],
    cancelled: ["lead", "engine"],
  },
  cancelled: {
    ready: ["lead"],
  },
}

export class TransitionError extends Error {
  readonly from: Status
  readonly to: Status
  readonly actor: Actor
  constructor(from: Status, to: Status, actor: Actor) {
    super("Illegal transition " + from + " -> " + to + " for " + actor)
    this.name = "TransitionError"
    this.from = from
    this.to = to
    this.actor = actor
  }
}

export function canTransition(from: Status, to: Status, actor: Actor): boolean {
  if (from === to) return false
  return (TRANSITIONS[from][to] ?? []).includes(actor)
}

export function assertTransition(from: Status, to: Status, actor: Actor): void {
  if (!canTransition(from, to, actor)) throw new TransitionError(from, to, actor)
}

/** Statuses a lead may request through kaban_cancel. */
export function canCancel(status: Status): boolean {
  return !["done", "failed", "cancelled"].includes(status)
}

/** States from which the lead may requeue a task with kaban_retry. */
export const RETRYABLE: readonly Status[] = ["waiting_lead", "failed", "cancelled"]

/** The worker may only ever affect its own running task. */
export const WORKER_ACTOR: Actor = "worker"
