import type { Actor, Status, Task } from "./types"

const ALLOWED: Record<Status, Partial<Record<Status, Actor[]>>> = {
  inbox: {
    ready: ["planner", "user"],
    done: ["user"],
    cancelled: ["planner", "user"],
  },
  ready: {
    in_progress: ["dispatcher"],
    needs_review: ["planner", "user"],
    blocked: ["planner", "user"],
    done: ["user"],
    cancelled: ["planner", "user"],
  },
  in_progress: {
    done: ["worker", "system"],
    ready: ["system"],
    needs_review: ["worker", "dispatcher", "system"],
    blocked: ["worker", "dispatcher"],
    cancelled: ["user"],
  },
  needs_review: {
    ready: ["user", "system"],
    in_progress: ["user"],
    done: ["user", "system"],
    blocked: ["user"],
    cancelled: ["user", "planner"],
  },
  blocked: {
    ready: ["user", "planner", "system"],
    done: ["user"],
    cancelled: ["user", "planner"],
  },
  done: {
    ready: ["user"],
    cancelled: ["user"],
  },
  cancelled: {
    ready: ["user"],
    inbox: ["user"],
    done: ["user"],
  },
}

export class TransitionError extends Error {
  constructor(from: Status, to: Status, actor: Actor) {
    super("Illegal transition " + from + " -> " + to + " for " + actor)
    this.name = "TransitionError"
  }
}

export function canTransition(from: Status, to: Status, actor: Actor): boolean {
  if (from === to) return true
  return (ALLOWED[from]?.[to] ?? []).includes(actor)
}

export function assertTransition(from: Status, to: Status, actor: Actor): void {
  if (!canTransition(from, to, actor)) throw new TransitionError(from, to, actor)
}

export function findCycle(tasks: Task[], id: string, dependsOn: string[]): string[] | undefined {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const walk = (current: string, stack: string[]): string[] | undefined => {
    if (current === id) return [...stack, current]
    const task = byId.get(current)
    if (!task) return undefined
    if (stack.includes(current)) return undefined
    for (const dep of task.depends_on) {
      const found = walk(dep, [...stack, current])
      if (found) return found
    }
    return undefined
  }
  for (const dep of dependsOn) {
    const found = walk(dep, [id])
    if (found) return found
  }
  return undefined
}

export function depthOf(tasks: Task[], id: string): number {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  let depth = 0
  let cursor = byId.get(id)
  const seen = new Set<string>()
  while (cursor?.parent && !seen.has(cursor.parent)) {
    seen.add(cursor.parent)
    depth += 1
    cursor = byId.get(cursor.parent)
  }
  return depth
}
