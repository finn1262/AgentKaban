import { describe, expect, it } from "vitest"
import { normalizeConfig, presetConfig } from "../src/core/config"
import type { Board, BoardConfig, Result, Task } from "../src/core/types"
import {
  buildTask,
  validateAmend,
  validateAnswer,
  validateBlock,
  validateDrafts,
  validateNote,
  validateProgress,
  validateResult,
  validateRetryNote,
  type DraftTask,
} from "../src/engine/policy"

const ROOT = process.cwd()

function makeBoard(patch: Partial<BoardConfig> = {}): Board {
  const config = normalizeConfig({ ...presetConfig("balanced"), ...patch })
  return {
    id: "ses_test",
    directory: ROOT,
    status: "active",
    preset: config.preset,
    config,
    tasks: {},
    next_task: 1,
    last_seq: 0,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: 0, window_tasks: 0 },
    created_at: 0,
    updated_at: 0,
  }
}

function addTask(board: Board, draft: DraftTask, status: Task["status"] = "pending"): Task {
  const task = buildTask(board, draft, 500)
  task.status = status
  board.tasks[task.id] = task
  board.next_task += 1
  return task
}

function draft(title: string, goal = "do the work"): DraftTask {
  return { title, goal }
}

function taskWithTouches(touches: { read?: string[]; write?: string[] }): Task {
  return buildTask(makeBoard(), { ...draft("Task"), touches }, 1)
}

function validResult(): Result {
  return {
    digest: "Implemented the change and the checks pass.",
    summary: "Implemented the change in src/a.ts. Added a focused test and all checks pass.",
    changes: [{ path: "src/a.ts", op: "mod" }],
    artifacts: ["artifacts/report.md"],
    verification: [{ check: "npm test", ok: true }],
    assumptions: [],
    followups: [],
  }
}

const words = (count: number): string => Array.from({ length: count }, (_, index) => "w" + (index + 1)).join(" ")

