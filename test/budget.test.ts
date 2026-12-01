import { describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import type { Board, BoardConfig, Task } from "../src/core/types"
import {
  WINDOW_MS,
  boardBudgetRemaining,
  creationAllowed,
  dispatchAllowed,
  estimateTaskTokens,
} from "../src/engine/budget"

const T0 = 1_700_000_000_000

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Build the widget",
    goal: "",
    context_refs: [],
    accept: [],
    depends_on: [],
    touches: { read: [], write: [] },
    agent: "build",
    isolation: "shared",
    autonomy: "assume",
    priority: 1,
    budget: {},
    review: "none",
    risk: "normal",
    status: "ready",
    attempt: 0,
    created_at: T0,
    updated_at: T0,
    version: 0,
    ...overrides,
  }
}

function makeBoard(overrides: Partial<Board> = {}, config: Partial<BoardConfig> = {}): Board {
  return {
    id: "ses_lead",
    directory: "C:/project",
    status: "active",
    preset: "balanced",
    config: { ...presetConfig("balanced"), ...config },
    tasks: {},
    next_task: 1,
    last_seq: 0,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: T0, window_tasks: 0 },
    created_at: T0,
    updated_at: T0,
    ...overrides,
  }
}

const words = (count: number): string => Array.from({ length: count }, () => "word").join(" ")

describe("estimateTaskTokens", () => {
  it("applies 1200 + 10/word + 150/ref + 80/accept", () => {
    const task = makeTask({
      goal: "one two three four five",
      context_refs: ["src/a.ts", "docs/b.md"],
      accept: [
        { kind: "command", spec: "npm test" },
        { kind: "file_exists", spec: "dist/out.js" },
        { kind: "assert", spec: "README.md::done" },
      ],
    })
    expect(estimateTaskTokens(task)).toBe(1200 + 50 + 300 + 240)
  })

  it("ignores whitespace when counting goal words", () => {
    expect(estimateTaskTokens(makeTask({ goal: "  one   two  " }))).toBe(1220)
  })

  it("never drops below the floor", () => {
    const estimate = estimateTaskTokens(makeTask())
    expect(estimate).toBe(1200)
    expect(estimate).toBeGreaterThanOrEqual(1000)
  })

  it("clamps at 50000", () => {
    expect(estimateTaskTokens(makeTask({ goal: words(6000) }))).toBe(50_000)
  })
})

describe("creationAllowed", () => {
  it("allows a batch that fits below the hourly limit", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 59 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + 1)).toEqual({ ok: true })
    expect(creationAllowed(board, T0 + 1, 1)).toEqual({ ok: true })
  })

  it("denies a batch that would overshoot the limit and reports the allowance", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 59 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + 1, 2)).toEqual({
      ok: false,
      reason: "rate_limit",
      remaining: 1,
      requested: 2,
      limit: 60,
    })
  })

  it("denies a single request at the limit inside the window", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 60 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + 1)).toEqual({
      ok: false,
      reason: "rate_limit",
      remaining: 0,
      requested: 1,
      limit: 60,
    })
    expect(creationAllowed(board, T0 + WINDOW_MS - 1, 1)).toEqual({
      ok: false,
      reason: "rate_limit",
      remaining: 0,
      requested: 1,
      limit: 60,
    })
  })

  it("allows a batch that exactly fills the remaining allowance", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 58 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + 1, 2)).toEqual({ ok: true })

    const empty = makeBoard({ counters: { window_started_at: T0, window_tasks: 0 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(empty, T0 + 1, 60)).toEqual({ ok: true })
  })

  it("rejects a batch larger than the hourly cap even with a fresh window", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 0 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + 1, 61)).toEqual({
      ok: false,
      reason: "rate_limit",
      remaining: 60,
      requested: 61,
      limit: 60,
    })
  })

  it("rolls the window over after one hour", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 500 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 + WINDOW_MS)).toEqual({ ok: true })
    expect(creationAllowed(board, T0 + WINDOW_MS, 60)).toEqual({ ok: true })
    expect(creationAllowed(board, T0 + WINDOW_MS + 1)).toEqual({ ok: true })
    expect(creationAllowed(board, T0 + WINDOW_MS + 1, 61)).toEqual({
      ok: false,
      reason: "rate_limit",
      remaining: 60,
      requested: 61,
      limit: 60,
    })
  })

  it("allows after a backwards clock jump instead of wedging the board", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 60 } }, { max_tasks_per_hour: 60 })
    expect(creationAllowed(board, T0 - 1)).toEqual({ ok: true })
    expect(creationAllowed(board, T0 - 1, 60)).toEqual({ ok: true })
  })

  it("does not mutate the board counters", () => {
    const board = makeBoard({ counters: { window_started_at: T0, window_tasks: 59 } }, { max_tasks_per_hour: 60 })
    const before = JSON.stringify(board)
    creationAllowed(board, T0 + 1, 2)
    expect(JSON.stringify(board)).toBe(before)
  })
})

