import { describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import type { Board, Task } from "../src/core/types"
import { createLease, expired, isExpired, needsNudge, renewLease } from "../src/engine/leases"

const T0 = 1_700_000_000_000
const LEASE_MS = 10 * 60_000
const IDLE_MS = 3 * 60_000

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Build the widget",
    goal: "Build the widget service",
    context_refs: ["src/widget.ts"],
    accept: [{ kind: "command", spec: "npm test" }],
    depends_on: [],
    touches: { read: [], write: [] },
    agent: "build",
    isolation: "shared",
    autonomy: "assume",
    priority: 1,
    budget: {},
    review: "none",
    risk: "normal",
    status: "running",
    attempt: 1,
    created_at: T0,
    updated_at: T0,
    version: 0,
    ...overrides,
  }
}

function makeBoard(tasks: Task[] = [], overrides: Partial<Board> = {}): Board {
  return {
    id: "ses_lead",
    directory: "C:/project",
    status: "active",
    preset: "balanced",
    config: presetConfig("balanced"),
    tasks: Object.fromEntries(tasks.map((task) => [task.id, task])),
    next_task: tasks.length + 1,
    last_seq: 0,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: T0, window_tasks: 0 },
    created_at: T0,
    updated_at: T0,
    ...overrides,
  }
}

describe("createLease", () => {
  it("grants a lease starting at now with zero nudges", () => {
    expect(createLease("ses_worker", T0, LEASE_MS)).toEqual({
      session: "ses_worker",
      expires_at: T0 + LEASE_MS,
      renewed_at: T0,
      nudges: 0,
    })
  })
})

describe("renewLease", () => {
  it("extends expiry and keeps the nudge count without mutating the input", () => {
    const original = { ...createLease("ses_worker", T0, LEASE_MS), nudges: 2 }
    const snapshot = { ...original }
    const renewed = renewLease(original, T0 + 60_000, LEASE_MS)
    expect(renewed).toEqual({
      session: "ses_worker",
      expires_at: T0 + 60_000 + LEASE_MS,
      renewed_at: T0 + 60_000,
      nudges: 2,
    })
    expect(original).toEqual(snapshot)
    expect(renewed).not.toBe(original)
  })
})

describe("isExpired", () => {
  it("treats a running task with no lease as expired", () => {
    expect(isExpired(makeTask({ status: "running" }), T0)).toBe(true)
  })

  it("expires exactly at expires_at, not before", () => {
    const lease = createLease("ses_worker", T0, LEASE_MS)
    expect(isExpired(makeTask({ lease }), T0 + LEASE_MS - 1)).toBe(false)
    expect(isExpired(makeTask({ lease }), T0 + LEASE_MS)).toBe(true)
  })

  it("ignores leases on non-running tasks", () => {
    const stale = createLease("ses_worker", T0, LEASE_MS)
    expect(isExpired(makeTask({ status: "waiting_lead", lease: stale }), T0 + LEASE_MS * 10)).toBe(false)
    expect(isExpired(makeTask({ status: "done", lease: stale }), T0 + LEASE_MS * 10)).toBe(false)
    expect(isExpired(makeTask({ status: "ready" }), T0)).toBe(false)
  })
})

describe("expired", () => {
  it("returns runaways: running tasks with an expired or missing lease", () => {
    const fresh = makeTask({ id: "T-1", lease: renewLease(createLease("ses_a", T0, LEASE_MS), T0 + 60_000, LEASE_MS) })
    const stale = makeTask({ id: "T-2", lease: createLease("ses_b", T0, LEASE_MS) })
    const missing = makeTask({ id: "T-3" })
    const done = makeTask({ id: "T-4", status: "done", lease: createLease("ses_c", T0, LEASE_MS) })
    const board = makeBoard([fresh, stale, missing, done])
    const found = expired(board, T0 + LEASE_MS)
    expect(found.map((task) => task.id).sort()).toEqual(["T-2", "T-3"])
  })

  it("returns an empty array when every lease is live", () => {
    const board = makeBoard([makeTask({ lease: createLease("ses_a", T0, LEASE_MS) })])
    expect(expired(board, T0)).toEqual([])
    expect(expired(makeBoard(), T0)).toEqual([])
  })
})

describe("needsNudge", () => {
  it("nudges at exactly idle_ms since the last renewal", () => {
    const lease = createLease("ses_worker", T0, LEASE_MS)
    const task = makeTask({ lease })
    expect(needsNudge(task, T0 + IDLE_MS - 1, IDLE_MS)).toBe(false)
    expect(needsNudge(task, T0 + IDLE_MS, IDLE_MS)).toBe(true)
    expect(needsNudge(task, T0 + IDLE_MS + 1, IDLE_MS)).toBe(true)
  })

  it("does not nudge without a lease or outside running", () => {
    const lease = createLease("ses_worker", T0, LEASE_MS)
    expect(needsNudge(makeTask(), T0 + IDLE_MS, IDLE_MS)).toBe(false)
    expect(needsNudge(makeTask({ status: "waiting_lead", lease }), T0 + IDLE_MS, IDLE_MS)).toBe(false)
  })

  it("is cleared by a renewal", () => {
    const task = makeTask({ lease: createLease("ses_worker", T0, LEASE_MS) })
    expect(needsNudge(task, T0 + IDLE_MS, IDLE_MS)).toBe(true)
    const renewed = { ...task, lease: renewLease(task.lease!, T0 + IDLE_MS, LEASE_MS) }
    expect(needsNudge(renewed, T0 + IDLE_MS, IDLE_MS)).toBe(false)
    expect(needsNudge(renewed, T0 + IDLE_MS * 2, IDLE_MS)).toBe(true)
  })
})