describe("policy drafts", () => {
  it("creates tasks in input order and resolves later batch aliases", () => {
    const board = makeBoard()
    const result = validateDrafts(
      board,
      [
        {
          title: "  Implement the thing  ",
          goal: "  Build it  ",
          alias: "impl",
          depends_on: ["base"],
          context_refs: ["src/a.ts", "https://example.com/spec"],
          touches: { read: ["src/**"], write: ["src/a.ts"] },
        },
        { title: "Base layer", goal: "Lay the base", alias: "base", priority: 0 },
      ],
      1000,
    )

    expect(result.errors).toEqual([])
    expect(result.ok).toBe(true)
    expect(result.tasks).toHaveLength(2)

    const [implement, base] = result.tasks!
    expect(implement.id).toBe("T-1")
    expect(base.id).toBe("T-2")
    expect(implement.depends_on).toEqual(["T-2"])
    expect(base.depends_on).toEqual([])
    expect(implement.title).toBe("Implement the thing")
    expect(implement.goal).toBe("Build it")
    expect(implement.alias).toBe("impl")
    expect(implement.context_refs).toEqual(["src/a.ts", "https://example.com/spec"])
    expect(implement.touches).toEqual({ read: ["src/**"], write: ["src/a.ts"] })
    expect(implement.agent).toBe("build")
    expect(implement.autonomy).toBe("assume")
    expect(implement.review).toBe("verify")
    expect(implement.isolation).toBe("shared")
    expect(implement.priority).toBe(2)
    expect(implement.budget).toEqual({})
    expect(implement.risk).toBe("normal")
    expect(implement.status).toBe("pending")
    expect(implement.attempt).toBe(0)
    expect(implement.version).toBe(0)
    expect(implement.created_at).toBe(1000)
    expect(implement.updated_at).toBe(1000)
    expect(base.priority).toBe(0)
  })

  it("resolves dependencies by assigned batch ids as well as aliases", () => {
    const result = validateDrafts(
      makeBoard(),
      [
        { ...draft("First"), alias: "first", depends_on: ["T-2"] },
        { ...draft("Second"), alias: "second" },
      ],
      1,
    )
    expect(result.ok).toBe(true)
    expect(result.tasks![0].depends_on).toEqual(["T-2"])
  })

  it("reports unknown dependencies against the batch", () => {
    const result = validateDrafts(makeBoard(), [draft("One", "goal")], 1)
    expect(result.ok).toBe(true)

    const missing = validateDrafts(
      makeBoard(),
      [{ ...draft("One"), depends_on: ["nope"] }],
      1,
    )
    expect(missing.ok).toBe(false)
    expect(missing.tasks).toBeUndefined()
    expect(missing.errors.some((error) => error.field === "depends_on[0]" && /unknown dependency/.test(error.message))).toBe(true)
  })

  it("rejects dependency cycles across aliases", () => {
    const result = validateDrafts(
      makeBoard(),
      [
        { ...draft("A"), alias: "a", depends_on: ["b"] },
        { ...draft("B"), alias: "b", depends_on: ["a"] },
      ],
      1,
    )
    expect(result.ok).toBe(false)
    expect(result.errors.some((error) => /dependency cycle/.test(error.message))).toBe(true)
  })

  it("rejects alias collisions inside the batch and with existing tasks", () => {
    const board = makeBoard()
    addTask(board, { ...draft("Existing"), alias: "base" })
    const existingCollision = validateDrafts(
      board,
      [{ ...draft("New"), alias: "base" }],
      1,
    )
    expect(existingCollision.ok).toBe(false)
    expect(existingCollision.errors.some((error) => /already used by T-1/.test(error.message))).toBe(true)

    const duplicate = validateDrafts(
      makeBoard(),
      [
        { ...draft("One"), alias: "dup" },
        { ...draft("Two"), alias: "dup" },
      ],
      1,
    )
    expect(duplicate.ok).toBe(false)
    expect(duplicate.errors.some((error) => error.index === 1 && /already used by draft 0/.test(error.message))).toBe(true)

    const bad = validateDrafts(makeBoard(), [{ ...draft("Bad"), alias: "not allowed!" }], 1)
    expect(bad.ok).toBe(false)
    expect(bad.errors.some((error) => error.field === "alias")).toBe(true)
  })

  it("confines context_refs and touches while allowing URLs and symbols", () => {
    const board = makeBoard()
    const badRefs = validateDrafts(
      board,
      [{ ...draft("Escape"), context_refs: ["../secret.txt"] }],
      1,
    )
    expect(badRefs.ok).toBe(false)
    expect(badRefs.errors.some((error) => error.field === "context_refs[0]" && /escapes/.test(error.message))).toBe(true)

    const badTouches = validateDrafts(
      board,
      [{ ...draft("Escape"), touches: { write: ["../out/**"] } }],
      1,
    )
    expect(badTouches.ok).toBe(false)
    expect(badTouches.errors.some((error) => error.field === "touches.write[0]")).toBe(true)

    const allowed = validateDrafts(
      board,
      [
        {
          ...draft("Refs"),
          context_refs: ["https://example.com/x", "src/a.ts#L4", "ClassName.method"],
        },
      ],
      1,
    )
    expect(allowed.ok).toBe(true)
  })

  it("forces ask and verify for high risk tasks", () => {
    const result = validateDrafts(
      makeBoard(),
      [
        {
          ...draft("Risky"),
          risk: "high",
          autonomy: "assume",
          review: "none",
        },
      ],
      1,
    )
    expect(result.ok).toBe(true)
    expect(result.tasks![0].autonomy).toBe("ask")
    expect(result.tasks![0].review).toBe("verify")

    const normal = validateDrafts(
      makeBoard(),
      [{ ...draft("Calm"), autonomy: "ask", review: "none" }],
      1,
    )
    expect(normal.ok).toBe(true)
    expect(normal.tasks![0].autonomy).toBe("ask")
    expect(normal.tasks![0].review).toBe("none")
  })

  it("rejects invalid enums, priorities, and negative budgets", () => {
    const result = validateDrafts(
      makeBoard(),
      [
        {
          ...draft("Bad"),
          model_tier: "smart",
          isolation: "vm",
          autonomy: "yolo",
          priority: 4,
          budget: { max_tokens: -1 },
          review: "maybe",
          risk: "extreme",
        } as unknown as DraftTask,
      ],
      1,
    )
    expect(result.ok).toBe(false)
    const fields = result.errors.map((error) => error.field)
    expect(fields).toEqual(
      expect.arrayContaining([
        "model_tier",
        "isolation",
        "autonomy",
        "priority",
        "budget.max_tokens",
        "review",
        "risk",
      ]),
    )
  })

  it("carries a short description and caps it at 500 characters", () => {
    const board = makeBoard()
    const ok = validateDrafts(
      board,
      [{ ...draft("Described"), description: "  Implement the parser slice.  " }],
      1,
    )
    expect(ok.ok).toBe(true)
    expect(ok.tasks?.[0].description).toBe("Implement the parser slice.")

    const tooLong = validateDrafts(
      makeBoard(),
      [{ ...draft("Described"), description: "x".repeat(501) }],
      1,
    )
    expect(tooLong.ok).toBe(false)
    expect(tooLong.errors.some((error) => error.field === "description")).toBe(true)

    const blank = validateDrafts(makeBoard(), [{ ...draft("Described"), description: "  " }], 1)
    expect(blank.ok).toBe(false)
  })

  it("caps titles at 80 characters", () => {
    const tooLong = validateDrafts(makeBoard(), [draft("x".repeat(81))], 1)
    expect(tooLong.ok).toBe(false)
    expect(tooLong.errors.some((error) => error.field === "title" && /cap is 80/.test(error.message))).toBe(true)

    const exact = validateDrafts(makeBoard(), [draft("x".repeat(80))], 1)
    expect(exact.ok).toBe(true)
  })

  it("caps goals at 20000 characters", () => {
    const tooLong = validateDrafts(makeBoard(), [draft("Goal", "x".repeat(20_001))], 1)
    expect(tooLong.ok).toBe(false)
    expect(tooLong.errors.some((error) => error.field === "goal" && /cap is 20000/.test(error.message))).toBe(true)

    const exact = validateDrafts(makeBoard(), [draft("Goal", "x".repeat(20_000))], 1)
    expect(exact.ok).toBe(true)
  })

  it("requires continue_in to reference an existing terminal task", () => {
    const board = makeBoard()
    addTask(board, draft("Finished"), "done")
    addTask(board, draft("Running"), "running")

    const done = validateDrafts(
      board,
      [{ ...draft("Follow up"), continue_in: "T-1" }],
      1,
    )
    expect(done.ok).toBe(true)
    expect(done.tasks![0].continue_in).toBe("T-1")

    const running = validateDrafts(
      board,
      [{ ...draft("Follow up"), continue_in: "T-2" }],
      1,
    )
    expect(running.ok).toBe(false)
    expect(running.errors.some((error) => /terminal task/.test(error.message))).toBe(true)

    const unknown = validateDrafts(
      board,
      [{ ...draft("Follow up"), continue_in: "T-99" }],
      1,
    )
    expect(unknown.ok).toBe(false)
    expect(unknown.errors.some((error) => /does not match an existing task/.test(error.message))).toBe(true)
  })

  it("enforces max_depth through parent_task chains", () => {
    const ok = validateDrafts(
      makeBoard({ max_depth: 1 }),
      [
        { ...draft("Root"), alias: "root" },
        { ...draft("Child"), alias: "child", parent_task: "root" },
      ],
      1,
    )
    expect(ok.ok).toBe(true)
    expect(ok.tasks![1].parent_task).toBe(ok.tasks![0].id)

    const tooDeep = validateDrafts(
      makeBoard({ max_depth: 1 }),
      [
        { ...draft("Root"), alias: "root" },
        { ...draft("Child"), alias: "child", parent_task: "root" },
        { ...draft("Grandchild"), alias: "grand", parent_task: "child" },
      ],
      1,
    )
    expect(tooDeep.ok).toBe(false)
    expect(
      tooDeep.errors.some((error) => error.field === "parent_task" && /max_depth 1/.test(error.message)),
    ).toBe(true)

    const zero = validateDrafts(
      makeBoard({ max_depth: 0 }),
      [{ ...draft("Child"), parent_task: "T-9" }],
      1,
    )
    expect(zero.ok).toBe(false)
    expect(zero.errors.some((error) => /unknown parent_task/.test(error.message))).toBe(true)

    const parentCycle = validateDrafts(
      makeBoard({ max_depth: 1 }),
      [
        { ...draft("A"), alias: "a", parent_task: "b" },
        { ...draft("B"), alias: "b", parent_task: "a" },
      ],
      1,
    )
    expect(parentCycle.ok).toBe(false)
    expect(parentCycle.errors.some((error) => /parent_task cycle/.test(error.message))).toBe(true)
  })
})