describe("dispatchAllowed", () => {
  it("reserves the estimate against a positive token budget", () => {
    const task = makeTask()
    const denying = makeBoard({ budget: { tokens: 1000, cost_usd: 0, tasks: 1 } }, { budget_tokens: 2000 })
    expect(dispatchAllowed(denying, task)).toEqual({ ok: false, reason: "session_budget" })

    const exact = makeBoard({ budget: { tokens: 800, cost_usd: 0, tasks: 1 } }, { budget_tokens: 2000 })
    expect(dispatchAllowed(exact, task)).toEqual({ ok: true })

    const plenty = makeBoard({}, { budget_tokens: 10_000 })
    expect(dispatchAllowed(plenty, task)).toEqual({ ok: true })
  })

  it("denies with session_budget_usd when the estimated cost exceeds the usd budget", () => {
    const task = makeTask()
    const board = makeBoard({}, { budget_tokens: 0, budget_usd: 0.01 })
    expect(dispatchAllowed(board, task)).toEqual({ ok: false, reason: "session_budget_usd" })
  })

  it("allows usd dispatch when the reservation fits", () => {
    const board = makeBoard({ budget: { tokens: 0, cost_usd: 0.05, tasks: 1 } }, { budget_usd: 1 })
    expect(dispatchAllowed(board, makeTask())).toEqual({ ok: true })
  })

  it("checks the token budget before the usd budget", () => {
    const board = makeBoard({ budget: { tokens: 5000, cost_usd: 5, tasks: 3 } }, {
      budget_tokens: 1000,
      budget_usd: 0.01,
    })
    expect(dispatchAllowed(board, makeTask())).toEqual({ ok: false, reason: "session_budget" })
  })

  it("treats zero budgets as unlimited", () => {
    const board = makeBoard(
      { budget: { tokens: 10_000_000, cost_usd: 5000, tasks: 999 } },
      { budget_tokens: 0, budget_usd: 0 },
    )
    expect(dispatchAllowed(board, makeTask())).toEqual({ ok: true })
    expect(boardBudgetRemaining(board)).toEqual({ tokens: Infinity, cost_usd: Infinity })
  })
})

describe("boardBudgetRemaining", () => {
  it("reports what is left and clamps at zero", () => {
    const board = makeBoard(
      { budget: { tokens: 1200, cost_usd: 0.25, tasks: 2 } },
      { budget_tokens: 5000, budget_usd: 1 },
    )
    expect(boardBudgetRemaining(board)).toEqual({ tokens: 3800, cost_usd: 0.75 })

    const overspent = makeBoard(
      { budget: { tokens: 9000, cost_usd: 2, tasks: 2 } },
      { budget_tokens: 5000, budget_usd: 1 },
    )
    expect(boardBudgetRemaining(overspent)).toEqual({ tokens: 0, cost_usd: 0 })
  })
})

describe("purity", () => {
  it("never mutates the board or task", () => {
    const task = makeTask({ context_refs: ["src/a.ts"], accept: [{ kind: "command", spec: "npm test" }] })
    const board = makeBoard(
      {
        tasks: { [task.id]: task },
        budget: { tokens: 10, cost_usd: 0.1, tasks: 1 },
        counters: { window_started_at: T0, window_tasks: 3 },
      },
      { budget_tokens: 100_000, budget_usd: 5, max_tasks_per_hour: 60 },
    )
    const before = JSON.stringify({ board, task })
    creationAllowed(board, T0 + 1)
    dispatchAllowed(board, task)
    estimateTaskTokens(task)
    boardBudgetRemaining(board)
    expect(JSON.stringify({ board, task })).toBe(before)
  })
})
