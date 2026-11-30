import type { Board, Lease, Task } from "../core/types"

/** How long a lease lasts once granted. The lease is a soft heartbeat, not a lock. */
export function createLease(session: string, now: number, lease_ms: number): Lease {
  return { session, expires_at: now + lease_ms, renewed_at: now, nudges: 0 }
}

/** Return a renewed copy of the lease. The input lease is never mutated. */
export function renewLease(lease: Lease, now: number, lease_ms: number): Lease {
  return { ...lease, expires_at: now + lease_ms, renewed_at: now }
}

/**
 * A running task with no lease is treated as expired: the engine cannot prove the worker
 * is alive, so it must reclaim the task. Non-running tasks never hold a live lease.
 */
export function isExpired(task: Task, now: number): boolean {
  if (task.status !== "running") return false
  if (!task.lease) return true
  return now >= task.lease.expires_at
}

/** Running tasks whose lease has expired (or is missing), in board order. */
export function expired(board: Board, now: number): Task[] {
  return Object.values(board.tasks).filter((task) => task.status === "running" && isExpired(task, now))
}

/**
 * True when a running task's lease has not been renewed for at least idle_ms. Nudges are
 * sent while the lease is still valid; a fully expired lease is handled by expired().
 */
export function needsNudge(task: Task, now: number, idle_ms: number): boolean {
  if (task.status !== "running" || !task.lease) return false
  return now - task.lease.renewed_at >= idle_ms
}
