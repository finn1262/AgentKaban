import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { OpenKabanEngine } from "../src/server/engine"

let directory = ""
let engine: OpenKabanEngine
let created = 0
let prompts: { sessionID: string; text: string }[] = []
let extra: string[] = []
let sessionLocations: Record<string, string> = {}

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
        cost: 0,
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
  engine = new OpenKabanEngine(fakeContext() as never, async () => undefined)
})

afterEach(async () => {
  engine.dispose()
  await rm(directory, { recursive: true, force: true })
  for (const path of extra) await rm(path, { recursive: true, force: true })
  extra = []
})

const tick = () => (engine as unknown as { tick(): Promise<void> }).tick()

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
})