describe("policy progress", () => {
  it("accepts a short summary with an optional step and percent", () => {
    expect(
      validateProgress({ summary: "Writing the parser", step: "running tests", percent: 45 }),
    ).toEqual({ ok: true, errors: [] })
  })

  it("rejects long summaries, long steps and out-of-range percentages", () => {
    const long = validateProgress({ summary: words(81) })
    expect(long.ok).toBe(false)
    expect(long.errors.some((error) => /summary/.test(error))).toBe(true)

    const step = validateProgress({ summary: "Working", step: "x".repeat(121) })
    expect(step.ok).toBe(false)
    expect(step.errors.some((error) => /step/.test(error))).toBe(true)

    for (const percent of [-1, 101, 4.5]) {
      const result = validateProgress({ summary: "Working", percent })
      expect(result.ok, String(percent)).toBe(false)
    }
  })

  it("requires a non-empty summary", () => {
    expect(validateProgress({}).ok).toBe(false)
    expect(validateProgress({ summary: "  " }).ok).toBe(false)
  })
})

describe("policy results", () => {
  it("accepts a valid result at the caps", () => {
    const task = taskWithTouches({ write: ["src/**"] })
    expect(validateResult(task, validResult())).toEqual({ ok: true, errors: [] })

    const boundary: Result = { ...validResult(), digest: words(60), summary: words(300) }
    expect(validateResult(task, boundary).ok).toBe(true)
  })

  it("rejects digest and summary over their caps", () => {
    const task = taskWithTouches({ write: ["src/**"] })
    const digest = validateResult(task, { ...validResult(), digest: words(61) })
    expect(digest.ok).toBe(false)
    expect(digest.errors.some((error) => /digest: is 61 words; cap is 60/.test(error))).toBe(true)

    const summary = validateResult(task, { ...validResult(), summary: words(301) })
    expect(summary.ok).toBe(false)
    expect(summary.errors.some((error) => /summary: is 301 words; cap is 300/.test(error))).toBe(true)
  })

  it("caps result arrays, paths and per-item strings", () => {
    const task = buildTask(makeBoard(), draft("Task"), 1)
    const many = (count: number, make: (index: number) => unknown): unknown[] =>
      Array.from({ length: count }, (_, index) => make(index))

    const changes = validateResult(task, {
      ...validResult(),
      changes: many(501, (index) => ({ path: "src/f" + index + ".ts", op: "mod" })) as Result["changes"],
    })
    expect(changes.ok).toBe(false)
    expect(changes.errors.some((error) => /changes: has 501 items; cap is 500/.test(error))).toBe(true)

    const artifacts = validateResult(task, {
      ...validResult(),
      artifacts: many(501, (index) => "artifacts/" + index + ".md") as string[],
    })
    expect(artifacts.errors.some((error) => /artifacts: has 501 items; cap is 500/.test(error))).toBe(true)

    const verification = validateResult(task, {
      ...validResult(),
      verification: many(101, () => ({ check: "test", ok: true })) as Result["verification"],
    })
    expect(verification.errors.some((error) => /verification: has 101 items; cap is 100/.test(error))).toBe(true)

    const assumptions = validateResult(task, { ...validResult(), assumptions: many(51, () => "assumed") as string[] })
    expect(assumptions.errors.some((error) => /assumptions: has 51 items; cap is 50/.test(error))).toBe(true)

    const followups = validateResult(task, {
      ...validResult(),
      followups: many(51, () => ({ title: "T", why: "W" })) as Result["followups"],
    })
    expect(followups.errors.some((error) => /followups: has 51 items; cap is 50/.test(error))).toBe(true)

    const path = validateResult(task, {
      ...validResult(),
      changes: [{ path: "a".repeat(1001), op: "mod" }],
    })
    expect(path.errors.some((error) => /changes\[0\]\.path: is 1001 characters; cap is 1000/.test(error))).toBe(true)

    const check = validateResult(task, {
      ...validResult(),
      verification: [{ check: "x".repeat(4001), ok: true }],
    })
    expect(check.errors.some((error) => /verification\[0\]\.check: is 4001 characters; cap is 4000/.test(error))).toBe(true)

    const assumption = validateResult(task, { ...validResult(), assumptions: ["x".repeat(4001)] })
    expect(assumption.errors.some((error) => /assumptions\[0\]: is 4001 characters; cap is 4000/.test(error))).toBe(true)

    const followup = validateResult(task, {
      ...validResult(),
      followups: [{ title: "x".repeat(4001), why: "ok" }],
    })
    expect(followup.errors.some((error) => /followups\[0\]\.title: is 4001 characters; cap is 4000/.test(error))).toBe(true)

    const followupWhy = validateResult(task, {
      ...validResult(),
      followups: [{ title: "ok", why: "x".repeat(4001) }],
    })
    expect(followupWhy.errors.some((error) => /followups\[0\]\.why: is 4001 characters; cap is 4000/.test(error))).toBe(true)

    const artifactPath = validateResult(task, { ...validResult(), artifacts: ["a".repeat(1001)] })
    expect(artifactPath.errors.some((error) => /artifacts\[0\]: is 1001 characters; cap is 1000/.test(error))).toBe(true)

    const outputRef = validateResult(task, {
      ...validResult(),
      verification: [{ check: "ok", ok: true, output_ref: "a".repeat(1001) }],
    })
    expect(outputRef.errors.some((error) => /verification\[0\]\.output_ref: is 1001 characters; cap is 1000/.test(error))).toBe(true)

    const digest = validateResult(task, { ...validResult(), digest: "x".repeat(4001) })
    expect(digest.errors.some((error) => /digest: is 4001 characters; cap is 4000/.test(error))).toBe(true)

    const summary = validateResult(task, { ...validResult(), summary: "x".repeat(4001) })
    expect(summary.errors.some((error) => /summary: is 4001 characters; cap is 4000/.test(error))).toBe(true)
  })

  it("rejects malformed changes, artifacts, verification, and missing arrays", () => {
    const task = taskWithTouches({ write: ["src/**"] })

    const badChanges = validateResult(task, {
      ...validResult(),
      changes: [{ path: "../escape.ts", op: "rename" }] as unknown as Result["changes"],
    })
    expect(badChanges.ok).toBe(false)
    expect(badChanges.errors.some((error) => /changes\[0\]\.path/.test(error))).toBe(true)
    expect(badChanges.errors.some((error) => /changes\[0\]\.op/.test(error))).toBe(true)

    const badArtifacts = validateResult(task, {
      ...validResult(),
      artifacts: ["../secret.txt"],
    })
    expect(badArtifacts.ok).toBe(false)
    expect(badArtifacts.errors.some((error) => /artifacts\[0\]/.test(error))).toBe(true)

    const badVerification = validateResult(task, {
      ...validResult(),
      verification: [{ check: "test", ok: "yes" as unknown as boolean }],
    })
    expect(badVerification.ok).toBe(false)
    expect(badVerification.errors.some((error) => /verification\[0\]\.ok/.test(error))).toBe(true)

    const missing = validateResult(task, {} as Result)
    expect(missing.ok).toBe(false)
    expect(missing.errors).toEqual(
      expect.arrayContaining([
        "changes: must be an array (use [] when nothing changed)",
        "artifacts: must be an array of project-relative artifact refs",
        "verification: must be an array of { check, ok, output_ref? }",
        "assumptions: must be an array (use [] when nothing was assumed)",
        "followups: must be an array of { title, why }",
      ]),
    )
  })
})

