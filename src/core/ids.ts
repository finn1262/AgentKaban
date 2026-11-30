import type { Task } from "./types"

export const TASK_ID_PATTERN = /^T-(\d+)$/

export function formatTaskID(counter: number): string {
  return "T-" + counter
}

export function parseTaskID(id: string): number | undefined {
  const match = TASK_ID_PATTERN.exec(id.trim().toUpperCase())
  return match ? Number(match[1]) : undefined
}

export function normalizeTaskRef(value: string): string {
  const trimmed = value.trim()
  return TASK_ID_PATTERN.test(trimmed.toUpperCase()) ? trimmed.toUpperCase() : trimmed
}

/** Resolve an id-or-alias to a task id. Aliases are board-local. */
export function resolveTaskRef(tasks: Record<string, Task>, ref: string): string | undefined {
  const normalized = normalizeTaskRef(ref)
  if (tasks[normalized]) return normalized
  const byAlias = Object.values(tasks).find((task) => task.alias === ref.trim())
  return byAlias?.id
}
