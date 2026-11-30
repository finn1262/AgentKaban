import { conflictBetween, type LockSets } from "../core/glob"
import type { Isolation, Task } from "../core/types"

/** One task's lock footprint as reported by LockTable.holders(). */
export interface LockHolder {
  taskID: string
  session: string
  read: string[]
  write: string[]
  isolation: Isolation
}

/** Copy a task's declared paths into independent lock sets. */
export function lockSets(task: Pick<Task, "touches">): LockSets {
  return { read: [...task.touches.read], write: [...task.touches.write] }
}

/**
 * In-memory lock table for the active tasks of one board. Read globs are held shared,
 * write globs exclusively. Worktree tasks are tracked so the UI can list them, but they
 * never conflict with another task.
 */
export class LockTable {
  private readonly locks = new Map<string, LockHolder>()

  add(task: Task): void {
    const sets = lockSets(task)
    this.locks.set(task.id, {
      taskID: task.id,
      session: task.session ?? task.lease?.session ?? "",
      read: sets.read,
      write: sets.write,
      isolation: task.isolation,
    })
  }

  remove(taskID: string): void {
    this.locks.delete(taskID)
  }

  clear(): void {
    this.locks.clear()
  }

  has(taskID: string): boolean {
    return this.locks.has(taskID)
  }

  holders(): LockHolder[] {
    return [...this.locks.values()].map((holder) => ({
      ...holder,
      read: [...holder.read],
      write: [...holder.write],
    }))
  }

  conflict(task: Pick<Task, "id" | "touches" | "isolation">): string | undefined {
    if (task.isolation === "worktree") return undefined
    const sets = lockSets(task)
    for (const holder of this.locks.values()) {
      if (holder.taskID === task.id) continue
      if (holder.isolation === "worktree") continue
      const reason = conflictBetween(sets, holder)
      if (reason) return holder.taskID + ": " + reason
    }
    return undefined
  }
}