describe("policy input text", () => {
  it("caps answers at 20000 characters", () => {
    expect(validateAnswer("use memory")).toEqual({ ok: true, errors: [] })
    expect(validateAnswer("  ").ok).toBe(false)
    expect(validateAnswer("x".repeat(20_001)).ok).toBe(false)
    expect(validateAnswer("x".repeat(20_000)).ok).toBe(true)
  })

  it("caps notes by words and characters", () => {
    expect(validateNote("halfway there")).toEqual({ ok: true, errors: [] })
    expect(validateNote("  ").ok).toBe(false)
    expect(validateNote(words(501)).ok).toBe(false)
    expect(validateNote("x".repeat(4001)).ok).toBe(false)
    expect(validateNote("x".repeat(4000)).ok).toBe(true)
  })

  it("caps block reasons and evidence", () => {
    expect(validateBlock({ reason: "API down", evidence: "artifacts/error.txt" })).toEqual({ ok: true, errors: [] })
    expect(validateBlock({ reason: "" }).ok).toBe(false)
    expect(validateBlock({ reason: "API down", evidence: "x".repeat(4001) }).ok).toBe(false)
    expect(validateBlock({ reason: "API down", evidence: "x".repeat(4000) }).ok).toBe(true)
    expect(validateBlock({ reason: "x".repeat(4001) }).ok).toBe(false)
  })

  it("caps retry notes at 2000 characters", () => {
    expect(validateRetryNote(undefined)).toEqual({ ok: true, errors: [] })
    expect(validateRetryNote("try again")).toEqual({ ok: true, errors: [] })
    expect(validateRetryNote("").ok).toBe(false)
    expect(validateRetryNote("x".repeat(2001)).ok).toBe(false)
    expect(validateRetryNote("x".repeat(2000)).ok).toBe(true)
  })
})

