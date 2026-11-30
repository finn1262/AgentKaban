import { describe, expect, it } from "vitest"
import { DEFAULT_CONFIG } from "../src/core/config"
import type { Board, Result, Task } from "../src/core/types"
import { BRIEF_PREFIX, compileBrief, renderDependency } from "../src/engine/brief"

function makeBoard(overrides: Partial<Board> = {}): Board {
  return {
    id: "ses_lead_123",
    directory: "C:/work/project",
    status: "active",
    preset: "balanced",
    config: { ...DEFAULT_CONFIG },
    tasks: {},
    next_task: 1,
    last_seq: 1,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: 1, window_tasks: 0 },
    created_at: 1,
    updated_at: 1,
    ...overrides,
  }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Compile the brief",
    goal: "Build a compact worker brief from board state.",
    context_refs: ["src/engine/brief.ts", "docs/agentkaban/CONTRACTS.md"],
    accept: [{ kind: "command", spec: "npm test" }],
    depends_on: [],
    touches: { read: ["src/engine/brief.ts"], write: ["src/engine/brief.ts"] },
    agent: "build",
    model_tier: "standard",
    isolation: "shared",
    autonomy: "assume",
    assume_policy: "Follow existing helpers.",
    priority: 1,
    budget: { max_turns: 8, max_tokens: 40_000, max_minutes: 15 },
    review: "verify",
    risk: "normal",
    status: "pending",
    attempt: 0,
    created_at: 1,
    updated_at: 1,
    version: 1,
    ...overrides,
  }
}

function makeResult(overrides: Partial<Result> = {}): Result {
  return {
    digest: "Parser updated and covered by tests.",
    summary: "SECRET SUMMARY TEXT that must never be inlined in a brief.",
    changes: [{ path: "src/parser.ts", op: "mod" }],
    artifacts: ["artifacts/T-2/report.md"],
    verification: [{ check: "npm test", ok: true }],
    assumptions: ["Kept the existing API."],
    followups: [{ title: "Add fuzzing", why: "Edge cases remain." }],
    ...overrides,
  }
}

describe("BRIEF_PREFIX", () => {
  it("is stable and carries the worker contract", () => {
    expect(BRIEF_PREFIX).toContain("exactly one")
    expect(BRIEF_PREFIX).toContain("kaban_note")
    expect(BRIEF_PREFIX).toContain("kaban_done")
    expect(BRIEF_PREFIX).toContain("kaban_ask")
    expect(BRIEF_PREFIX).toContain("kaban_block")
    expect(BRIEF_PREFIX).toContain("exactly one terminal call")
    expect(BRIEF_PREFIX).toContain("Path confinement")
    expect(BRIEF_PREFIX).toContain("touches")
    expect(BRIEF_PREFIX).toContain("digest")
    expect(BRIEF_PREFIX).toContain("60")
    expect(BRIEF_PREFIX).toContain("summary")
    expect(BRIEF_PREFIX).toContain("300")
    expect(BRIEF_PREFIX).toContain("assumptions")
    expect(BRIEF_PREFIX).toContain("mandatory")
    expect(BRIEF_PREFIX).toContain("proposals")
    expect(BRIEF_PREFIX).not.toContain("Compile the brief")
    expect(BRIEF_PREFIX).not.toContain("T-1")
  })

  it("is the exact start of every compiled brief", () => {
    const first = compileBrief({ board: makeBoard(), task: makeTask(), deps: [] })
    const second = compileBrief({
      board: makeBoard({ id: "ses_other" }),
      task: makeTask({ id: "T-77", title: "Another task" }),
      deps: [],
    })
    expect(first.startsWith(BRIEF_PREFIX)).toBe(true)
    expect(second.startsWith(BRIEF_PREFIX)).toBe(true)
    expect(first.slice(0, BRIEF_PREFIX.length)).toBe(BRIEF_PREFIX)
    expect(second.slice(0, BRIEF_PREFIX.length)).toBe(BRIEF_PREFIX)
  })
})

