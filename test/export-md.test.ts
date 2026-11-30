import { describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import type { KabanEvent } from "../src/core/events"
import type { Board, Task } from "../src/core/types"
import { renderBoardMarkdown } from "../src/store/export-md"

const BASE = Date.parse("2026-01-01T00:00:00.000Z")

function makeTask(id: string, title: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title,
    goal: "goal",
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
    status: "pending",
    attempt: 0,
    created_at: BASE,
    updated_at: BASE,
    version: 1,
    ...overrides,
  }
}

function makeBoard(tasks: Task[], overrides: Partial<Board> = {}): Board {
  const taskMap: Record<string, Task> = {}
  for (const task of tasks) taskMap[task.id] = task
  return {
    id: "ses_board",
    directory: "C:\\work\\project",
    status: "active",
    preset: "balanced",
    config: presetConfig("balanced"),
    tasks: taskMap,
    next_task: tasks.length + 1,
    last_seq: 25,
    budget: { tokens: 1234, cost_usd: 0.5, tasks: tasks.length },
    counters: { window_started_at: BASE, window_tasks: tasks.length },
    created_at: BASE,
    updated_at: BASE + 60_000,
    ...overrides,
  }
}

function markdownLines(md: string): string[] {
  return md.split("\n")
}

describe("renderBoardMarkdown", () => {
  it("renders an empty board with header, counts and a clean ending", () => {
    const md = renderBoardMarkdown(makeBoard([]))

    expect(md.startsWith("# AgentKaban board ses_board\n")).toBe(true)
    expect(md).toContain("- Directory: `C:\\work\\project`")
    expect(md).toContain("- Status: active")
    expect(md).toContain("- Preset: balanced")
    expect(md).toContain("- Created: 2026-01-01T00:00:00.000Z")
    expect(md).toContain("- Updated: 2026-01-01T00:01:00.000Z")
    expect(md).toContain("- Budget: 1234 tokens (no limit) · $0.50 (no limit) · 0 tasks")
    expect(md).toContain("| pending | 0 |")
    expect(md).toContain("| **Total** | 0 |")
    expect(md).toContain("_No tasks._")
    expect(md).toContain("## Dependencies")
    expect(md).toContain("No dependencies.")
    expect(md).not.toContain("undefined")
    expect(md).not.toContain("null")
    expect(md).not.toContain("```mermaid")
    expect(md).not.toContain("## Recent events")
    expect(md.endsWith("\n")).toBe(true)
    expect(md.endsWith("\n\n")).toBe(false)
  })

  it("orders statuses canonically and task ids numerically", () => {
    const doneResult: NonNullable<Task["result"]> = {
      digest: "Did the thing",
      summary: "A longer summary",
      changes: [
        { path: "src/a.ts", op: "mod" },
        { path: "test/a.test.ts", op: "add" },
      ],
      artifacts: ["artifacts/T-6/report.md"],
      verification: [
        { check: "npm test", ok: true },
        { check: "file exists src/a.ts", ok: false },
      ],
      assumptions: ["Node 22", "no network"],
      followups: [],
    }
    const md = renderBoardMarkdown(
      makeBoard([
        makeTask("T-10", "Ten", { status: "pending", priority: 1 }),
        makeTask("T-2", "Two", { status: "pending", priority: 0 }),
        makeTask("T-3", "Three", { status: "ready" }),
        makeTask("T-4", "Four", {
          status: "running",
          agent: "explore",
          attempt: 2,
          lease: { session: "ses_worker", expires_at: BASE + 600_000, renewed_at: BASE, nudges: 0 },
        }),
        makeTask("T-5", "Five", { status: "waiting_lead", waiting_reason: "blocked" }),
        makeTask("T-6", "Six", { status: "done", result: doneResult }),
        makeTask("T-7", "Seven", { status: "failed" }),
        makeTask("T-8", "Eight", { status: "cancelled" }),
      ]),
    )

    const headings = [
      "## Pending",
      "## Ready",
      "## Running",
      "## Waiting lead",
      "## Done",
      "## Failed",
      "## Cancelled",
    ].map((heading) => md.indexOf(heading))
    for (let index = 1; index < headings.length; index += 1) {
      expect(headings[index]).toBeGreaterThan(headings[index - 1])
    }
    expect(headings.every((index) => index >= 0)).toBe(true)
    expect(md.indexOf("| T-2 |")).toBeLessThan(md.indexOf("| T-10 |"))
    expect(md).toContain("| T-4 | Four | - | P2 | explore | 2 | lease until 2026-01-01T00:10:00.000Z |")
    expect(md).toContain("| T-5 | Five | - | P2 | build | 0 | blocked |")
    expect(md).toContain("| pending | 2 |")
    expect(md).toContain("| **Total** | 8 |")

    expect(md).toContain("## Results")
    expect(md).toContain("- Digest: Did the thing")
    expect(md).toContain("- Summary: A longer summary")
    expect(md).toContain("- Changes: 2 (mod src/a.ts, add test/a.test.ts)")
    expect(md).toContain("- Verification: 1/2 passed; failed: file exists src/a.ts")
    expect(md).toContain("- Assumptions: Node 22; no network")
  })

  it("falls back to none for missing done-task details", () => {
    const md = renderBoardMarkdown(makeBoard([makeTask("T-1", "Finished", { status: "done" })]))

    expect(md).toContain("- Digest: none")
    expect(md).toContain("- Changes: 0")
    expect(md).toContain("- Verification: none")
    expect(md).toContain("- Assumptions: none")
    expect(md).not.toContain("undefined")
    expect(md).not.toContain("null")
  })

  it("escapes table cells and collapses multi-line text", () => {
    const md = renderBoardMarkdown(
      makeBoard([
        makeTask("T-1", "Fix a | b \\ c\nnext", {
          status: "pending",
          priority: 0,
          question: { text: "Which | one?\nNow" },
        }),
      ]),
    )

    const row = markdownLines(md).find((line) => line.startsWith("| T-1 |"))
    expect(row).toBe("| T-1 | Fix a \\| b \\\\ c next | - | P0 | build | 0 | - |")
    expect(markdownLines(md).filter((line) => line.startsWith("| T-1 |"))).toHaveLength(1)
    expect(row).not.toContain("\n")
    expect(md).not.toContain("Fix a | b")
  })

  it("renders task descriptions and live progress in the table and detail sections", () => {
    const md = renderBoardMarkdown(
      makeBoard([
        makeTask("T-1", "Build the thing", {
          status: "running",
          description: "Implement the parser slice.",
          progress: { summary: "Writing the parser", step: "running tests", percent: 45, updated_at: BASE },
          lease: { session: "ses_worker", expires_at: BASE + 600_000, renewed_at: BASE, nudges: 0 },
        }),
        makeTask("T-2", "Waiting for review", {
          status: "waiting_lead",
          waiting_reason: "blocked",
          description: "Review the schema change.",
          progress: { summary: "Schema drafted", percent: 80, updated_at: BASE },
        }),
      ]),
    )

    expect(md).toContain(
      "| T-1 | Build the thing | Implement the parser slice. | P2 | build | 0 | now: Writing the parser · running tests (45%); lease until 2026-01-01T00:10:00.000Z |",
    )
    expect(md).toContain(
      "| T-2 | Waiting for review | Review the schema change. | P2 | build | 0 | blocked |",
    )
    expect(md).toContain("- Description: Review the schema change.")
    expect(md).toContain("- Progress: now: Schema drafted (80%)")
  })

  it("is byte-identical across repeats and task insertion orders", () => {
    const tasks = [
      makeTask("T-3", "Three", { status: "running", depends_on: ["T-1"], attempt: 1 }),
      makeTask("T-1", 'One "quoted" | thing', { status: "done", priority: 0 }),
      makeTask("T-2", "Two & more", { status: "pending", depends_on: ["T-1"] }),
      makeTask("T-4", "Four", { status: "waiting_lead", waiting_reason: "asked", question: { text: "Go?" } }),
    ]
    const forward = renderBoardMarkdown(makeBoard(tasks))
    const reverse = renderBoardMarkdown(makeBoard([...tasks].reverse()))

    expect(renderBoardMarkdown(makeBoard(tasks))).toBe(forward)
    expect(reverse).toBe(forward)
  })

  it("renders waiting-on-lead questions, options and recommendations", () => {
    const md = renderBoardMarkdown(
      makeBoard([
        makeTask("T-3", "Choose database", {
          status: "waiting_lead",
          waiting_reason: "asked",
          question: {
            text: "Which database?",
            options: ["Postgres", "SQLite"],
            recommended: "Postgres",
          },
        }),
        makeTask("T-4", "Blocked thing", { status: "waiting_lead", waiting_reason: "blocked" }),
      ]),
    )

    expect(md).toContain("## Waiting on the lead")
    expect(md).toContain("### T-3 Choose database")
    expect(md).toContain("- Question: Which database?")
    expect(md).toContain("- Options: Postgres, SQLite")
    expect(md).toContain("- Recommended: Postgres")
    expect(md).toContain("- Reason: asked")
    expect(md).toContain("### T-4 Blocked thing")
    expect(md).toContain("- Reason: blocked")
    expect(md).toContain("| T-3 | Choose database | - | P2 | build | 0 | Which database? |")
    expect(md).not.toContain("Recommended: undefined")
  })

  it("renders dependencies as a valid mermaid graph plus a text list", () => {
    const md = renderBoardMarkdown(
      makeBoard([
        makeTask("T-1", 'Base "quoted" <core>', { status: "done" }),
        makeTask("T-2", "Add tests", { status: "ready", depends_on: ["T-1"] }),
        makeTask("T-3", "Docs", { status: "pending", depends_on: ["T-1", "T-2"] }),
      ]),
    )

    expect(md).toContain("## Dependencies")
    expect(md).toContain("```mermaid\nflowchart TD")
    expect(md).toContain('  T_1["T-1 Base #quot;quoted#quot; #lt;core#gt;"]')
    expect(md).toContain("  T_1 --> T_2")
    expect(md).toContain("  T_1 --> T_3")
    expect(md).toContain("  T_2 --> T_3")
    expect(md).toContain("- T-2 depends on T-1")
    expect(md).toContain("- T-3 depends on T-1, T-2")
    const mermaid = md.slice(md.indexOf("```mermaid"), md.indexOf("```", md.indexOf("```mermaid") + 3))
    expect(mermaid).not.toContain("undefined")
  })

  it("renders the last 20 events using describeEvent", () => {
    const events: KabanEvent[] = Array.from({ length: 25 }, (_, index): KabanEvent => ({
      seq: index + 1,
      at: BASE + index * 1000,
      actor: "engine",
      task: "T-1",
      type: "task.status",
      data: { from: "ready", to: "running" },
    }))
    const md = renderBoardMarkdown(makeBoard([makeTask("T-1", "One")]), events)

    expect(md).toContain("## Recent events")
    expect(md).toContain("- 2026-01-01T00:00:05.000Z · #6 · engine · T-1 · ready -> running")
    expect(md).toContain("· #25 ·")
    expect(md).not.toContain("· #5 ·")
    expect(markdownLines(md).filter((line) => line.endsWith("· ready -> running"))).toHaveLength(20)
  })

  it("describes each event kind and flattens note text", () => {
    const board = makeBoard([makeTask("T-1", "One")])
    const events: KabanEvent[] = [
      {
        seq: 1,
        at: BASE,
        actor: "system",
        type: "board.created",
        data: {
          id: board.id,
          directory: board.directory,
          preset: board.preset,
          config: board.config,
        },
      },
      {
        seq: 2,
        at: BASE + 1000,
        actor: "lead",
        task: "T-1",
        type: "task.created",
        data: { task: board.tasks["T-1"] },
      },
      {
        seq: 3,
        at: BASE + 2000,
        actor: "engine",
        task: "T-1",
        type: "task.status",
        data: { from: "pending", to: "ready" },
      },
      {
        seq: 4,
        at: BASE + 3000,
        actor: "worker",
        task: "T-1",
        type: "task.note",
        data: { text: "line one\nline two | pipe", kind: "note" },
      },
      {
        seq: 5,
        at: BASE + 4000,
        actor: "worker",
        task: "T-1",
        type: "task.patch",
        data: { patch: { progress: { summary: "Writing parser", percent: 45, updated_at: BASE } } },
      },
    ]
    const md = renderBoardMarkdown(board, events)

    expect(md).toContain("· #1 · system · board created for C:\\work\\project")
    expect(md).toContain("· #2 · lead · T-1 · created T-1 One")
    expect(md).toContain("· #3 · engine · T-1 · pending -> ready")
    expect(md).toContain("· #4 · worker · T-1 · note: line one line two | pipe")
    expect(md).toContain("· #5 · worker · T-1 · progress: Writing parser (45%)")
    expect(md).not.toContain("line one\nline two")
  })

  it("renders no events for an empty event list and honours paused state", () => {
    const board = makeBoard([], { status: "paused", paused_reason: "log corruption" })
    const md = renderBoardMarkdown(board, [])

    expect(md).toContain("- Status: paused (log corruption)")
    expect(md).toContain("## Recent events")
    expect(md).toContain("No events.")
  })
})
