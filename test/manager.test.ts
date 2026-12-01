import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { presetConfig } from "../src/core/config"
import { IdempotencyCache } from "../src/engine/idempotency"
import { KabanManager } from "../src/engine/manager"
import { createVerifierRunner } from "../src/engine/verifier"
import { BoardStore } from "../src/store/board-store"
import type { Board, Result, Task } from "../src/core/types"
import { writeSnapshot } from "../src/store/snapshot"
import type {
  AgentCatalog,
  AgentDescriptor,
  CommandResult,
  SessionHost,
  WorktreeHandle,
  WorktreeHost,
} from "../src/core/ports"
const LEAD = "lead-session"

class FakeSessions implements SessionHost {
  readonly created: { id: string; title: string; agent: string; directory: string; parentID?: string }[] = []
  readonly prompts: { sessionID: string; text: string }[] = []
  readonly syntheticMessages: { sessionID: string; text: string }[] = []
  readonly interrupted: string[] = []
  readonly removed: string[] = []
  readonly live = new Set<string>()
  private counter = 0

  async create(input: { title: string; agent: string; directory: string; parentID?: string }): Promise<{ id: string }> {
    this.counter += 1
    const id = "ses-" + this.counter
    this.created.push({ ...input, id })
    this.live.add(id)
    return { id }
  }

  async prompt(input: { sessionID: string; text: string }): Promise<void> {
    this.prompts.push({ ...input })
  }

  async synthetic(input: { sessionID: string; text: string }): Promise<void> {
    this.syntheticMessages.push({ ...input })
  }

  async interrupt(input: { sessionID: string }): Promise<void> {
    this.interrupted.push(input.sessionID)
  }

  async remove(input: { sessionID: string }): Promise<void> {
    this.removed.push(input.sessionID)
    this.live.delete(input.sessionID)
  }

  async exists(sessionID: string): Promise<boolean> {
    return this.live.has(sessionID)
  }
}

class FakeClock {
  current = 1_700_000_000_000
  now(): number {
    return this.current
  }
  advance(ms: number): void {
    this.current += ms
  }
}

class FakeWorktrees implements WorktreeHost {
  readonly created: { directory: string; name: string; source?: string }[] = []
  readonly removed: { directory: string; force: boolean }[] = []
  readonly failures = new Set<string>()

  async create(input: {
    projectID?: string
    directory: string
    name: string
    source?: string
  }): Promise<WorktreeHandle> {
    this.created.push({
      directory: input.directory,
      name: input.name,
      ...(input.source === undefined ? {} : { source: input.source }),
    })
    const directory = input.directory
    return {
      directory,
      remove: async (force = false) => {
        if (this.failures.has(directory)) throw new Error("worktree is busy")
        this.removed.push({ directory, force })
      },
    }
  }
}

const result = (digest: string): Result => ({
  digest,
  summary: digest + " summary",
  changes: [],
  artifacts: [],
  verification: [],
  assumptions: [],
  followups: [],
})

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

async function setup(
  options: {
    verifier?: () => Promise<CommandResult>
    clock?: FakeClock
    agents?: AgentCatalog
    worktrees?: WorktreeHost
    idempotencyLimit?: number
    prepare?: (root: string) => Promise<void>
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agentkaban-manager-"))
  roots.push(root)
  if (options.prepare) await options.prepare(root)
  const clock = options.clock ?? new FakeClock()
  const sessions = new FakeSessions()
  const verifier = options.verifier
    ? { run: async () => options.verifier!() }
    : createVerifierRunner()
  const manager = new KabanManager({
    directory: root,
    sessions,
    verifier,
    clock,
    ...(options.agents ? { agents: options.agents } : {}),
    ...(options.worktrees ? { worktrees: options.worktrees } : {}),
    ...(options.idempotencyLimit !== undefined ? { idempotencyLimit: options.idempotencyLimit } : {}),
  })
  await manager.start()
  return { root, manager, sessions, clock, worktrees: options.worktrees }
}

function snapshotTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Snapshot task",
    goal: "inspect the snapshot",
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
    version: 2,
    ...overrides,
  }
}

function snapshotBoard(id: string, directory: string, overrides: Partial<Board> = {}): Board {
  const task = snapshotTask()
  return {
    id,
    directory,
    status: "active",
    preset: "balanced",
    config: presetConfig("balanced"),
    tasks: { [task.id]: task },
    next_task: 2,
    last_seq: 4,
    budget: { tokens: 10, cost_usd: 0.1, tasks: 1 },
    counters: { window_started_at: 1_000, window_tasks: 1 },
    created_at: 1_000,
    updated_at: 2_000,
    ...overrides,
  }
}

async function writeBoardSnapshot(root: string, board: Board): Promise<string> {
  const directory = join(root, ".agentkaban", "boards", board.id)
  await mkdir(directory, { recursive: true })
  await writeSnapshot(join(directory, "snapshot.json"), board)
  return directory
}

async function writeBoardLock(directory: string, boardID: string, pid = process.pid): Promise<void> {
  const record = { pid, token: "test-token", board: boardID, acquired_at: 1_000 }
  await writeFile(join(directory, "board.lock"), JSON.stringify(record) + "\n", "utf8")
}

