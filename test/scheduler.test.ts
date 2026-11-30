import { describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import { conflictBetween } from "../src/core/glob"
import { criticalPath, criticalPathLength, readyCount, selectRunnable, unblockTasks } from "../src/engine/scheduler"
import type { SchedulerLocks, Transition } from "../src/engine/scheduler"
import type { Board, Isolation, Priority, Status, Task, Touches } from "../src/core/types"

interface TaskSeed {
  id: string
  deps?: string[]
  status?: Status
  priority?: Priority
  created_at?: number
  touches?: Partial<Touches>
  isolation?: Isolation
}

const BASE = 1_700_000_000_000

function makeBoard(seeds: TaskSeed[]): Board {
  const tasks: Record<string, Task> = {}
  for (const seed of seeds) {
    tasks[seed.id] = {
      id: seed.id,
      title: "task " + seed.id,
      goal: "goal",
      context_refs: [],
      accept: [],
      depends_on: seed.deps ?? [],
      touches: { read: seed.touches?.read ?? [], write: seed.touches?.write ?? [] },
      agent: "build",
      isolation: seed.isolation ?? "shared",
      autonomy: "assume",
      priority: seed.priority ?? 2,
      budget: {},
      review: "none",
      risk: "normal",
      status: seed.status ?? "pending",
      attempt: 0,
      created_at: seed.created_at ?? BASE,
      updated_at: seed.created_at ?? BASE,
      version: 0,
    }
  }
  return {
    id: "ses_lead",
    directory: "C:\\project",
    status: "active",
    preset: "balanced",
    config: presetConfig("balanced"),
    tasks,
    next_task: seeds.length + 1,
    last_seq: 0,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: BASE, window_tasks: 0 },
    created_at: BASE,
    updated_at: BASE,
  }
}

function withStatus(board: Board, taskID: string, status: Status): Board {
  return { ...board, tasks: { ...board.tasks, [taskID]: { ...board.tasks[taskID], status } } }
}

/** Apply scheduler transitions the way the manager would, without the reducer. */
function apply(board: Board, transitions: Transition[]): Board {
  const tasks = { ...board.tasks }
  for (const transition of transitions) {
    const task = tasks[transition.taskID]
    tasks[transition.taskID] = {
      ...task,
      status: transition.to,
      waiting_reason: transition.to === "waiting_lead" ? transition.reason : undefined,
      updated_at: task.updated_at + 1,
      version: task.version + 1,
    }
  }
  return { ...board, tasks }
}

class FakeLocks implements SchedulerLocks {
  private held: { id: string; touches: Touches; isolation: Isolation }[] = []

  add(task: { id: string; touches: Partial<Touches>; isolation?: Isolation }): void {
    this.held.push({
      id: task.id,
      touches: { read: task.touches.read ?? [], write: task.touches.write ?? [] },
      isolation: task.isolation ?? "shared",
    })
  }

  conflict(task: Pick<Task, "id" | "touches" | "isolation">): string | undefined {
    if (task.isolation === "worktree") return undefined
    for (const held of this.held) {
      if (held.isolation === "worktree") continue
      const reason = conflictBetween(held.touches, task.touches)
      if (reason) return held.id + ": " + reason
    }
    return undefined
  }
}

const numericID = (id: string): number => Number(id.slice(2))

