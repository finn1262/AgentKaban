import type { KabanEvent } from "../core/events"
import { ReducerError, reduce } from "../core/reducer"
import type { Board, Task } from "../core/types"

export interface RecoveryRepair {
  type: "task.status"
  actor: "engine"
  task: string
  data: {
    from: "running"
    to: "waiting_lead"
    reason: "lease_expired"
    patch?: Partial<Omit<Task, "id" | "status">>
  }
}

export interface RecoveryResult {
  board: Board
  warnings: string[]
  paused?: string
  repairs: RecoveryRepair[]
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function pauseMessage(error: unknown): string {
  return "recovery paused: " + messageOf(error)
}

function leaseIsLive(task: Task, now: number): boolean {
  return !!task.lease && Number.isFinite(task.lease.expires_at) && task.lease.expires_at > now
}

/**
 * Rebuilds the board from a snapshot plus the event tail, or from the full log when no
 * snapshot exists. Never writes and never invents state: a reducer disagreement leaves the
 * board exactly at the last event that reduced successfully and sets "paused".
 *
 * Running tasks with an expired or missing lease are reported as engine repairs. The caller
 * appends them (with the next seq); this function deliberately does not mutate the board.
 */
export function recover(events: KabanEvent[], snapshot: Board | undefined, now: number): RecoveryResult {
  const warnings: string[] = []
  let board: Board | undefined = snapshot
  let paused: string | undefined

  try {
    if (snapshot) {
      if (events.length > 0) {
        const lastLogged = events.reduce((max, event) => Math.max(max, event.seq), 0)
        if (lastLogged < snapshot.last_seq) {
          throw new ReducerError(
            "snapshot is ahead of the log: snapshot seq " + snapshot.last_seq + " but log ends at " + lastLogged,
            snapshot.last_seq,
          )
        }
      }
      let expected = snapshot.last_seq + 1
      let started = false
      for (const event of events) {
        if (event.seq <= snapshot.last_seq) {
          if (started) {
            throw new ReducerError(
              "event gap after snapshot: expected seq " + expected + " but found " + event.seq,
              event.seq,
            )
          }
          continue
        }
        started = true
        if (event.seq !== expected) {
          throw new ReducerError(
            "event gap after snapshot: expected seq " + expected + " but found " + event.seq,
            event.seq,
          )
        }
        board = reduce(board, event)
        expected += 1
      }
    } else {
      if (events.length === 0) throw new ReducerError("event log is empty")
      if (events[0].seq !== 1) {
        throw new ReducerError("event log must start at seq 1 but starts at seq " + events[0].seq, events[0].seq)
      }
      let expected = 1
      for (const event of events) {
        if (event.seq !== expected) {
          throw new ReducerError("event gap: expected seq " + expected + " but found " + event.seq, event.seq)
        }
        board = reduce(board, event)
        expected += 1
      }
    }
  } catch (error) {
    paused = pauseMessage(error)
  }

  if (!board) {
    // Nothing in the log produced valid state, so there is no board to show. Fail loudly
    // instead of fabricating an empty board.
    throw new Error(paused ?? "recovery failed: no board state")
  }

  const repairs: RecoveryRepair[] = []
  if (!paused) {
    for (const task of Object.values(board.tasks)) {
      if (task.status !== "running" || leaseIsLive(task, now)) continue
      const reason = task.lease ? "lease expired" : "lease missing"
      warnings.push("task " + task.id + " is running but its " + reason + "; repair to waiting_lead (lease_expired)")
      repairs.push({
        type: "task.status",
        actor: "engine",
        task: task.id,
        data: { from: "running", to: "waiting_lead", reason: "lease_expired" },
      })
    }
  }

  return { board, warnings, paused, repairs }
}
