import { describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import type { KabanEvent } from "../src/core/events"
import { reduce, replay } from "../src/core/reducer"
import type { Board, Lease, Status, Task } from "../src/core/types"
import { recover } from "../src/store/recovery"

const NOW = 1_000_000

function boardCreated(seq = 1, at = 1_000): KabanEvent {
  return {
    seq,
    at,
    actor: "system",
    type: "board.created",
    data: { id: "ses_lead", directory: "C:/project", preset: "balanced", config: presetConfig("balanced") },
  }
}

function taskCreated(seq: number, task: Task, at = 1_000): KabanEvent {
  return { seq, at, actor: "lead", type: "task.created", data: { task } }
}

function transition(
  seq: number,
  task: string,
  from: Status,
  to: Status,
  at: number,
  patch?: Partial<Omit<Task, "id" | "status">>,
): KabanEvent {
  return {
    seq,
    at,
    actor: "engine",
    type: "task.status",
    task,
    data: { from, to, ...(patch ? { patch } : {}) },
  }
}

function patchEvent(seq: number, task: string, patch: Partial<Omit<Task, "id" | "status">>, at = 4_000): KabanEvent {
  return { seq, at, actor: "lead", type: "task.patch", task, data: { patch } }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Recovery task",
    goal: "survive recovery",
    context_refs: [],
    accept: [],
    depends_on: [],
    touches: { read: [], write: [] },
    agent: "build",
    isolation: "shared",
    autonomy: "assume",
    priority: 2,
    budget: {},
    review: "none",
    risk: "normal",
    status: "ready",
    attempt: 0,
    created_at: 1_000,
    updated_at: 2_000,
    version: 1,
    ...overrides,
  }
}

function makeLease(expires_at: number, session = "ses_worker"): Lease {
  return { session, expires_at, renewed_at: NOW - 60_000, nudges: 0 }
}

function runningLog(options: { lease?: Lease } = {}): { events: KabanEvent[]; board: Board } {
  const task = makeTask({ status: "ready" })
  const events: KabanEvent[] = [
    boardCreated(1),
    taskCreated(2, task),
    transition(3, task.id, "ready", "running", 3_000, options.lease ? { lease: options.lease } : undefined),
  ]
  return { events, board: replay(events) }
}