describe("unblockTasks", () => {
  it("promotes a dependency chain one level per pass", () => {
    let board = makeBoard([
      { id: "T-1", status: "done" },
      { id: "T-2", deps: ["T-1"] },
      { id: "T-3", deps: ["T-2"] },
      { id: "T-4" },
    ])
    expect(readyCount(board)).toBe(0)
    const first = unblockTasks(board)
    expect(first).toEqual([
      { taskID: "T-2", from: "pending", to: "ready" },
      { taskID: "T-4", from: "pending", to: "ready" },
    ])
    board = apply(board, first)
    expect(readyCount(board)).toBe(2)
    expect(unblockTasks(board)).toEqual([])

    board = withStatus(board, "T-2", "done")
    expect(unblockTasks(board)).toEqual([{ taskID: "T-3", from: "pending", to: "ready" }])
  })

  it("parks dependents of failed or cancelled work and cascades when they are abandoned", () => {
    let board = makeBoard([
      { id: "T-1", status: "failed" },
      { id: "T-2", deps: ["T-1"] },
      { id: "T-3", deps: ["T-1"], status: "ready" },
      { id: "T-4", deps: ["T-2"] },
      { id: "T-5", deps: ["T-9", "T-1"] },
    ])
    const first = unblockTasks(board)
    expect(first).toEqual([
      { taskID: "T-2", from: "pending", to: "waiting_lead", reason: "dep_failed" },
      { taskID: "T-3", from: "ready", to: "waiting_lead", reason: "dep_failed" },
      { taskID: "T-5", from: "pending", to: "waiting_lead", reason: "dep_failed" },
    ])
    board = apply(board, first)
    expect(unblockTasks(board)).toEqual([])

    // T-4 waits until the lead gives up on T-2 as well.
    board = withStatus(board, "T-2", "cancelled")
    expect(unblockTasks(board)).toEqual([
      { taskID: "T-4", from: "pending", to: "waiting_lead", reason: "dep_failed" },
    ])
  })

  it("uses numeric id order for transitions", () => {
    const board = makeBoard([
      { id: "T-10", status: "done" },
      { id: "T-11", deps: ["T-10"] },
      { id: "T-2", status: "done" },
      { id: "T-3", deps: ["T-2"] },
      { id: "T-1" },
    ])
    expect(unblockTasks(board).map((transition) => transition.taskID)).toEqual(["T-1", "T-3", "T-11"])
  })
})

describe("50-task DAG", () => {
  it("promotes every layer deterministically and never repeats a task", () => {
    const seeds: TaskSeed[] = []
    for (let index = 0; index < 50; index += 1) {
      const layer = Math.floor(index / 10)
      const within = index % 10
      const base = (layer - 1) * 10 + 1
      seeds.push({
        id: "T-" + (index + 1),
        deps: layer === 0 ? [] : ["T-" + (base + within), "T-" + (base + ((within + 1) % 10))],
      })
    }
    let board = makeBoard(seeds)
    const promoted: string[] = []
    for (let pass = 0; pass < 10; pass += 1) {
      const transitions = unblockTasks(board)
      if (!transitions.length) break
      expect(transitions).toEqual(unblockTasks(board))
      expect(transitions.map((transition) => transition.taskID)).toEqual(
        transitions.map((transition) => transition.taskID).slice().sort((a, b) => numericID(a) - numericID(b)),
      )
      promoted.push(...transitions.map((transition) => transition.taskID))
      board = apply(board, transitions)
      const tasks = { ...board.tasks }
      for (const task of Object.values(tasks)) {
        if (task.status === "ready") tasks[task.id] = { ...task, status: "done" }
      }
      board = { ...board, tasks }
    }
    expect(promoted).toHaveLength(50)
    expect(new Set(promoted).size).toBe(50)
    expect(Object.values(board.tasks).every((task) => task.status === "done")).toBe(true)
  })
})

describe("criticalPath", () => {
  it("measures the longest dependent chain counting itself", () => {
    const board = makeBoard([
      { id: "T-1" },
      { id: "T-2", deps: ["T-1"] },
      { id: "T-3", deps: ["T-2"] },
      { id: "T-4" },
      { id: "T-5", deps: ["T-4"] },
      { id: "T-6" },
    ])
    expect(criticalPathLength(board, "T-1")).toBe(3)
    expect(criticalPathLength(board, "T-2")).toBe(2)
    expect(criticalPathLength(board, "T-3")).toBe(1)
    expect(criticalPathLength(board, "T-4")).toBe(2)
    expect(criticalPathLength(board, "T-6")).toBe(1)
    expect(criticalPathLength(board, "T-99")).toBe(0)
    expect(criticalPath(board)).toEqual(["T-1", "T-2", "T-3"])
  })

  it("breaks equal-length ties by numeric task id", () => {
    const board = makeBoard([
      { id: "T-10" },
      { id: "T-11", deps: ["T-10"] },
      { id: "T-2" },
      { id: "T-3", deps: ["T-2"] },
    ])
    expect(criticalPath(board)).toEqual(["T-2", "T-3"])
  })

  it("is cycle safe", () => {
    const cyclic = makeBoard([
      { id: "T-1", deps: ["T-2"] },
      { id: "T-2", deps: ["T-1"] },
    ])
    expect(criticalPathLength(cyclic, "T-1")).toBeGreaterThan(0)
    expect(criticalPathLength(cyclic, "T-2")).toBeGreaterThan(0)
    const path = criticalPath(cyclic)
    expect(new Set(path).size).toBe(path.length)
    expect(path.length).toBeGreaterThanOrEqual(2)
  })
})

