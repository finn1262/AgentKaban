import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import type { KabanManagerApi } from "../src/engine/manager-types"
import { WORKER_TOOL_NAMES, toolSchemas } from "../src/tools/schemas"
import type { DoneInput } from "../src/tools/schemas"
import { registerWorkerTools } from "../src/tools/worker"

type ToolResult = { content: string; isError?: boolean }
type ToolContext = { sessionID?: unknown }

interface CapturedTool {
  name: string
  description: string
  input: unknown
  execute: (input: unknown, context: ToolContext) => Promise<ToolResult>
}

interface Registration {
  ctx: Plugin.Context
  batches: CapturedTool[][]
}

function makeHost(): Registration {
  const batches: CapturedTool[][] = []
  const transform = async (callback: (editor: { add: (tool: CapturedTool) => void }) => void) => {
    const batch: CapturedTool[] = []
    callback({ add: (tool) => batch.push(tool) })
    batches.push(batch)
    return { dispose: async () => {} }
  }
  return { ctx: { tool: { transform } } as unknown as Plugin.Context, batches }
}

interface Call {
  method: string
  sessionID: string
  input: unknown
}

type Override = (sessionID: string, input: unknown) => unknown
type Overrides = Record<string, Override | undefined>

const WORKER_METHODS = ["note", "progress", "done", "ask", "block"] as const

function makeWorkerManager(overrides: Overrides = {}) {
  const calls: Call[] = []
  const manager: Record<string, (sessionID: string, input: unknown) => Promise<unknown>> = {}
  for (const method of WORKER_METHODS) {
    manager[method] = async (sessionID, input) => {
      calls.push({ method, sessionID, input })
      const override = overrides[method]
      if (override) return override(sessionID, input)
      return { ok: true, text: method + " ok", task: { id: "T-1" } }
    }
  }
  return { manager: manager as unknown as KabanManagerApi, calls }
}

const RESULT: DoneInput["result"] = {
  digest: "Added the tools.",
  summary: "Implemented lead and worker tool registration with tests.",
  changes: [{ path: "src/tools/lead.ts", op: "add" }],
  artifacts: ["artifacts/reports/tools.md"],
  verification: [{ check: "npx vitest run", ok: true }],
  assumptions: [],
  followups: [{ title: "Wire the plugin entry", why: "Tools need registration." }],
}

interface WorkerCase {
  name: string
  method: string
  input: Record<string, unknown>
}

const CASES: WorkerCase[] = [
  { name: "kaban_note", method: "note", input: { text: "made progress", finding: true } },
  { name: "kaban_progress", method: "progress", input: { summary: "implementing", step: "tests", percent: 50 } },
  { name: "kaban_done", method: "done", input: { result: RESULT } },
  { name: "kaban_ask", method: "ask", input: { question: "Which path?", options: ["a", "b"] } },
  { name: "kaban_block", method: "block", input: { reason: "API is unavailable" } },
]

const findTool = (batch: CapturedTool[], name: string): CapturedTool => {
  const found = batch.find((entry) => entry.name === name)
  if (!found) throw new Error("tool not registered: " + name)
  return found
}

const sentenceCount = (text: string): number => (text.match(/[.!?](?=\s|$)/g) ?? []).length

async function setup(overrides: Overrides = {}) {
  const host = makeHost()
  const fake = makeWorkerManager(overrides)
  const registration = await registerWorkerTools(host.ctx, fake.manager)
  return { host, fake, registration, tools: host.batches[0] }
}

describe("worker tool registration", () => {
  it("registers exactly the five worker tools in contract order", async () => {
    const { registration, host, tools } = await setup()

    expect(registration).toBeDefined()
    expect(host.batches).toHaveLength(1)
    expect(tools).toHaveLength(5)
    expect(tools.map((entry) => entry.name)).toEqual([...WORKER_TOOL_NAMES])
  })

  it("uses the shared schema object for every tool", async () => {
    const { tools } = await setup()
    for (const entry of tools) {
      expect(entry.input, entry.name).toBe(toolSchemas[entry.name as keyof typeof toolSchemas])
    }
  })

  it("ships token-tight descriptions of one to three sentences", async () => {
    const { tools } = await setup()
    for (const entry of tools) {
      expect(entry.description, entry.name).not.toContain("\n")
      expect(entry.description.length, entry.name).toBeGreaterThan(40)
      expect(entry.description.length, entry.name).toBeLessThan(320)
      expect(sentenceCount(entry.description), entry.name).toBeGreaterThanOrEqual(1)
      expect(sentenceCount(entry.description), entry.name).toBeLessThanOrEqual(3)
    }
    expect(findTool(tools, "kaban_done").description).toContain("terminal")
    expect(findTool(tools, "kaban_ask").description).toContain("terminal")
    expect(findTool(tools, "kaban_block").description).toContain("terminal")
  })
})