describe("recover", () => {
  it("replays post-snapshot events on top of the snapshot", async () => {
    const { events } = runningLog({ lease: makeLease(NOW + 60_000) })
    const all = [...events, patchEvent(4, "T-1", { title: "Updated" })]
    const snapshot = replay(events)
    const frozen = structuredClone(snapshot)

    const result = recover(all, snapshot, NOW)

    expect(result.paused).toBeUndefined()
    expect(result.board.last_seq).toBe(4)
    expect(result.board.tasks["T-1"]?.title).toBe("Updated")
    expect(result.board.tasks["T-1"]?.status).toBe("running")
    expect(result.warnings).toEqual([])
    expect(result.repairs).toEqual([])
    expect(snapshot).toEqual(frozen)
  })

  it("accepts a log containing only the post-snapshot tail", () => {
    const { events } = runningLog({ lease: makeLease(NOW + 60_000) })
    const snapshot = replay(events)
    const result = recover([patchEvent(4, "T-1", { priority: 0 })], snapshot, NOW)

    expect(result.paused).toBeUndefined()
    expect(result.board.last_seq).toBe(4)
    expect(result.board.tasks["T-1"]?.priority).toBe(0)
  })

  it("pauses when the first post-snapshot event is out of order", () => {
    const { events } = runningLog({ lease: makeLease(NOW + 60_000) })
    const snapshot = replay(events.slice(0, 2))
    const gap = [...events.slice(0, 2), patchEvent(4, "T-1", { title: "skipped seq 3" }, 4_000)]

    const result = recover(gap, snapshot, NOW)

    expect(result.paused).toMatch(/expected seq 3/)
    expect(result.board.last_seq).toBe(2)
    expect(result.board).toEqual(snapshot)
    expect(result.repairs).toEqual([])
  })

  it("keeps the last good board when a later post-snapshot event fails to reduce", () => {
    const { events } = runningLog({ lease: makeLease(NOW + 60_000) })
    const snapshot = replay(events.slice(0, 2))
    const corrupt = [...events, patchEvent(4, "T-9", { title: "unknown task" })]

    const result = recover(corrupt, snapshot, NOW)

    expect(result.paused).toMatch(/unknown task T-9/)
    expect(result.board.last_seq).toBe(3)
    expect(result.board.tasks["T-1"]?.status).toBe("running")
    expect(result.repairs).toEqual([])
  })

  it("pauses when the snapshot is ahead of the log", () => {
    const { events, board } = runningLog({ lease: makeLease(NOW + 60_000) })

    const result = recover(events.slice(0, 2), board, NOW)

    expect(result.paused).toMatch(/snapshot is ahead of the log/)
    expect(result.board).toEqual(board)
  })

  it("replays the full log without a snapshot and enforces seq 1", () => {
    const { events, board } = runningLog({ lease: makeLease(NOW + 60_000) })

    const result = recover(events, undefined, NOW)

    expect(result.paused).toBeUndefined()
    expect(result.board).toEqual(board)
    expect(result.repairs).toEqual([])
  })

  it("pauses on a gap in a full replay", () => {
    const { events } = runningLog({ lease: makeLease(NOW + 60_000) })
    const gap = [events[0], events[1], { ...events[2], seq: 5 }]

    const result = recover(gap, undefined, NOW)

    expect(result.paused).toMatch(/expected seq 3/)
    expect(result.board.last_seq).toBe(2)
  })

  it("pauses on a corrupt event without fabricating state", () => {
    const task = makeTask({ status: "ready" })
    const events: KabanEvent[] = [
      boardCreated(1),
      taskCreated(2, task),
      {
        seq: 3,
        at: 3_000,
        actor: "engine",
        type: "task.status",
        task: "T-1",
        data: { from: "pending", to: "running" },
      },
    ]

    const result = recover(events, undefined, NOW)

    expect(result.paused).toMatch(/stale transition/)
    expect(result.board.last_seq).toBe(2)
    expect(result.board.tasks["T-1"]?.status).toBe("ready")
    expect(result.board.tasks["T-1"]?.version).toBe(task.version)
    expect(result.repairs).toEqual([])
  })

  it("repairs an expired lease without mutating the board", () => {
    const { events, board } = runningLog({ lease: makeLease(NOW - 1) })
    const before = structuredClone(board)
    const result = recover(events, undefined, NOW)

    expect(result.paused).toBeUndefined()
    expect(result.repairs).toEqual([
      {
        type: "task.status",
        actor: "engine",
        task: "T-1",
        data: { from: "running", to: "waiting_lead", reason: "lease_expired" },
      },
    ])
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain("T-1")
    expect(result.warnings[0]).toContain("lease expired")
    expect(result.board).toEqual(before)
    expect(result.board.status).toBe("active")
    expect(result.board.tasks["T-1"]?.status).toBe("running")
    expect(result.board.tasks["T-1"]?.version).toBe(before.tasks["T-1"]?.version)

    const applied = reduce(result.board, { ...result.repairs[0], seq: 4, at: NOW })
    expect(applied.tasks["T-1"]?.status).toBe("waiting_lead")
    expect(applied.tasks["T-1"]?.waiting_reason).toBe("lease_expired")
  })

  it("repairs a running task with no lease", () => {
    const { events } = runningLog()
    const result = recover(events, undefined, NOW)

    expect(result.repairs).toHaveLength(1)
    expect(result.repairs[0].task).toBe("T-1")
    expect(result.warnings[0]).toContain("lease missing")
    expect(result.board.tasks["T-1"]?.status).toBe("running")
  })

  it("treats expires_at === now as expired and keeps live leases", () => {
    const boundary = runningLog({ lease: makeLease(NOW) })
    const boundaryResult = recover(boundary.events, undefined, NOW)
    expect(boundaryResult.repairs.map((repair) => repair.task)).toEqual(["T-1"])

    const live = runningLog({ lease: makeLease(NOW + 1) })
    const liveResult = recover(live.events, undefined, NOW)
    expect(liveResult.repairs).toEqual([])
    expect(liveResult.warnings).toEqual([])
    expect(liveResult.board.tasks["T-1"]?.status).toBe("running")
  })

  it("only repairs running tasks with an expired or missing lease", () => {
    const first = makeTask({ id: "T-1", title: "expired", status: "ready" })
    const second = makeTask({ id: "T-2", title: "live", status: "ready" })
    const third = makeTask({ id: "T-3", title: "done", status: "ready" })
    const events: KabanEvent[] = [
      boardCreated(1),
      taskCreated(2, first),
      taskCreated(3, second),
      taskCreated(4, third),
      transition(5, "T-1", "ready", "running", 5_000, { lease: makeLease(NOW - 5_000) }),
      transition(6, "T-2", "ready", "running", 6_000, { lease: makeLease(NOW + 5_000) }),
      transition(7, "T-3", "ready", "running", 7_000, { lease: makeLease(NOW + 5_000) }),
      transition(8, "T-3", "running", "done", 8_000),
    ]

    const result = recover(events, undefined, NOW)

    expect(result.repairs.map((repair) => repair.task)).toEqual(["T-1"])
    expect(result.warnings).toHaveLength(1)
    expect(result.board.tasks["T-1"]?.status).toBe("running")
    expect(result.board.tasks["T-2"]?.status).toBe("running")
    expect(result.board.tasks["T-3"]?.status).toBe("done")
  })

  it("returns no repairs while paused", () => {
    const { events, board } = runningLog({ lease: makeLease(NOW - 1) })
    const gap = [...events, patchEvent(5, "T-1", { title: "gap" })]

    const result = recover(gap, board, NOW)

    expect(result.paused).toMatch(/expected seq 4/)
    expect(result.board.last_seq).toBe(3)
    expect(result.repairs).toEqual([])
    expect(result.warnings).toEqual([])
  })
})