describe("selectRunnable", () => {
  it("orders by priority, then critical path length, then age and numeric id", () => {
    const board = makeBoard([
      { id: "T-1", status: "ready", priority: 2, created_at: 1000 },
      { id: "T-2", status: "ready", priority: 0, created_at: 2000 },
      { id: "T-3", status: "ready", priority: 0, created_at: 1500 },
      { id: "T-4", status: "ready", priority: 0, created_at: 1500 },
      { id: "T-5", status: "done" },
    ])
    expect(selectRunnable(board, new FakeLocks(), 10, 9000).map((task) => task.id)).toEqual([
      "T-3",
      "T-4",
      "T-2",
      "T-1",
    ])
  })

  it("puts longer downstream chains first even when they are newer", () => {
    const board = makeBoard([
      { id: "T-1", status: "ready", created_at: 5000 },
      { id: "T-2", deps: ["T-1"] },
      { id: "T-6", deps: ["T-2"] },
      { id: "T-4", status: "ready", created_at: 3000 },
      { id: "T-5", deps: ["T-4"] },
      { id: "T-3", status: "ready", created_at: 1000 },
    ])
    expect(selectRunnable(board, new FakeLocks(), 10, 0).map((task) => task.id)).toEqual(["T-1", "T-4", "T-3"])
  })

  it("skips tasks that conflict with held locks", () => {
    const board = makeBoard([
      { id: "T-1", status: "ready", priority: 0, touches: { write: ["src/a.ts"] } },
      { id: "T-2", status: "ready", priority: 1, touches: { write: ["src/b.ts"] } },
      { id: "T-3", status: "ready", priority: 2, touches: { read: ["src/a.ts"] } },
      { id: "T-4", status: "ready", priority: 3, touches: { read: ["src/c.ts"] } },
      { id: "T-5", status: "ready", priority: 3, isolation: "worktree", touches: { write: ["src/a.ts"] } },
    ])
    const locks = new FakeLocks()
    locks.add({ id: "T-9", touches: { write: ["src/a.ts"] } })
    expect(selectRunnable(board, locks, 10, 0).map((task) => task.id)).toEqual(["T-2", "T-4", "T-5"])
  })

  it("serializes conflicting tasks inside one batch", () => {
    const board = makeBoard([
      { id: "T-1", status: "ready", priority: 0, touches: { write: ["src/a.ts"] } },
      { id: "T-2", status: "ready", priority: 1, touches: { write: ["src/a.ts"] } },
      { id: "T-3", status: "ready", priority: 2, touches: { write: ["src/b.ts"] } },
      { id: "T-4", status: "ready", priority: 3, touches: { read: ["src/a.ts"] } },
    ])
    // T-4 reads a.ts, which T-1 already claimed in this batch.
    expect(selectRunnable(board, new FakeLocks(), 10, 0).map((task) => task.id)).toEqual(["T-1", "T-3"])
  })

  it("respects capacity and does not count skipped tasks against it", () => {
    const board = makeBoard([
      { id: "T-1", status: "ready", priority: 0, touches: { write: ["src/a.ts"] } },
      { id: "T-2", status: "ready", priority: 1 },
      { id: "T-3", status: "ready", priority: 2 },
      { id: "T-4", status: "running" },
      { id: "T-5", status: "waiting_lead" },
    ])
    const locks = new FakeLocks()
    locks.add({ id: "T-9", touches: { write: ["src/a.ts"] } })
    expect(readyCount(board)).toBe(3)
    expect(selectRunnable(board, locks, 2, 0).map((task) => task.id)).toEqual(["T-2", "T-3"])
    expect(selectRunnable(board, new FakeLocks(), 0, 0)).toEqual([])
    expect(selectRunnable(board, new FakeLocks(), -4, 0)).toEqual([])
    expect(selectRunnable(board, new FakeLocks(), 10, 0)).toHaveLength(3)
  })

  it("is deterministic and orders equal tasks by numeric id", () => {
    const board = makeBoard([
      { id: "T-10", status: "ready", priority: 1, created_at: 1000 },
      { id: "T-2", status: "ready", priority: 1, created_at: 1000 },
      { id: "T-1", status: "ready", priority: 1, created_at: 1000 },
    ])
    const first = selectRunnable(board, new FakeLocks(), 10, 123)
    const second = selectRunnable(board, new FakeLocks(), 10, 999)
    expect(first.map((task) => task.id)).toEqual(["T-1", "T-2", "T-10"])
    expect(second).toEqual(first)
  })
})