describe("KabanManager", () => {
  it("delegates a DAG, dispatches a ready task, and unlocks dependents after done", async () => {
    const { manager, sessions } = await setup()
    const delegated = await manager.delegate(LEAD, {
      tasks: [
        { alias: "schema", title: "Schema", goal: "Write the schema", review: "none", touches: { write: ["src/schema/**"] } },
        {
          alias: "api",
          title: "API",
          goal: "Use the schema",
          review: "none",
          depends_on: ["schema"],
          touches: { write: ["src/api/**"] },
        },
      ],
    })
    expect(delegated.tasks.map((task) => task.id)).toEqual(["T-1", "T-2"])
    expect(delegated.critical_path).toEqual(["T-1", "T-2"])
    await waitFor(() => sessions.prompts.length === 1)
    expect(sessions.created).toHaveLength(1)
    expect(sessions.prompts[0].text).toContain("T-1")

    const worker = sessions.created[0].id
    const completed = await manager.done(worker, { result: result("schema is ready") })
    expect(completed.ok).toBe(true)
    await waitFor(() => sessions.prompts.length === 2)
    expect(sessions.created).toHaveLength(2)
    expect(sessions.prompts[1].text).toContain("T-2")
    expect(sessions.prompts[1].text).toContain("schema is ready")

    const awaited = await manager.await(LEAD, { wait_for: "all", tasks: ["schema", "api"], timeout_s: 1 })
    expect(awaited.timed_out).toBe(true)
    await manager.done(sessions.created[1].id, { result: result("api is ready") })
    const settled = await manager.await(LEAD, { wait_for: "all", tasks: ["schema", "api"], timeout_s: 1 })
    expect(settled.timed_out).toBe(false)
    expect(settled.items.map((item) => item.digest)).toEqual(["schema is ready", "api is ready"])
  })

  it("keeps overlapping write sets serialized and dispatches the next task after completion", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [
        { title: "First", goal: "Edit the shared file", review: "none", touches: { write: ["src/shared.ts"] } },
        { title: "Second", goal: "Edit the same file", review: "none", touches: { write: ["src/shared.ts"] } },
      ],
    })
    await waitFor(() => sessions.prompts.length === 1)
    expect(sessions.created).toHaveLength(1)

    await manager.done(sessions.created[0].id, { result: result("first done") })
    await waitFor(() => sessions.prompts.length === 2)
    expect(sessions.created).toHaveLength(2)
  })

  it("escalates an ask only when autonomy is ask, then answers and resumes the same session", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [{ title: "Choice", goal: "Pick storage", review: "none", autonomy: "ask" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id
    const asked = await manager.ask(worker, {
      question: "Redis or memory?",
      options: ["redis", "memory"],
      recommended: "memory",
    })
    expect(asked.ok).toBe(true)
    expect(asked.task?.status).toBe("waiting_lead")
    expect(asked.task?.question?.recommended).toBe("memory")

    const answered = await manager.answer(LEAD, { task: "T-1", answer: "memory" })
    expect(answered.ok).toBe(true)
    await waitFor(() => sessions.prompts.length === 2)
    expect(sessions.created).toHaveLength(1)
    expect(sessions.prompts[1].sessionID).toBe(worker)
    expect(sessions.prompts[1].text).toContain("Answer: memory")
  })

  it("rejects kaban_ask under autonomy=assume", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [{ title: "Assume", goal: "Do it", review: "none", autonomy: "assume" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    await expect(
      manager.ask(sessions.created[0].id, { question: "Which option?", options: ["a", "b"] }),
    ).rejects.toThrow(/autonomy=assume/)
  })

  it("bounces failed verification back to the worker and escalates after max_fix_rounds", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [
        {
          title: "Verify me",
          goal: "Create the file",
          review: "verify",
          accept: [{ kind: "file_exists", spec: "needed.txt" }],
        },
      ],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id
    const first = await manager.done(worker, { result: result("attempt one") })
    expect(first.ok).toBe(false)
    expect(first.text).toContain("verification failed")
    expect((await manager.boardView(LEAD)).tasks[0].verification?.passed).toBe(false)

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const next = await manager.done(worker, { result: result("attempt " + (attempt + 2)) })
      expect(next.ok).toBe(false)
    }
    const board = await manager.boardView(LEAD)
    expect(board.tasks[0].status).toBe("waiting_lead")
    expect(board.tasks[0].waiting_reason).toBe("verification_failed")
  })

  it("passes verification when the acceptance file exists", async () => {
    const { manager, sessions, root } = await setup()
    await manager.delegate(LEAD, {
      tasks: [
        {
          title: "Verify pass",
          goal: "Create the file",
          review: "verify",
          accept: [{ kind: "file_exists", spec: "needed.txt" }],
        },
      ],
    })
    await waitFor(() => sessions.prompts.length === 1)
    await writeFile(join(root, "needed.txt"), "ok", "utf8")
    const completed = await manager.done(sessions.created[0].id, { result: result("file created") })
    expect(completed.ok).toBe(true)
    expect((await manager.boardView(LEAD)).tasks[0].status).toBe("done")
  })

  it("halts, resumes and cancels a dependency chain", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [
        { alias: "a", title: "A", goal: "Do A", review: "none", touches: { write: ["a/**"] } },
        { alias: "b", title: "B", goal: "Do B", review: "none", depends_on: ["a"], touches: { write: ["b/**"] } },
      ],
    })
    await waitFor(() => sessions.prompts.length === 1)
    expect(await manager.halt(LEAD, { reason: "stop" })).toMatchObject({ ok: true })
    expect((await manager.boardView(LEAD)).board.status).toBe("paused")
    await expect(manager.delegate(LEAD, { tasks: [{ title: "C", goal: "Do C" }] })).rejects.toThrow(/paused/)
    expect(await manager.resume(LEAD)).toMatchObject({ ok: true })
    expect((await manager.boardView(LEAD)).board.status).toBe("active")

    const cancelled = await manager.cancel(LEAD, { task: "a", cascade: true })
    expect(cancelled.ok).toBe(true)
    expect((await manager.boardView(LEAD)).tasks.map((task) => task.status)).toEqual(["cancelled", "cancelled"])
  })

  it("nudges once, then escalates a worker that idles without a terminal call", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [{ title: "Idle", goal: "Do the work", review: "none" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id
    await manager.sessionIdle(worker)
    expect(sessions.syntheticMessages).toHaveLength(1)
    expect((await manager.boardView(LEAD)).tasks[0].status).toBe("running")
    await manager.sessionIdle(worker)
    expect((await manager.boardView(LEAD)).tasks[0].status).toBe("waiting_lead")
    expect((await manager.boardView(LEAD)).tasks[0].waiting_reason).toBe("no_terminal_call")
  })

  it("retries a waiting task into a fresh session and reaches the attempt cap", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [{ title: "Retry", goal: "Do it", review: "none", autonomy: "ask", budget: {} }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const first = sessions.created[0].id
    await manager.ask(first, { question: "Which way?", options: ["left", "right"] })
    const retried = await manager.retry(LEAD, { task: "T-1", note: "Use left" })
    expect(retried.ok).toBe(true)
    await waitFor(() => sessions.prompts.length >= 2)
    expect(sessions.created.length).toBeGreaterThanOrEqual(2)
    expect(sessions.created[1].id).not.toBe(first)
  })

  it("rejects a delegation batch that would overshoot the hourly creation limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "agentkaban-manager-"))
    roots.push(root)
    const clock = new FakeClock()
    // BoardStore timestamps new events with Date.now(); keep the fake clock aligned so
    // the rolling window and the seeded board start from the same instant.
    clock.current = Date.now()
    const seed = new BoardStore({ boardID: LEAD, directory: root, now: () => clock.now() })
    await seed.open()
    await seed.append({
      type: "board.config",
      actor: "lead",
      data: { patch: { max_tasks_per_hour: 3, max_concurrent: 1 } },
    })
    await seed.close()

    const manager = new KabanManager({
      directory: root,
      sessions: new FakeSessions(),
      verifier: createVerifierRunner(),
      clock,
    })
    await manager.start()

    const first = await manager.delegate(LEAD, {
      tasks: [
        { title: "A", goal: "Do A", review: "none" },
        { title: "B", goal: "Do B", review: "none" },
      ],
    })
    expect(first.tasks).toHaveLength(2)

    await expect(
      manager.delegate(LEAD, {
        tasks: [
          { title: "C", goal: "Do C", review: "none" },
          { title: "D", goal: "Do D", review: "none" },
        ],
      }),
    ).rejects.toThrow(/creation rate limit reached: 2 tasks requested but only 1 of 3 remain/)

    // The rejected batch creates nothing and leaves the remaining allowance intact.
    expect((await manager.boardView(LEAD)).tasks).toHaveLength(2)

    const third = await manager.delegate(LEAD, {
      tasks: [{ title: "C", goal: "Do C", review: "none" }],
    })
    expect(third.tasks).toHaveLength(1)

    clock.advance(2 * 60 * 60_000)
    const afterReset = await manager.delegate(LEAD, {
      tasks: [
        { title: "D", goal: "Do D", review: "none" },
        { title: "E", goal: "Do E", review: "none" },
      ],
    })
    expect(afterReset.tasks).toHaveLength(2)
    await manager.dispose()
  })

  it("validates task description on delegate and amend and round-trips it", async () => {
    const { manager } = await setup()

    await expect(
      manager.delegate(LEAD, { tasks: [{ title: "D", goal: "g", description: "x".repeat(501), review: "none" }] }),
    ).rejects.toThrow(/description/)
    await expect(
      manager.delegate(LEAD, { tasks: [{ title: "D", goal: "g", description: "   ", review: "none" }] }),
    ).rejects.toThrow(/description/)

    const delegated = await manager.delegate(LEAD, {
      tasks: [{ title: "D", goal: "g", description: "  short summary  ", review: "none" }],
    })
    expect(delegated.tasks[0].description).toBe("short summary")
    expect((await manager.boardView(LEAD)).tasks[0].description).toBe("short summary")

    const amended = await manager.amend(LEAD, { task: "T-1", patch: { description: "replacement summary" } })
    expect(amended.ok).toBe(true)
    expect((await manager.boardView(LEAD)).tasks[0].description).toBe("replacement summary")
    await expect(manager.amend(LEAD, { task: "T-1", patch: { description: "y".repeat(501) } })).rejects.toThrow(/description/)
    await expect(manager.amend(LEAD, { task: "T-1", patch: { description: "" } })).rejects.toThrow(/description/)
    expect((await manager.boardView(LEAD)).tasks[0].description).toBe("replacement summary")
  })

  it("validates kaban_progress input, persists the latest progress and exposes it in status, await and get", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "P", goal: "Work", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id

    await expect(manager.progress(worker, { summary: "" })).rejects.toThrow(/summary/)
    await expect(manager.progress(worker, { summary: "   " })).rejects.toThrow(/summary/)
    await expect(manager.progress(worker, { summary: "ok", percent: -1 })).rejects.toThrow(/percent/)
    await expect(manager.progress(worker, { summary: "ok", percent: 101 })).rejects.toThrow(/percent/)
    await expect(manager.progress(worker, { summary: "ok", percent: 12.5 })).rejects.toThrow(/percent/)
    await expect(manager.progress(worker, { summary: "ok", step: "" })).rejects.toThrow(/step/)
    const tooLong = Array.from({ length: 81 }, () => "word").join(" ")
    await expect(manager.progress(worker, { summary: tooLong })).rejects.toThrow(/summary/)
    expect((await manager.boardView(LEAD)).tasks[0].progress).toBeUndefined()

    const saved = await manager.progress(worker, { summary: " halfway there ", step: " running tests ", percent: 50 })
    expect(saved.ok).toBe(true)
    const task = (await manager.boardView(LEAD)).tasks[0]
    expect(task.progress).toMatchObject({ summary: "halfway there", step: "running tests", percent: 50 })
    expect(typeof task.progress?.updated_at).toBe("number")

    const status = await manager.status(LEAD, {})
    expect(status.rows[0].progress).toContain("halfway there")
    const awaited = await manager.await(LEAD, { wait_for: "any", tasks: ["T-1"], timeout_s: 1 })
    expect(awaited.items[0].progress).toContain("halfway there")
    const got = await manager.get(LEAD, { task: "T-1", fields: ["progress"] })
    expect(got.task.progress?.summary).toBe("halfway there")
    expect(got.text).toContain("progress")

    // latest update replaces the previous one
    await manager.progress(worker, { summary: "almost done", percent: 90 })
    const replaced = (await manager.boardView(LEAD)).tasks[0].progress
    expect(replaced).toMatchObject({ summary: "almost done", percent: 90 })
    expect(replaced?.step).toBeUndefined()
  })

  it("serves complete task history past the events page clamp from get and taskView", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "History", goal: "Keep every event", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id

    for (let index = 1; index <= 210; index += 1) {
      await manager.progress(worker, { summary: "history step " + index, percent: index % 100 })
    }

    const page = await manager.events(LEAD, 1, 1000)
    expect(page.events).toHaveLength(200)
    expect(page.next).toBe(201)

    const got = await manager.get(LEAD, { task: "T-1" })
    expect(got.events.length).toBeGreaterThan(200)
    expect(got.events[got.events.length - 1]?.text).toBe("progress: history step 210 (10%)")

    const view = await manager.taskView(LEAD, "T-1")
    expect(view.events.length).toBe(got.events.length)
    expect(view.events[view.events.length - 1]?.text).toBe("progress: history step 210 (10%)")
  }, 60_000)
  it("caches kaban_note replays and caps note text", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "Note", goal: "Work", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id

    await expect(manager.note(worker, { text: "x".repeat(4001) })).rejects.toThrow(/text/)

    const first = await manager.note(worker, { text: "halfway there", idempotency_key: "note-1" })
    expect(first.ok).toBe(true)
    const countNotes = async (): Promise<number> =>
      (await manager.taskView(LEAD, "T-1")).events.filter((event) => event.type === "task.note").length
    const before = await countNotes()

    const replay = await manager.note(worker, { text: "halfway there", idempotency_key: "note-1" })
    expect(replay.ok).toBe(true)
    expect(await countNotes()).toBe(before)
  })

  it("implements status.verbose and await.include", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [
        { title: "Verified", goal: "Do A", review: "verify" },
        { title: "Live", goal: "Do B", review: "none" },
      ],
    })
    await waitFor(() => sessions.prompts.length === 2)
    const [verifiedWorker, liveWorker] = sessions.created.map((session) => session.id)
    await manager.progress(liveWorker, { summary: "working live", percent: 25 })
    const done = await manager.done(verifiedWorker, { result: result("verified digest") })
    expect(done.ok).toBe(true)

    const plain = await manager.status(LEAD, {})
    expect(plain.rows.every((row) => row.lease === undefined && row.budget === undefined && row.verification === undefined)).toBe(true)

    const verbose = await manager.status(LEAD, { verbose: true })
    const verified = verbose.rows.find((row) => row.id === "T-1")
    const live = verbose.rows.find((row) => row.id === "T-2")
    expect(verified?.verification?.passed).toBe(true)
    expect(verified?.budget).toBeDefined()
    expect(live?.lease?.session).toBe(liveWorker)
    expect(live?.progress).toContain("working live")
    expect(verbose.text).toContain("[lease " + liveWorker)

    const digests = await manager.await(LEAD, { wait_for: "all", tasks: ["T-1"], timeout_s: 1, include: "digests" })
    expect(digests.items[0].digest).toBe("verified digest")
    expect(digests.items[0].progress).toBeUndefined()

    const statusOnly = await manager.await(LEAD, { wait_for: "all", tasks: ["T-2"], timeout_s: 1, include: "status" })
    expect(statusOnly.items[0].digest).toBeUndefined()
    expect(statusOnly.items[0].progress).toContain("working live")
  })

  it("round-trips task description and progress across a restart", async () => {
    const clock = new FakeClock()
    const first = await setup({ clock })
    await first.manager.delegate(LEAD, { tasks: [{ title: "R", goal: "Persist", description: "keep me", review: "none" }] })
    await waitFor(() => first.sessions.prompts.length === 1)
    const worker = first.sessions.created[0].id
    await first.manager.progress(worker, { summary: "persisted progress", step: "saving", percent: 42 })
    await first.manager.dispose()

    const manager = new KabanManager({
      directory: first.root,
      sessions: new FakeSessions(),
      verifier: createVerifierRunner(),
      clock,
    })
    await manager.start()
    const board = await manager.boardView(LEAD)
    expect(board.tasks[0].description).toBe("keep me")
    expect(board.tasks[0].progress).toMatchObject({ summary: "persisted progress", step: "saving", percent: 42 })
    await manager.dispose()
  })

  it("rejects unknown agents when a fake AgentCatalog is supplied", async () => {
    const catalogAgents: AgentDescriptor[] = [
      { id: "general", name: "General", mode: "primary", hidden: false },
      { id: "build", name: "Build", mode: "subagent", hidden: false, description: "Builds things" },
    ]
    const agents: AgentCatalog = { list: async () => catalogAgents }
    const { manager } = await setup({ agents })

    await expect(
      manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", agent: "nope", review: "none" }] }),
    ).rejects.toThrow(/unknown agent "nope"/)

    const delegated = await manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", agent: "build", review: "none" }] })
    expect(delegated.tasks[0].agent).toBe("build")

    await expect(manager.amend(LEAD, { task: "T-1", patch: { agent: "ghost" } })).rejects.toThrow(/unknown agent/)
    // no task was created by the rejected delegation
    expect((await manager.boardView(LEAD)).tasks).toHaveLength(1)
  })

  it("includes the agent catalog in boardView.agents", async () => {
    const catalogAgents: AgentDescriptor[] = [
      { id: "general", name: "General", mode: "primary", hidden: false },
      { id: "ghost", name: "Ghost", mode: "subagent", hidden: true },
    ]
    const { manager } = await setup({ agents: { list: () => catalogAgents } })

    await manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", review: "none" }] })
    const board = await manager.boardView(LEAD)
    expect(board.agents).toEqual(catalogAgents)
  })

  it("exposes an empty agents list in boardView when no catalog is configured", async () => {
    const { manager } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", review: "none" }] })
    const board = await manager.boardView(LEAD)
    expect(board.agents).toEqual([])
  })

  it("recovers an expired running lease as waiting_lead after a restart", async () => {
    const clock = new FakeClock()
    const first = await setup({ clock })
    await first.manager.delegate(LEAD, {
      tasks: [{ title: "Lease", goal: "Run long", review: "none" }],
    })
    await waitFor(() => first.sessions.prompts.length === 1)
    await first.manager.dispose()
    clock.advance(24 * 60 * 60_000)

    const sessions = new FakeSessions()
    const manager = new KabanManager({
      directory: first.root,
      sessions,
      verifier: createVerifierRunner(),
      clock,
    })
    await manager.start()
    const boards = await manager.boards(first.root)
    expect(boards).toHaveLength(1)
    const board = await manager.boardView(LEAD)
    expect(board.tasks[0].status).toBe("waiting_lead")
    expect(board.tasks[0].waiting_reason).toBe("lease_expired")
    await manager.dispose()
  })
  it("setPreset applies strict behavior fields, not just the label", async () => {
    const { manager } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", review: "none" }] })

    await manager.setPreset(LEAD, "strict")

    const view = await manager.boardView(LEAD)
    expect(view.board.preset).toBe("strict")
    expect(view.config).toMatchObject({
      preset: "strict",
      max_concurrent: 2,
      max_tasks_per_hour: 30,
      attempt_cap: 2,
      default_autonomy: "ask",
      review_default: "verify",
    })
    // Non-preset fields keep their previous values.
    expect(view.config.max_depth).toBe(1)
    expect(view.config.lease_ms).toBe(10 * 60_000)
    await manager.dispose()
  })

  it("setPreset applies autonomous behavior fields, not just the label", async () => {
    const { manager } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "A", goal: "g", review: "none" }] })

    await manager.setPreset(LEAD, "autonomous")

    const view = await manager.boardView(LEAD)
    expect(view.board.preset).toBe("autonomous")
    expect(view.config).toMatchObject({
      preset: "autonomous",
      max_concurrent: 8,
      max_tasks_per_hour: 100,
      attempt_cap: 4,
      default_autonomy: "assume",
      review_default: "none",
    })
    await manager.dispose()
  })

  it("delegate preset applies behavior fields without clobbering share_findings", async () => {
    const { manager } = await setup()
    await manager.delegate(LEAD, {
      preset: "strict",
      share_findings: true,
      tasks: [{ title: "A", goal: "g", review: "none" }],
    })

    const view = await manager.boardView(LEAD)
    expect(view.board.preset).toBe("strict")
    expect(view.config).toMatchObject({
      preset: "strict",
      max_concurrent: 2,
      max_tasks_per_hour: 30,
      attempt_cap: 2,
      default_autonomy: "ask",
      review_default: "verify",
      share_findings: true,
    })
    await manager.dispose()

  })
  it("does not apply a delegate preset when the batch is rejected", async () => {
    const { manager } = await setup()
    await expect(
      manager.delegate(LEAD, {
        preset: "autonomous",
        tasks: [{ title: "", goal: "g", review: "none" }],
      }),
    ).rejects.toThrow(/title/)

    const view = await manager.boardView(LEAD)
    expect(view.board.preset).toBe("balanced")
    expect(view.config).toMatchObject({
      preset: "balanced",
      max_concurrent: 4,
      max_tasks_per_hour: 60,
      attempt_cap: 3,
    })
    await manager.dispose()
  })

  it("removes the task worktree on done and never removes it twice on dispose", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Worktree", goal: "Do the work", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    expect(worktrees.created).toHaveLength(1)
    expect(worktrees.created[0].directory).toContain(".worktrees")

    const completed = await manager.done(sessions.created[0].id, { result: result("worktree done") })
    expect(completed.ok).toBe(true)
    expect(worktrees.removed).toEqual([{ directory: worktrees.created[0].directory, force: false }])

    await manager.dispose()
    expect(worktrees.removed).toHaveLength(1)
  })

  it("removes the task worktree on cancel after interrupting the worker", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Cancel me", goal: "Do the work", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id

    const cancelled = await manager.cancel(LEAD, { task: "T-1" })
    expect(cancelled.ok).toBe(true)
    expect(sessions.interrupted).toEqual([worker])
    expect(worktrees.removed).toEqual([{ directory: worktrees.created[0].directory, force: false }])
  })

  it("keeps a waiting_lead worktree and reuses it on retry", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [
        { title: "Warm retry", goal: "Do it", review: "none", isolation: "worktree", autonomy: "ask" },
      ],
    })
    await waitFor(() => sessions.prompts.length === 1)
    await manager.ask(sessions.created[0].id, { question: "Which way?", options: ["left", "right"] })
    expect(worktrees.removed).toHaveLength(0)

    const retried = await manager.retry(LEAD, { task: "T-1", note: "use left" })
    expect(retried.ok).toBe(true)
    await waitFor(() => sessions.prompts.length === 2)
    expect(worktrees.created).toHaveLength(1)
    expect(worktrees.removed).toHaveLength(0)
  })

  it("creates a fresh worktree when retrying after the old checkout was removed", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Cold retry", goal: "Do it", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    await manager.cancel(LEAD, { task: "T-1" })
    expect(worktrees.removed).toHaveLength(1)

    const retried = await manager.retry(LEAD, { task: "T-1" })
    expect(retried.ok).toBe(true)
    await waitFor(() => sessions.prompts.length === 2)
    expect(worktrees.created).toHaveLength(2)
    expect(worktrees.created[1].directory).not.toBe(worktrees.created[0].directory)
  })

  it("retries a failed worktree removal during the retention sweep", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions, clock } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Sweep", goal: "Do it", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    worktrees.failures.add(worktrees.created[0].directory)

    const completed = await manager.done(sessions.created[0].id, { result: result("done anyway") })
    expect(completed.ok).toBe(true)
    expect(worktrees.removed).toHaveLength(0)

    // Before the retry backoff the sweep leaves the checkout alone.
    clock.advance(30_000)
    await (manager as unknown as { tick(): Promise<void> }).tick()
    expect(worktrees.removed).toHaveLength(0)

    worktrees.failures.delete(worktrees.created[0].directory)
    clock.advance(31_000)
    await (manager as unknown as { tick(): Promise<void> }).tick()
    expect(worktrees.removed).toEqual([{ directory: worktrees.created[0].directory, force: false }])
  })

  it("keeps a failed worktree for retry and sweeps it only after retention", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions, clock } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Failed", goal: "Do it", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const internals = manager as unknown as {
      tick(): Promise<void>
      runtimes: Map<string, { store: { append(input: unknown): Promise<unknown> } }>
    }
    const runtime = internals.runtimes.get(LEAD)
    if (!runtime) throw new Error("board runtime missing")
    // Store event timestamps come from wall-clock time, not the engine clock.
    clock.current = Date.now()
    await runtime.store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "running", to: "failed" },
    })

    // A failed task keeps its checkout for a retry, and the sweep leaves it alone.
    await internals.tick()
    expect(worktrees.removed).toHaveLength(0)

    clock.advance(24 * 60 * 60_000 + 60_000)
    await internals.tick()
    expect(worktrees.removed).toEqual([{ directory: worktrees.created[0].directory, force: false }])
  })

  it("does not fail done when the worktree removal fails", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Busy", goal: "Do it", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    worktrees.failures.add(worktrees.created[0].directory)

    const completed = await manager.done(sessions.created[0].id, { result: result("done anyway") })
    expect(completed.ok).toBe(true)
    expect(completed.task?.status).toBe("done")
    expect(worktrees.removed).toHaveLength(0)
    const board = await manager.boardView(LEAD)
    expect(board.events.some((event) => event.text.includes("worktree cleanup failed"))).toBe(true)
  })

  it("removes every worktree when the board is archived via leadGone", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [
        { title: "One", goal: "Do one", review: "none", isolation: "worktree", touches: { write: ["src/a/**"] } },
        { title: "Two", goal: "Do two", review: "none", isolation: "worktree", touches: { write: ["src/b/**"] } },
      ],
    })
    await waitFor(() => sessions.prompts.length === 2)
    expect(worktrees.created).toHaveLength(2)

    await manager.leadGone(LEAD)
    expect((await manager.boardView(LEAD)).board.status).toBe("archived")
    expect(sessions.interrupted).toHaveLength(2)
    expect(worktrees.removed.map((entry) => entry.directory).sort()).toEqual(
      worktrees.created.map((entry) => entry.directory).sort(),
    )
  })

  it("removes every tracked worktree when the manager is disposed", async () => {
    const worktrees = new FakeWorktrees()
    const { manager, sessions } = await setup({ worktrees })
    await manager.delegate(LEAD, {
      tasks: [{ title: "Teardown", goal: "Do it", review: "none", isolation: "worktree" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    await manager.dispose()
    expect(sessions.interrupted).toEqual([sessions.created[0].id])
    expect(worktrees.removed).toEqual([{ directory: worktrees.created[0].directory, force: false }])

  })
  it("replays an idempotent call without appending a second event", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "Replay", goal: "Work", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)
    await manager.halt(LEAD, { reason: "freeze dispatch" })

    const eventCount = async (): Promise<number> => (await manager.events(LEAD, 1, 200)).events.length
    const before = await eventCount()
    const first = await manager.rpcSetPreset(LEAD, "strict", "preset-replay")
    const afterFirst = await eventCount()
    const replayed = await manager.rpcSetPreset(LEAD, "balanced", "preset-replay")
    const afterReplay = await eventCount()

    expect(first).toEqual({ ok: true })
    expect(replayed).toEqual(first)
    expect(afterFirst).toBe(before + 1)
    expect(afterReplay).toBe(afterFirst)
    expect((await manager.boardView(LEAD)).board.preset).toBe("strict")
  })

  it("dedupes concurrent calls that share an idempotency key", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "Inflight", goal: "Work", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)

    const [left, right] = await Promise.all([
      manager.halt(LEAD, { reason: "same", idempotency_key: "halt-once" }),
      manager.halt(LEAD, { reason: "same", idempotency_key: "halt-once" }),
    ])
    expect(left).toEqual(right)
    expect(left.ok).toBe(true)
    const paused = (await manager.events(LEAD, 1, 200)).events.filter((event) =>
      event.text.startsWith("board paused"),
    )
    expect(paused).toHaveLength(1)
  })

  it("evicts the least recently used entries and stays bounded", async () => {
    const { manager, sessions } = await setup({ idempotencyLimit: 2 })
    await manager.delegate(LEAD, { tasks: [{ title: "LRU", goal: "Work", review: "none" }] })
    await waitFor(() => sessions.prompts.length === 1)
    await manager.halt(LEAD, { reason: "freeze dispatch" })

    const eventCount = async (): Promise<number> => (await manager.events(LEAD, 1, 200)).events.length
    const start = await eventCount()
    await manager.rpcSetPreset(LEAD, "strict", "k1")
    await manager.rpcSetPreset(LEAD, "balanced", "k2")
    expect(await eventCount()).toBe(start + 2)

    await manager.rpcSetPreset(LEAD, "autonomous", "k1") // hit refreshes k1
    expect(await eventCount()).toBe(start + 2)

    await manager.rpcSetPreset(LEAD, "strict", "k3") // evicts k2
    expect(await eventCount()).toBe(start + 3)

    await manager.rpcSetPreset(LEAD, "balanced", "k2") // reruns after eviction
    expect(await eventCount()).toBe(start + 4)

    await manager.rpcSetPreset(LEAD, "autonomous", "k3") // still cached
    expect(await eventCount()).toBe(start + 4)

    await manager.rpcSetPreset(LEAD, "autonomous", "k1") // evicted by k2's write
    expect(await eventCount()).toBe(start + 5)
  })

  it("clears idempotency keys only for the archived board", async () => {
    const secondLead = "lead-session-2"
    const { manager, sessions } = await setup()
    const payload = (title: string) => ({
      tasks: [{ title, goal: "Work", review: "none" as const }],
      idempotency_key: "shared-key",
    })
    const first = await manager.delegate(LEAD, payload("First"))
    const second = await manager.delegate(secondLead, payload("Second"))
    await waitFor(() => sessions.prompts.length === 2)

    await manager.leadGone(LEAD)
    expect((await manager.boardView(LEAD)).board.status).toBe("archived")

    await expect(manager.delegate(LEAD, payload("First"))).rejects.toThrow(/archived/)
    const replay = await manager.delegate(secondLead, payload("Second"))
    expect(replay.tasks.map((task) => task.id)).toEqual(second.tasks.map((task) => task.id))
    expect(first.tasks).toHaveLength(1)
    expect((await manager.boardView(secondLead)).tasks).toHaveLength(1)
  })
})

