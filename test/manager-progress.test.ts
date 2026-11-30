import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { KabanManager } from "../src/engine/manager"
import { createVerifierRunner } from "../src/engine/verifier"
import type { AgentCatalog, AgentDescriptor, SessionHost } from "../src/core/ports"

const LEAD = "lead-session"

class FakeSessions implements SessionHost {
  readonly created: {
    id: string
    title: string
    agent: string
    directory: string
    parentID?: string
    model?: { providerID: string; id: string; variant?: string }
  }[] = []
  readonly prompts: { sessionID: string; text: string }[] = []
  readonly live = new Set<string>()
  private counter = 0

  async create(input: {
    title: string
    agent: string
    directory: string
    parentID?: string
    model?: { providerID: string; id: string; variant?: string }
  }): Promise<{ id: string }> {
    this.counter += 1
    const id = "ses-" + this.counter
    this.created.push({ ...input, id })
    this.live.add(id)
    return { id }
  }
  async model(): Promise<{ providerID: string; id: string; variant?: string }> {
    return { providerID: "opencode", id: "deepseek-v4.1-flash" }
  }
  async prompt(input: { sessionID: string; text: string }): Promise<void> {
    this.prompts.push({ ...input })
  }
  async synthetic(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async remove(input: { sessionID: string }): Promise<void> {
    this.live.delete(input.sessionID)
  }
  async exists(sessionID: string): Promise<boolean> {
    return this.live.has(sessionID)
  }
}

class FakeAgents implements AgentCatalog {
  readonly agents: AgentDescriptor[] = [
    { id: "general", name: "General", description: "General-purpose worker.", mode: "subagent", hidden: false },
    { id: "build", name: "Build", description: "The default agent.", mode: "primary", hidden: false },
  ]
  async list(): Promise<AgentDescriptor[]> {
    return this.agents
  }
}

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }).catch(() => undefined)
})

async function waitFor(predicate: () => boolean, timeout = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("timed out waiting for condition")
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "agentkaban-progress-"))
  roots.push(root)
  const sessions = new FakeSessions()
  const agents = new FakeAgents()
  const manager = new KabanManager({
    directory: root,
    sessions,
    agents,
    verifier: createVerifierRunner(),
  })
  await manager.start()
  return { root, manager, sessions, agents }
}

const words = (count: number): string => Array.from({ length: count }, (_, index) => "w" + (index + 1)).join(" ")

describe("manager agent catalog and progress", () => {
  it("resolves an agent name, exposes the catalog and persists live progress", async () => {
    const { manager, sessions } = await setup()

    const delegated = await manager.delegate(LEAD, {
      tasks: [
        {
          title: "Implement parser",
          description: "Add the parser slice.",
          goal: "Implement and test the parser.",
          agent: "General",
          review: "none",
        },
      ],
    })
    expect(delegated.tasks[0].agent).toBe("general")
    await waitFor(() => sessions.prompts.length === 1)
    expect(sessions.created[0].model).toEqual({ providerID: "opencode", id: "deepseek-v4.1-flash" })

    const board = await manager.boardView(LEAD)
    expect(board.tasks[0].description).toBe("Add the parser slice.")
    expect(board.agents.map((agent) => agent.id)).toEqual(["general", "build"])

    const catalog = await manager.agents(LEAD, {})
    expect(catalog.agents.map((agent) => agent.id)).toEqual(["build", "general"])
    expect(catalog.text).toContain("general")
    expect(catalog.text).toContain("1 (1 running)")

    const worker = sessions.created[0].id
    const saved = await manager.progress(worker, {
      summary: "Writing the parser",
      step: "running tests",
      percent: 45,
    })
    expect(saved.ok).toBe(true)
    const task = (await manager.boardView(LEAD)).tasks[0]
    expect(task.progress).toMatchObject({
      summary: "Writing the parser",
      step: "running tests",
      percent: 45,
    })
    expect(task.lease).toBeDefined()

    const status = await manager.status(LEAD, {})
    expect(status.rows[0].agent).toBe("general")
    expect(status.rows[0].agent_name).toBe("General")
    expect(status.rows[0].detail).toContain("Writing the parser")
    expect(status.rows[0].progress).toContain("45%")

    const awaited = await manager.await(LEAD, { wait_for: "any", tasks: ["T-1"], timeout_s: 1 })
    expect(awaited.items[0].agent).toBe("general")
    expect(awaited.items[0].progress).toContain("Writing the parser")
  })

  it("rejects unknown explicit agents with the available ids", async () => {
    const { manager } = await setup()
    await expect(
      manager.delegate(LEAD, {
        tasks: [{ title: "Bad agent", goal: "Do it", agent: "nope", review: "none" }],
      }),
    ).rejects.toThrow(/unknown agent "nope"; available: build, general/)
  })

  it("rejects long progress and out-of-range percentages", async () => {
    const { manager, sessions } = await setup()
    await manager.delegate(LEAD, {
      tasks: [{ title: "Progress", goal: "Do it", review: "none" }],
    })
    await waitFor(() => sessions.prompts.length === 1)
    const worker = sessions.created[0].id

    await expect(manager.progress(worker, { summary: words(81) })).rejects.toThrow(/summary/)
    await expect(manager.progress(worker, { summary: "Working", percent: 101 })).rejects.toThrow(/percent/)
    await expect(manager.progress(worker, { summary: "Working", percent: 4.5 })).rejects.toThrow(/percent/)
  })
})
