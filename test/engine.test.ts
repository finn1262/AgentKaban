import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { OpenKabanEngine } from "../src/server/engine"
import { BoardStore } from "../src/core/store"

let directory = ""
let engine: OpenKabanEngine
let created = 0
let prompts: { sessionID: string; text: string }[] = []
let extra: string[] = []
let sessionLocations: Record<string, string> = {}
let sessionCosts: Record<string, number> = {}

function fakeContext() {
  return {
    location: { directory, project: { id: "p", directory, canonical: directory } },
    app: { name: "opencode", version: "2.4.3", channel: "prod" },
    options: {},
    session: {
      create: async (input: { title?: string }) => {
        created += 1
        return { id: "ses_" + created + "_" + (input.title ?? "").slice(0, 8) }
      },
      prompt: async (input: { sessionID: string; text: string }) => {
        prompts.push({ sessionID: input.sessionID, text: input.text })
        return {}
      },
      get: async (input: { sessionID: string }) => ({
        cost: sessionCosts[input.sessionID] ?? 0,
        location: sessionLocations[input.sessionID]
          ? { project: { canonical: sessionLocations[input.sessionID] } }
          : { directory },
      }),
    },
    event: {
      subscribe: async function* () {
        await new Promise(() => undefined)
      },
    },
  } as never
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "openkaban-engine-"))
  created = 0
  prompts = []
  sessionLocations = {}
  sessionCosts = {}
  engine = new OpenKabanEngine(fakeContext() as never, async () => undefined)
})

afterEach(async () => {
  engine.dispose()
  await rm(directory, { recursive: true, force: true })
  for (const path of extra) await rm(path, { recursive: true, force: true })
  extra = []
})

const tick = () => (engine as unknown as { tick(): Promise<void> }).tick()
const handle = (type: string, sessionID: string) =>
  (engine as unknown as { handleEvent(event: { type: string; data: { sessionID: string } }): Promise<void> }).handleEvent({
    type,
    data: { sessionID },
  })