describe("IdempotencyCache", () => {
  it("evicts the oldest entry and refreshes hits", () => {
    const cache = new IdempotencyCache<string>(2)
    cache.set("a", "board", "A")
    cache.set("b", "board", "B")
    expect(cache.get("a")).toBe("A")
    cache.set("c", "board", "C")
    expect(cache.has("b")).toBe(false)
    expect(cache.count()).toBe(2)
    expect(cache.count("board")).toBe(2)
    cache.set("d", "other", "D")
    expect(cache.has("a")).toBe(false)
    expect(cache.get("d")).toBe("D")
  })

  it("clears only the requested board's entries", () => {
    const cache = new IdempotencyCache<number>(10)
    cache.set("a", "one", 1)
    cache.set("b", "one", 2)
    cache.set("c", "two", 3)
    cache.clearBoard("one")
    expect(cache.size).toBe(1)
    expect(cache.has("a")).toBe(false)
    expect(cache.has("c")).toBe(true)
    cache.clear()
    expect(cache.size).toBe(0)
  })

  it("rejects a non-positive capacity", () => {
    expect(() => new IdempotencyCache(0)).toThrow(/positive integer/)
    expect(() => new IdempotencyCache(1.5)).toThrow(/positive integer/)
  })
})

describe("read-only boards", () => {

  it("lists an archived board from its snapshot without opening it", async () => {
    let boardDirectory = ""
    const { root, manager } = await setup({
      prepare: async (root) => {
        boardDirectory = await writeBoardSnapshot(
          root,
          snapshotBoard("archived-board", root, { status: "archived", archived_at: 3_000 }),
        )
      },
    })

    const summary = (await manager.boards(root)).find((board) => board.id === "archived-board")
    expect(summary).toMatchObject({ id: "archived-board", status: "archived", readOnly: true })
    // Opening the store would create board.md; snapshot-only discovery must not do that.
    await expect(access(join(boardDirectory, "board.md"))).rejects.toThrow()

    const detail = await manager.boardView("archived-board")
    expect(detail.board).toMatchObject({ id: "archived-board", status: "archived", readOnly: true })
    expect(detail.tasks.map((task) => task.id)).toEqual(["T-1"])
    expect(detail.events).toEqual([])
    expect(detail.locks).toEqual([])
    expect(detail.critical_path).toEqual(["T-1"])
    await expect(manager.rpcAnswer("archived-board", "T-1", "yes")).rejects.toThrow(/read-only/)
    await expect(manager.delegate("archived-board", { tasks: [{ title: "New", goal: "Do it" }] })).rejects.toThrow(
      /read-only/,
    )
  })

  it("lists a locked board as read-only and serves its snapshot without taking the lock", async () => {
    let boardDirectory = ""
    const catalogAgents: AgentDescriptor[] = [
      { id: "build", name: "Build", mode: "subagent", hidden: false },
    ]
    const { root, manager } = await setup({
      agents: { list: () => catalogAgents },
      prepare: async (root) => {
        boardDirectory = await writeBoardSnapshot(root, snapshotBoard("locked-board", root))
        await writeBoardLock(boardDirectory, "locked-board")
      },
    })

    const summary = (await manager.boards(root)).find((board) => board.id === "locked-board")
    expect(summary).toMatchObject({
      id: "locked-board",
      status: "active",
      readOnly: true,
      ownerPid: process.pid,
    })

    const detail = await manager.boardView("locked-board")
    expect(detail.board).toMatchObject({ id: "locked-board", readOnly: true, ownerPid: process.pid })
    expect(detail.tasks.map((task) => task.id)).toEqual(["T-1"])
    expect(detail.agents).toEqual(catalogAgents)
    expect(detail.events).toEqual([])
    expect(detail.locks).toEqual([])
    expect(await manager.taskView("locked-board", "T-1")).toMatchObject({
      task: { id: "T-1" },
      events: [],
    })
    expect(await manager.events("locked-board")).toEqual({ events: [] })

    await expect(manager.rpcAnswer("locked-board", "T-1", "yes")).rejects.toThrow(/read-only/)
    await expect(manager.rpcHalt("locked-board")).rejects.toThrow(/read-only/)
    await expect(manager.delegate("locked-board", { tasks: [{ title: "New", goal: "Do it" }] })).rejects.toThrow(
      /read-only/,
    )
  })

  it("rejects mutating actions on a board this process archived", async () => {
    const { manager } = await setup()
    await manager.delegate(LEAD, { tasks: [{ title: "Archive me", goal: "Do it", review: "none" }] })
    await manager.leadGone(LEAD)

    const summary = (await manager.boards()).find((board) => board.id === LEAD)
    expect(summary).toMatchObject({ status: "archived", readOnly: true })
    await expect(manager.halt(LEAD, { reason: "late" })).rejects.toThrow(/archived and read-only/)
    await expect(manager.answer(LEAD, { task: "T-1", answer: "late" })).rejects.toThrow(/archived and read-only/)
    await expect(manager.rpcSetPreset(LEAD, "strict")).rejects.toThrow(/archived and read-only/)
  })

  it("does not let a corrupt snapshot break discovery of other boards", async () => {
    const { root, manager } = await setup({
      prepare: async (root) => {
        const corrupt = join(root, ".agentkaban", "boards", "corrupt-board")
        await mkdir(corrupt, { recursive: true })
        await writeFile(join(corrupt, "snapshot.json"), "{ not json", "utf8")
        await writeBoardSnapshot(
          root,
          snapshotBoard("archived-board", root, { status: "archived", archived_at: 3_000 }),
        )
      },
    })

    const summaries = await manager.boards(root)
    expect(summaries.map((board) => board.id)).toContain("archived-board")
    expect(summaries.some((board) => board.id === "corrupt-board")).toBe(false)
    await expect(manager.boardView("corrupt-board")).rejects.toThrow(/no AgentKaban board/)
  })
})