describe("policy config", () => {
  it("strips the retired auto_retry_on_expiry field from old configs", () => {
    const config = normalizeConfig({ auto_retry_on_expiry: 1 } as never) as unknown as Record<string, unknown>
    expect(config.auto_retry_on_expiry).toBeUndefined()
  })
})

describe("policy result touches", () => {
  it("accepts changes inside a declared write glob", () => {
    const task = taskWithTouches({ write: ["src/**"] })
    const result = validateResult(task, validResult())
    expect(result).toEqual({ ok: true, errors: [] })
  })

  it("rejects changes outside declared write touches with the path and allowed globs", () => {
    const task = taskWithTouches({ write: ["src/**"] })
    const result = validateResult(task, {
      ...validResult(),
      changes: [{ path: "docs/readme.md", op: "mod" }],
    })
    expect(result.ok).toBe(false)
    expect(result.errors).toContain(
      'changes[0].path: reported change "docs/readme.md" is outside declared write touches (allowed: src/**)',
    )
  })

  it("rejects changes that are only covered by touches.read", () => {
    const task = taskWithTouches({ read: ["src/**"], write: ["test/**"] })
    const readOnly = validateResult(task, validResult())
    expect(readOnly.ok).toBe(false)
    expect(readOnly.errors.some((error) => /outside declared write touches/.test(error))).toBe(true)

    const writable = validateResult(task, {
      ...validResult(),
      changes: [{ path: "test/policy.test.ts", op: "mod" }],
    })
    expect(writable).toEqual({ ok: true, errors: [] })
  })

  it("accepts changes across multiple write globs and ** patterns", () => {
    const task = taskWithTouches({
      read: ["src/**"],
      write: ["src/**", "test/*.ts", "docs/**/*.md"],
    })
    const result = validateResult(task, {
      ...validResult(),
      changes: [
        { path: "src/engine/policy.ts", op: "mod" },
        { path: "test/policy.test.ts", op: "mod" },
        { path: "docs/agentkaban/lead-prompt.md", op: "mod" },
      ],
    })
    expect(result).toEqual({ ok: true, errors: [] })
  })

  it("rejects reported changes when write touches are empty", () => {
    const task = taskWithTouches({ read: ["src/**"], write: [] })
    const result = validateResult(task, validResult())
    expect(result.ok).toBe(false)
    expect(result.errors).toContain(
      'changes[0].path: reported change "src/a.ts" is outside declared write touches (allowed: none)',
    )
  })

  it("accepts a no-change result with empty write touches", () => {
    const task = taskWithTouches({ read: ["src/**"], write: [] })
    const result = validateResult(task, { ...validResult(), changes: [] })
    expect(result).toEqual({ ok: true, errors: [] })
  })

  it("keeps artifacts as refs outside write touches", () => {
    const task = taskWithTouches({ write: [] })
    const result = validateResult(task, {
      ...validResult(),
      changes: [],
      artifacts: ["artifacts/report.md", ".agentkaban/boards/ses_test/artifacts/T-1/verify-1.txt"],
    })
    expect(result).toEqual({ ok: true, errors: [] })
  })
})