describe("dispatcher", () => {
  it("claims one non-overlapping task per tick and completes it through a tool", async () => {
    await engine.enable(directory)
    const first = await engine.createFromRpc({ directory, title: "First", touches: ["src/**"] })
    const second = await engine.createFromRpc({ directory, title: "Second", touches: ["src/api/**"] })
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    await engine.moveFromRpc({ directory, id: first.id, status: "ready" })
    await engine.moveFromRpc({ directory, id: second.id, status: "ready" })

    await tick()
    const board = await engine.board(directory)
    const running = board.tasks.filter((task) => task.status === "in_progress")
    expect(running).toHaveLength(1)
    expect(prompts).toHaveLength(1)
    expect(prompts[0].text).toContain("openkaban_complete")

    const leased = running[0]
    const caller = { sessionID: leased.lease!.session, agent: "build" }
    const wrong = { sessionID: "ses_other", agent: "build" }
    await expect(engine.toolUpdate({ id: leased.id, title: "hacked" }, wrong)).rejects.toThrow(/another worker/)

    const done = await engine.toolComplete({ result: "Changed src/api/upload.ts and added tests." }, caller)
    expect(done.status).toMatch(/done|needs_review/)

    const after = await engine.board(directory)
    const finished = after.tasks.find((task) => task.id === leased.id)
    expect(["done", "needs_review"]).toContain(finished?.status)
    expect(prompts.some((prompt) => prompt.text.includes("Changed src/api"))).toBe(false)
  })

  it("answers a worker question and resumes the task", async () => {
    await engine.enable(directory)
    const task = await engine.createFromRpc({ directory, title: "Needs a choice" })
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    let board = await engine.board(directory)
    let running = board.tasks.find((value) => value.status === "in_progress")!
    const caller = { sessionID: running.lease!.session, agent: "build" }
    const asked = await engine.toolAsk(
      { question: "Which database?", options: ["Postgres", "SQLite"], default: "SQLite" },
      caller,
    )
    expect(asked.status).toBe("needs_review")

    await engine.answerFromRpc({ directory, id: task.id, answer: "Postgres" })
    board = await engine.board(directory)
    expect(board.tasks[0].status).toBe("ready")
    expect(board.tasks[0].review?.answer).toBe("Postgres")
  })

  it("aggregates boards across projects", async () => {
    const second = await mkdtemp(join(tmpdir(), "openkaban-engine-two-"))
    extra.push(second)
    await engine.enable(directory)
    await engine.enable(second)
    await engine.createFromRpc({ directory, title: "One" })
    await engine.createFromRpc({ directory: second, title: "Two" })
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    await engine.updateConfigFromRpc({ directory: second, patch: { auto_triage: false } })

    const result = await engine.boardsFromRpc({ directories: [directory, second] })
    expect(result.boards).toHaveLength(2)
    expect(result.boards.flatMap((board) => board.tasks).map((task) => task.title).sort()).toEqual(["One", "Two"])
  })

  it("attaches and detaches files through RPC", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Needs evidence" })
    const source = join(directory, "spec.pdf")
    await writeFile(source, "pdf bytes", "utf8")
    const attached = await engine.attachFromRpc({ directory, id: task.id, path: source })
    expect(attached.attachment.name).toBe("spec.pdf")
    const board = await engine.board(directory)
    expect(board.tasks[0].attachments).toHaveLength(1)
    await engine.detachFromRpc({ directory, id: task.id, path: attached.attachment.path })
    expect((await engine.board(directory)).tasks[0].attachments).toHaveLength(0)
  })

  it("routes agent tools to the calling session's project", async () => {
    const second = await mkdtemp(join(tmpdir(), "openkaban-engine-tools-"))
    extra.push(second)
    await engine.enable(directory)
    await engine.enable(second)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    await engine.updateConfigFromRpc({ directory: second, patch: { auto_triage: false } })
    await engine.createFromRpc({ directory, title: "First project task" })
    await engine.createFromRpc({ directory: second, title: "Second project task" })

    sessionLocations.ses_second = second
    const listed = await engine.toolList({}, { sessionID: "ses_second", agent: "build" })
    expect(listed.map((task) => task.title)).toEqual(["Second project task"])
  })

  it("enforces the creation rate limit for agents", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { max_tasks_per_hour: 1, auto_triage: false } })
    const planner = { sessionID: "ses_planner", agent: "plan" }
    await engine.toolCreate({ title: "One" }, planner)
    await expect(engine.toolCreate({ title: "Two" }, planner)).rejects.toThrow(/rate limit/)
  })

  it("requires a worker lease for terminal tools and the planner role for planning", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Unleased" })
    const worker = { sessionID: "ses_worker", agent: "build" }
    const planner = { sessionID: "ses_planner", agent: "plan" }

    await expect(engine.toolComplete({ id: task.id, result: "done" }, worker)).rejects.toThrow(/not leased/)
    await expect(engine.toolBlock({ id: task.id, reason: "wait" }, worker)).rejects.toThrow(/not leased/)
    await expect(engine.toolAsk({ id: task.id, question: "ok?" }, worker)).rejects.toThrow(/planner/)
    await expect(engine.toolUpdate({ id: task.id, title: "hacked" }, worker)).rejects.toThrow(/planner/)
    await expect(engine.toolComment({ id: task.id, text: "hi" }, worker)).rejects.toThrow(/planner/)
    await expect(engine.toolCreate({ title: "Worker task" }, worker)).rejects.toThrow(/planner/)

    const updated = await engine.toolUpdate({ id: task.id, title: "Planned" }, planner)
    expect(updated.id).toBe(task.id)
    await expect(engine.toolUpdate({ id: task.id, status: "cancelled" }, planner)).rejects.toThrow(/created/)
    const created = await engine.toolCreate({ title: "Planner task" }, planner)
    await expect(engine.toolUpdate({ id: created.id, status: "cancelled" }, planner)).resolves.toMatchObject({
      status: "cancelled",
    })
  })


  it("lets an owning worker update its own task status", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Worker status" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const running = (await engine.board(directory)).tasks[0]
    const caller = { sessionID: running.lease!.session, agent: "build" }
    const blocked = await engine.toolUpdate({ id: task.id, status: "blocked" }, caller)
    expect(blocked.status).toBe("blocked")

    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const next = (await engine.board(directory)).tasks[0]
    const nextCaller = { sessionID: next.lease!.session, agent: "build" }
    const done = await engine.toolUpdate({ id: task.id, status: "done" }, nextCaller)
    expect(done.status).toBe("done")
    expect((await engine.board(directory)).tasks[0].lease).toBeUndefined()
  })

  it("rejects empty terminal payloads and needs_review updates", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Leased" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const running = (await engine.board(directory)).tasks.find((value) => value.id === task.id)!
    const caller = { sessionID: running.lease!.session, agent: "build" }

    await expect(engine.toolComplete({ result: "   " }, caller)).rejects.toThrow(/result/)
    await expect(engine.toolBlock({ reason: "   " }, caller)).rejects.toThrow(/reason/)
    await expect(engine.toolAsk({ question: "   " }, caller)).rejects.toThrow(/question/)
    await expect(engine.toolUpdate({ id: task.id, status: "needs_review" }, caller)).rejects.toThrow(/openkaban_ask/)
    await expect(engine.toolUpdate({ id: task.id, title: "   " }, caller)).rejects.toThrow(/title/)
    await expect(engine.toolUpdate({ id: task.id, body: "" }, caller)).rejects.toThrow(/body/)
    await expect(engine.toolComment({ text: "  " }, caller)).rejects.toThrow(/comment/)
    expect((await engine.board(directory)).tasks[0].status).toBe("in_progress")
  })

  it("keys attempt counters by project directory", async () => {
    const second = await mkdtemp(join(tmpdir(), "openkaban-engine-attempts-"))
    extra.push(second)
    await engine.enable(directory)
    await engine.enable(second)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false, attempt_cap: 3 } })
    await engine.updateConfigFromRpc({ directory: second, patch: { auto_triage: false, attempt_cap: 1 } })
    const first = await engine.createFromRpc({ directory, title: "First project" })
    const other = await engine.createFromRpc({ directory: second, title: "Second project" })
    expect(first.id).toBe("OK-0001")
    expect(other.id).toBe("OK-0001")
    await engine.moveFromRpc({ directory, id: first.id, status: "ready" })
    await engine.moveFromRpc({ directory: second, id: other.id, status: "ready" })

    await tick()
    const firstBoard = await engine.board(directory)
    const secondBoard = await engine.board(second)
    expect(firstBoard.tasks[0].status).toBe("in_progress")
    expect(secondBoard.tasks[0].status).toBe("in_progress")
    expect(secondBoard.tasks[0].review).toBeUndefined()
  })

  it("extends a worker lease on session activity at most once a minute", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false, lease_minutes: 30 } })
    const task = await engine.createFromRpc({ directory, title: "Heartbeat" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const session = (await engine.board(directory)).tasks[0].lease!.session
    const store = new BoardStore(directory)

    await store.update(task.id, undefined, "dispatcher", "dispatcher", (value) => {
      if (value.lease) value.lease.expires = 1
    })
    await handle("session.tool.called", session)
    const extended = (await engine.board(directory)).tasks[0].lease!.expires
    expect(extended).toBeGreaterThan(Date.now() + 20 * 60_000)

    await store.update(task.id, undefined, "dispatcher", "dispatcher", (value) => {
      if (value.lease) value.lease.expires = 1
    })
    await handle("session.tool.called", session)
    expect((await engine.board(directory)).tasks[0].lease!.expires).toBe(1)
  })

  it("does not respawn the planner after it goes idle", async () => {
    await engine.enable(directory)
    await engine.createFromRpc({ directory, title: "Plan me" })
    await tick()
    expect(prompts).toHaveLength(1)
    await handle("session.idle", prompts[0].sessionID)
    await tick()
    expect(prompts).toHaveLength(1)
  })

  it("applies autonomy preset limits when switching to strict", async () => {
    await engine.enable(directory)
    const result = await engine.updateConfigFromRpc({ directory, patch: { autonomy: "strict" } })
    expect(result.config.auto_triage).toBe(false)
    expect(result.config.max_concurrent).toBe(1)
    expect(result.config.attempt_cap).toBe(2)
  })

  it("keeps pause and config changes that race", async () => {
    await engine.enable(directory)
    await Promise.all([
      engine.pauseFromRpc({ directory, paused: true }),
      engine.updateConfigFromRpc({ directory, patch: { max_concurrent: 6 } }),
    ])
    const config = (await engine.configFromRpc(directory)).config
    expect(config.paused).toBe(true)
    expect(config.max_concurrent).toBe(6)
  })

  it("skips automatic planning and rejects manual triage over budget", async () => {
    await engine.enable(directory)
    const date = new Date().toISOString().slice(0, 10)
    await writeFile(
      join(directory, ".openkaban", ".cache", "spend.json"),
      JSON.stringify({ date, usd: 100 }),
      "utf8",
    )
    await engine.createFromRpc({ directory, title: "Plan me" })
    await tick()
    expect(prompts).toHaveLength(0)
    await expect(engine.triageFromRpc(directory)).rejects.toThrow(/daily budget/i)
  })

  it("records only the cost delta for a session", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false, daily_budget_usd: 100 } })
    const task = await engine.createFromRpc({ directory, title: "Costly" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const session = (await engine.board(directory)).tasks[0].lease!.session

    sessionCosts[session] = 0
    await handle("session.tool.called", session)
    sessionCosts[session] = 2.5
    await handle("session.tool.called", session)
    sessionCosts[session] = 4
    await handle("session.tool.called", session)

    const spend = JSON.parse(
      await readFile(join(directory, ".openkaban", ".cache", "spend.json"), "utf8"),
    ) as { usd: number }
    expect(spend.usd).toBeCloseTo(4)
  })


  it("rejects manual start when the daily budget is already spent", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({
      directory,
      patch: { auto_triage: false, daily_budget_usd: 1 },
    })
    const task = await engine.createFromRpc({ directory, title: "Manual start" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    const date = new Date().toISOString().slice(0, 10)
    await writeFile(
      join(directory, ".openkaban", ".cache", "spend.json"),
      JSON.stringify({ date, usd: 2 }),
      "utf8",
    )
    await expect(engine.runFromRpc({ directory, id: task.id })).rejects.toThrow(/daily budget/i)
    expect((await engine.board(directory)).tasks[0].status).toBe("ready")
    expect(prompts).toHaveLength(0)
  })


  it("rejects a review answer with a stale revision", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Stale answer" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const running = (await engine.board(directory)).tasks[0]
    const caller = { sessionID: running.lease!.session, agent: "build" }
    await engine.toolAsk({ question: "Which way?" }, caller)
    const review = (await engine.board(directory)).tasks[0]
    expect(review.status).toBe("needs_review")
    await expect(
      engine.answerFromRpc({ directory, id: task.id, answer: "Left", revision: review.revision - 1 }),
    ).rejects.toThrow(/changed/)
    await engine.answerFromRpc({ directory, id: task.id, answer: "Left", revision: review.revision })
    expect((await engine.board(directory)).tasks[0].status).toBe("ready")
  })

  it("resets attempt history when a finished task is reopened", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({
      directory,
      patch: { auto_triage: false, attempt_cap: 1 },
    })
    const task = await engine.createFromRpc({ directory, title: "Retry after reopen" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()
    const running = (await engine.board(directory)).tasks[0]
    expect(running.status).toBe("in_progress")
    const caller = { sessionID: running.lease!.session, agent: "build" }
    await engine.toolComplete({ result: "done once" }, caller)
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await tick()

    const reopened = (await engine.board(directory)).tasks[0]
    expect(reopened.status).toBe("in_progress")
    expect(reopened.review).toBeUndefined()
    expect(prompts).toHaveLength(2)
  })

  it("uses the state machine for user moves but rejects review and dispatcher moves", async () => {
    await engine.enable(directory)
    await engine.updateConfigFromRpc({ directory, patch: { auto_triage: false } })
    const task = await engine.createFromRpc({ directory, title: "Move" })

    await expect(engine.moveFromRpc({ directory, id: task.id, status: "needs_review" })).rejects.toThrow(/Needs Review/)
    await expect(engine.moveFromRpc({ directory, id: task.id, status: "in_progress" })).rejects.toThrow(/dispatcher/)
    await expect(engine.moveFromRpc({ directory, id: task.id, status: "blocked" })).rejects.toThrow(/cannot move/)
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    await expect(engine.moveFromRpc({ directory, id: task.id, status: "needs_review" })).rejects.toThrow(/Needs Review/)
    await engine.moveFromRpc({ directory, id: task.id, status: "blocked" })
    await engine.moveFromRpc({ directory, id: task.id, status: "done" })
    await engine.moveFromRpc({ directory, id: task.id, status: "ready" })
    expect((await engine.board(directory)).tasks[0].status).toBe("ready")
  })
})
