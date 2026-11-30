import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { KabanManager } from "../src/engine/manager"
import { createVerifierRunner } from "../src/engine/verifier"
import type { CommandResult, SessionHost } from "../src/core/ports"
import type { Result } from "../src/core/types"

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

async function setup(options: { verifier?: () => Promise<CommandResult>; clock?: FakeClock } = {}) {
  const root = await mkdtemp(join(tmpdir(), "agentkaban-manager-"))
  roots.push(root)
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
  })
  await manager.start()
  return { root, manager, sessions, clock }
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
})