describe("worker tool execution", () => {
  for (const testCase of CASES) {
    it(testCase.name + " takes the session from context and passes input unchanged", async () => {
      const { fake, tools } = await setup()
      const tool = findTool(tools, testCase.name)
      const input = { ...testCase.input, sessionID: "ses-injected" }

      const result = await tool.execute(input, { sessionID: "ses-worker" })

      expect(result).toEqual({ content: testCase.method + " ok" })
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0].method).toBe(testCase.method)
      expect(fake.calls[0].sessionID).toBe("ses-worker")
      expect(fake.calls[0].input).toBe(input)
    })

    it(testCase.name + " turns a thrown manager error into ERROR text with a hint", async () => {
      const { tools } = await setup({
        [testCase.method]: () => {
          throw new Error("boom-" + testCase.method)
        },
      })
      const tool = findTool(tools, testCase.name)

      const result = await tool.execute(testCase.input, { sessionID: "ses-worker" })

      expect(result.isError).toBe(true)
      expect(result.content.startsWith("ERROR: ")).toBe(true)
      expect(result.content).toContain(testCase.name)
      expect(result.content).toContain("(worker tool)")
      expect(result.content).toContain("boom-" + testCase.method)
      expect(result.content).toContain("\nnext: ")
    })
  }

  it("passes the kaban_done result through to the manager and returns its text", async () => {
    const { fake, tools } = await setup()
    const tool = findTool(tools, "kaban_done")
    const input: DoneInput = { result: RESULT, idempotency_key: "done-1" }

    const result = await tool.execute(input, { sessionID: "ses-worker" })

    expect(result).toEqual({ content: "done ok" })
    expect(fake.calls[0].input).toBe(input)
    const passed = fake.calls[0].input as DoneInput
    expect(passed.result).toBe(RESULT)
    expect(passed.result.changes[0]).toEqual({ path: "src/tools/lead.ts", op: "add" })
    expect(passed.result.digest).toBe("Added the tools.")
  })

  it("translates a lease error into a message naming the tool and the worker role", async () => {
    const { tools } = await setup({
      done: () => {
        throw new Error("session ses-2 does not hold the lease for T-1")
      },
    })
    const tool = findTool(tools, "kaban_done")

    const result = await tool.execute({ result: RESULT }, { sessionID: "ses-2" })

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_done")
    expect(result.content).toContain("worker tool")
    expect(result.content).toContain("does not hold the lease")
    expect(result.content).toMatch(/Worker tools run only in a session that holds a task lease/i)
    expect(result.content).toContain("\nnext: ")
  })

  it("renders an ok:false action as an error with the manager text", async () => {
    const { tools } = await setup({
      block: () => ({ ok: false, text: "task is already blocked" }),
    })
    const tool = findTool(tools, "kaban_block")

    const result = await tool.execute({ reason: "API down" }, { sessionID: "ses-worker" })

    expect(result.isError).toBe(true)
    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_block")
    expect(result.content).toContain("task is already blocked")
    expect(result.content).toContain("next: ")
  })

  it("reports a missing manager method as ERROR with the tool hint", async () => {
    const host = makeHost()
    await registerWorkerTools(host.ctx, {} as KabanManagerApi)
    const tool = findTool(host.batches[0], "kaban_note")

    const result = await tool.execute({ text: "progress" }, { sessionID: "ses-worker" })

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_note")
    expect(result.content).toContain("next: kaban_note only applies to the task leased to this session.")
  })

  it("rejects a missing context session before calling the manager", async () => {
    const { fake, tools } = await setup()
    const tool = findTool(tools, "kaban_note")

    const result = await tool.execute({ text: "progress" }, {})

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("missing session id")
    expect(fake.calls).toHaveLength(0)
  })

  it("keeps registrations isolated when two managers register separately", async () => {
    const hostA = makeHost()
    const fakeA = makeWorkerManager()
    await registerWorkerTools(hostA.ctx, fakeA.manager)

    const hostB = makeHost()
    const fakeB = makeWorkerManager({ note: () => ({ ok: true, text: "B noted" }) })
    await registerWorkerTools(hostB.ctx, fakeB.manager)

    expect(hostA.batches).toHaveLength(1)
    expect(hostB.batches).toHaveLength(1)
    expect(hostA.batches[0]).toHaveLength(5)
    expect(hostB.batches[0]).toHaveLength(5)
    expect(hostA.batches[0]).not.toBe(hostB.batches[0])

    const resultA = await findTool(hostA.batches[0], "kaban_note").execute(
      { text: "progress" },
      { sessionID: "ses-a" },
    )
    const resultB = await findTool(hostB.batches[0], "kaban_note").execute(
      { text: "progress" },
      { sessionID: "ses-b" },
    )

    expect(resultA.content).toBe("note ok")
    expect(resultB.content).toBe("B noted")
    expect(fakeA.calls).toHaveLength(1)
    expect(fakeB.calls).toHaveLength(1)
    expect(fakeA.calls[0].sessionID).toBe("ses-a")
    expect(fakeB.calls[0].sessionID).toBe("ses-b")
  })
})