describe("policy amendments", () => {
  it("blocks structural fields while a task is running but allows safe ones", () => {
    const board = makeBoard()
    const running = addTask(board, draft("Running task", "do work"), "running")

    const structural = validateAmend(running, { touches: { write: ["src/**"] } }, board)
    expect(structural.ok).toBe(false)
    expect(structural.errors.some((error) => /cannot change while T-1 is running/.test(error))).toBe(true)

    const safe = validateAmend(running, { title: "Clarified title", priority: 0 }, board)
    expect(safe).toEqual({ ok: true, errors: [] })

    const budget = validateAmend(running, { budget: { max_tokens: 500 } }, board)
    expect(budget.ok).toBe(true)
  })

  it("rejects unknown fields and invalid patch values", () => {
    const board = makeBoard()
    const task = addTask(board, draft("Task"))
    const status = validateAmend(task, { status: "done" }, board)
    expect(status.ok).toBe(false)
    expect(status.errors.some((error) => /not amendable/.test(error))).toBe(true)

    const budget = validateAmend(task, { budget: { max_tokens: -5 } }, board)
    expect(budget.ok).toBe(false)

    const title = validateAmend(task, { title: "x".repeat(81) }, board)
    expect(title.ok).toBe(false)

    const description = validateAmend(task, { description: "x".repeat(501) }, board)
    expect(description.ok).toBe(false)
    expect(description.errors.some((error) => /description/.test(error))).toBe(true)

    const blankDescription = validateAmend(task, { description: "  " }, board)
    expect(blankDescription.ok).toBe(false)
  })

  it("caps amended goals at 20000 characters", () => {
    const board = makeBoard()
    const task = addTask(board, draft("Task"))
    const tooLong = validateAmend(task, { goal: "x".repeat(20_001) }, board)
    expect(tooLong.ok).toBe(false)
    expect(tooLong.errors.some((error) => /goal: is 20001 characters; cap is 20000/.test(error))).toBe(true)
    expect(validateAmend(task, { goal: "x".repeat(20_000) }, board).ok).toBe(true)
  })

  it("validates amend cycles, paths, globs, and dependency existence", () => {
    const board = makeBoard()
    const first = addTask(board, draft("First"))
    addTask(board, { ...draft("Second"), depends_on: [first.id] })

    const cycle = validateAmend(first, { depends_on: ["T-2"] }, board)
    expect(cycle.ok).toBe(false)
    expect(cycle.errors.some((error) => /dependency cycle/.test(error))).toBe(true)

    const unknown = validateAmend(first, { depends_on: ["T-99"] }, board)
    expect(unknown.ok).toBe(false)
    expect(unknown.errors.some((error) => /unknown dependency/.test(error))).toBe(true)

    const escape = validateAmend(first, { context_refs: ["../secret.txt"] }, board)
    expect(escape.ok).toBe(false)
    expect(escape.errors.some((error) => /context_refs\[0\]/.test(error))).toBe(true)

    const glob = validateAmend(first, { touches: { write: ["/etc/**"] } }, board)
    expect(glob.ok).toBe(false)
    expect(glob.errors.some((error) => /touches\.write\[0\]/.test(error))).toBe(true)

    const self = validateAmend(first, { depends_on: ["T-1"] }, board)
    expect(self.ok).toBe(false)
    expect(self.errors.some((error) => /dependency cycle/.test(error))).toBe(true)
  })

  it("rejects invalid globs in drafts", () => {
    const absolute = validateDrafts(
      makeBoard(),
      [{ ...draft("Glob"), touches: { write: ["/etc/**"] } }],
      1,
    )
    expect(absolute.ok).toBe(false)
    expect(absolute.errors.some((error) => error.field === "touches.write[0]")).toBe(true)

    const upward = validateDrafts(
      makeBoard(),
      [{ ...draft("Glob"), touches: { read: ["../**"] } }],
      1,
    )
    expect(upward.ok).toBe(false)

    const empty = validateDrafts(
      makeBoard(),
      [{ ...draft("Glob"), touches: { write: [""] } }],
      1,
    )
    expect(empty.ok).toBe(false)
  })
})

describe("buildTask", () => {
  it("resolves existing refs and applies defaults", () => {
    const board = makeBoard()
    addTask(board, { ...draft("Base"), alias: "base" }, "done")

    const task = buildTask(
      board,
      {
        title: "  Child  ",
        goal: "  Follow up  ",
        alias: "  kid  ",
        depends_on: ["base"],
        parent_task: "T-1",
        continue_in: "base",
      },
      42,
    )

    expect(task.id).toBe("T-2")
    expect(task.title).toBe("Child")
    expect(task.goal).toBe("Follow up")
    expect(task.alias).toBe("kid")
    expect(task.depends_on).toEqual(["T-1"])
    expect(task.parent_task).toBe("T-1")
    expect(task.continue_in).toBe("T-1")
    expect(task.agent).toBe("build")
    expect(task.autonomy).toBe("assume")
    expect(task.review).toBe("verify")
    expect(task.priority).toBe(2)
    expect(task.status).toBe("pending")
    expect(task.attempt).toBe(0)
    expect(task.created_at).toBe(42)
    expect(task.version).toBe(0)
  })
})
