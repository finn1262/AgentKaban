import { describe, expect, it } from "vitest"
import { LockTable, lockSets } from "../src/engine/locks"
import type { Isolation, Task } from "../src/core/types"

function task(
  id: string,
  read: string[] = [],
  write: string[] = [],
  isolation: Isolation = "shared",
): Task {
  return {
    id,
    title: id,
    goal: "test task",
    context_refs: [],
    accept: [],
    depends_on: [],
    touches: { read, write },
    agent: "build",
    isolation,
    autonomy: "assume",
    priority: 1,
    budget: {},
    review: "none",
    risk: "normal",
    status: "running",
    attempt: 1,
    created_at: 1,
    updated_at: 1,
    version: 1,
  }
}

describe("lockSets", () => {
  it("copies the task arrays without mutating the input", () => {
    const source = { touches: { read: ["src/a.ts"], write: ["src/b/**"] } }
    const sets = lockSets(source)
    expect(sets).toEqual({ read: ["src/a.ts"], write: ["src/b/**"] })
    sets.read.push("src/c.ts")
    sets.write.pop()
    expect(source.touches).toEqual({ read: ["src/a.ts"], write: ["src/b/**"] })
  })
})

describe("LockTable", () => {
  it("allows read/read overlap", () => {
    const table = new LockTable()
    table.add(task("T-1", ["src/a.ts"]))
    expect(table.conflict(task("T-2", ["src/a.ts"]))).toBeUndefined()
  })

  it("reports read/write overlap from both directions", () => {
    const table = new LockTable()
    table.add(task("T-1", ["src/a.ts"]))
    expect(table.conflict(task("T-2", [], ["src/a.ts"]))).toContain("src/a.ts")

    table.clear()
    table.add(task("T-1", [], ["src/a.ts"]))
    expect(table.conflict(task("T-2", ["src/a.ts"]))).toContain("src/a.ts")
  })

  it("reports write/write overlap", () => {
    const table = new LockTable()
    table.add(task("T-1", [], ["src/**"]))
    expect(table.conflict(task("T-2", [], ["src/a.ts"]))).toContain("T-1")
  })

  it("allows disjoint path sets", () => {
    const table = new LockTable()
    table.add(task("T-1", ["src/a.ts"], ["src/a/**"]))
    expect(table.conflict(task("T-2", ["src/b.ts"], ["src/b/**"]))).toBeUndefined()
  })

  it("treats nested static prefixes as conflicting", () => {
    const table = new LockTable()
    table.add(task("T-1", [], ["src/auth/**"]))
    expect(table.conflict(task("T-2", [], ["src/auth/session.ts"]))).toBeDefined()
    expect(table.conflict(task("T-2", ["src/auth/session.ts"]))).toBeDefined()
  })

  it("never reports worktree tasks as conflicts but lists them", () => {
    const table = new LockTable()
    table.add(task("T-1", [], ["src/**"], "worktree"))
    expect(table.conflict(task("T-2", ["src/a.ts"], ["src/a.ts"]))).toBeUndefined()
    expect(table.conflict(task("T-3", [], ["src/**"], "worktree"))).toBeUndefined()
    expect(table.has("T-1")).toBe(true)
    expect(table.holders().map((holder) => holder.taskID)).toEqual(["T-1"])
    expect(table.holders()[0].isolation).toBe("worktree")
  })

  it("removes and clears holders", () => {
    const table = new LockTable()
    table.add(task("T-1", [], ["src/a.ts"]))
    table.add(task("T-2", [], ["src/b.ts"]))
    table.remove("T-1")
    expect(table.has("T-1")).toBe(false)
    expect(table.holders().map((holder) => holder.taskID)).toEqual(["T-2"])
    table.clear()
    expect(table.holders()).toEqual([])
    expect(table.has("T-2")).toBe(false)
  })

  it("ignores the task's own lock", () => {
    const table = new LockTable()
    const self = task("T-1", [], ["src/a.ts"])
    table.add(self)
    expect(table.conflict(self)).toBeUndefined()
    expect(table.conflict(task("T-2", [], ["src/a.ts"]))).toBeDefined()
  })

  it("checks every holder and reports the blocking one", () => {
    const table = new LockTable()
    table.add(task("T-1", ["docs/**"]))
    table.add(task("T-2", [], ["src/a.ts"]))
    table.add(task("T-3", [], ["src/b.ts"]))
    expect(table.holders()).toHaveLength(3)
    expect(table.conflict(task("T-4", [], ["src/b.ts"]))).toContain("T-3")
    expect(table.conflict(task("T-4", ["docs/a.md"]))).toBeUndefined()
  })

  it("returns copies from holders and replaces a re-added task", () => {
    const table = new LockTable()
    table.add(task("T-1", [], ["src/a.ts"]))
    const holders = table.holders()
    holders[0].write.push("src/x.ts")
    expect(table.conflict(task("T-2", [], ["src/x.ts"]))).toBeUndefined()

    table.add(task("T-1", [], ["src/b.ts"]))
    expect(table.holders()).toHaveLength(1)
    expect(table.conflict(task("T-2", [], ["src/a.ts"]))).toBeUndefined()
    expect(table.conflict(task("T-2", [], ["src/b.ts"]))).toBeDefined()
  })

  it("falls back to the lease session for holders", () => {
    const table = new LockTable()
    const leased = task("T-1", [], ["src/a.ts"])
    leased.lease = { session: "ses_lease", expires_at: 10, renewed_at: 1, nudges: 0 }
    table.add(leased)
    expect(table.holders()[0].session).toBe("ses_lease")

    const owned = task("T-2", [], ["src/b.ts"])
    owned.session = "ses_task"
    table.add(owned)
    expect(table.holders()[1].session).toBe("ses_task")
  })
})