describe("compileBrief", () => {
  it("emits sections in contract order", () => {
    const board = makeBoard()
    const task = makeTask()
    const brief = compileBrief({ board, task, deps: [] })
    const positions = [
      brief.indexOf(BRIEF_PREFIX),
      brief.indexOf(board.id),
      brief.indexOf(task.id),
      brief.indexOf(task.title),
      brief.indexOf("autonomy: assume"),
      brief.indexOf("goal:"),
      brief.indexOf("context_refs:"),
      brief.indexOf("accept:"),
      brief.indexOf("touches:"),
      brief.indexOf("budget:"),
      brief.indexOf("risk:"),
      brief.indexOf("## Dependencies"),
    ]
    expect(positions[0]).toBe(0)
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
  })

  it("renders the assigned agent and an optional task description", () => {
    const brief = compileBrief({
      board: makeBoard(),
      task: makeTask({
        agent: "general",
        description: "  Implement the parser slice.  ",
      }),
      deps: [],
    })

    expect(brief).toContain("agent: general")
    expect(brief).toContain("description: Implement the parser slice.")
    expect(brief.indexOf("agent: general")).toBeLessThan(brief.indexOf("autonomy: assume"))
    expect(brief.indexOf("description:")).toBeLessThan(brief.indexOf("goal:"))

    const plain = compileBrief({ board: makeBoard(), task: makeTask({ description: undefined }), deps: [] })
    expect(plain).not.toContain("description:")
  })

  it("renders dependency digests and paths but never summaries", () => {
    const dep = makeTask({
      id: "T-2",
      title: "Parser",
      status: "done",
      result: makeResult(),
    })
    const brief = compileBrief({ board: makeBoard(), task: makeTask({ depends_on: ["T-2"] }), deps: [dep] })
    expect(brief).toContain("T-2 Parser — digest: Parser updated and covered by tests.")
    expect(brief).toContain("artifacts/T-2/report.md")
    expect(brief).toContain("src/parser.ts")
    expect(brief).not.toContain("SECRET SUMMARY TEXT")
    expect(renderDependency(dep)).toBe(
      "T-2 Parser — digest: Parser updated and covered by tests. | artifacts: artifacts/T-2/report.md | changes: mod src/parser.ts",
    )
  })

  it("uses assume_policy and forbids preference questions under assume", () => {
    const brief = compileBrief({
      board: makeBoard(),
      task: makeTask({ autonomy: "assume", risk: "normal", assume_policy: "Prefer existing helpers." }),
      deps: [],
    })
    expect(brief).toContain("Autonomy: assume")
    expect(brief).toContain("assume_policy: Prefer existing helpers.")
    expect(brief).toContain("Never ask the lead for preferences")
    const policy = brief.slice(brief.indexOf("## Autonomy"))
    expect(policy).not.toContain("call kaban_ask")
  })

  it("requires kaban_ask with options and a recommendation under ask", () => {
    const brief = compileBrief({
      board: makeBoard(),
      task: makeTask({ autonomy: "ask", risk: "normal" }),
      deps: [],
    })
    expect(brief).toContain("autonomy: ask")
    expect(brief).toContain("Autonomy: ask")
    expect(brief).toContain("call kaban_ask")
    expect(brief).toContain("options")
    expect(brief).toContain("recommended")
    const policy = brief.slice(brief.indexOf("## Autonomy"))
    expect(policy).not.toContain("Never ask the lead for preferences")
  })

  it("forces ask for high risk even when the task says assume", () => {
    const brief = compileBrief({
      board: makeBoard(),
      task: makeTask({ autonomy: "assume", assume_policy: "Pick anything.", risk: "high" }),
      deps: [],
    })
    expect(brief).toContain("autonomy: ask")
    expect(brief).toContain("Autonomy: ask")
    expect(brief).toContain("risk: high")
    expect(brief).toContain("high risk")
    expect(brief).toContain("verification is required")
    expect(brief).toContain("kaban_ask")
    expect(brief).not.toContain("Autonomy: assume")
  })

  it("limits dependencies to 8 by default and counts the omitted ones", () => {
    const deps = Array.from({ length: 10 }, (_, index) => {
      const id = "T-" + (index + 2)
      return makeTask({ id, title: "Dependency " + (index + 1), status: "done", result: makeResult({ digest: "Dep " + (index + 1) + " done." }) })
    })
    const defaultBrief = compileBrief({ board: makeBoard(), task: makeTask(), deps })
    const defaultLines = defaultBrief.split("\n").filter((line) => /^T-\d+ .+ — digest:/.test(line))
    expect(defaultLines).toHaveLength(8)
    expect(defaultBrief).toContain("[truncated: 2 more dependencies omitted]")
    expect(defaultBrief).not.toContain("T-10")

    const limited = compileBrief({ board: makeBoard(), task: makeTask(), deps, dependencyLimit: 2 })
    const limitedLines = limited.split("\n").filter((line) => /^T-\d+ .+ — digest:/.test(line))
    expect(limitedLines).toHaveLength(2)
    expect(limited).toContain("[truncated: 8 more dependencies omitted]")

    const none = compileBrief({ board: makeBoard(), task: makeTask(), deps, dependencyLimit: 0 })
    expect(none.split("\n").filter((line) => /^T-\d+ .+ — digest:/.test(line))).toHaveLength(0)
    expect(none).toContain("[truncated: 10 more dependencies omitted]")
  })

  it("truncates long ref lists clearly and never the prefix", () => {
    const refs = Array.from({ length: 150 }, (_, index) => "src/very/long/path/segment/number-" + index + "/file-with-a-long-name.ts")
    const brief = compileBrief({
      board: makeBoard(),
      task: makeTask({ goal: "Inspect a very large reference set.", context_refs: refs, accept: [], touches: { read: refs, write: [] } }),
      deps: [],
    })
    expect(brief.length).toBeLessThanOrEqual(4000)
    expect(brief.slice(0, BRIEF_PREFIX.length)).toBe(BRIEF_PREFIX)
    expect(brief).toContain("src/very/long/path/segment/number-0/file-with-a-long-name.ts")
    expect(brief).toContain("[truncated:")
    expect(brief).toContain("more context refs omitted")
  })

  it("truncates an oversized goal without touching the prefix", () => {
    const goal = "Investigate this. ".repeat(1000)
    const brief = compileBrief({ board: makeBoard(), task: makeTask({ goal }), deps: [] })
    expect(brief.length).toBeLessThanOrEqual(4000)
    expect(brief.slice(0, BRIEF_PREFIX.length)).toBe(BRIEF_PREFIX)
    expect(brief).toContain("[truncated]")
  })

  it("never prints undefined for missing optional fields", () => {
    const task = makeTask({
      goal: "",
      context_refs: [],
      accept: [],
      touches: { read: [], write: [] },
      budget: {},
      autonomy: "assume",
      assume_policy: undefined,
      title: "",
    })
    const dep = makeTask({ id: "T-2", title: "No result yet", result: undefined })
    const brief = compileBrief({ board: makeBoard(), task, deps: [dep] })
    expect(brief).not.toContain("undefined")
    expect(brief).toContain("(none)")
    expect(brief).toContain("board defaults")
    expect(renderDependency(dep)).not.toContain("undefined")
    expect(renderDependency(dep)).toContain("(no digest)")
    expect(renderDependency(dep)).toContain("(none)")
  })

  it("stays close to 4 KB for a typical task with dependencies", () => {
    const deps = Array.from({ length: 8 }, (_, index) => {
      const id = "T-" + (index + 2)
      return makeTask({
        id,
        title: "Dependency " + (index + 1),
        status: "done",
        result: makeResult({ digest: "Completed dependency " + (index + 1) + " with a short digest." }),
      })
    })
    const brief = compileBrief({ board: makeBoard(), task: makeTask(), deps })
    expect(brief.length).toBeLessThanOrEqual(4000)
    expect(brief.length).toBeGreaterThan(1500)
    expect(brief.split("\n").filter((line) => /^T-\d+ .+ — digest:/.test(line))).toHaveLength(8)
  })
})
