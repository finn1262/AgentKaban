import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"
import type { KabanManagerApi } from "../src/engine/manager-types"
import { LEAD_TOOL_NAMES, toolSchemas } from "../src/tools/schemas"
import { registerLeadTools } from "../src/tools/lead"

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

const LEAD_METHODS = [
  "delegate",
  "agents",
  "await",
  "status",
  "get",
  "answer",
  "amend",
  "message",
  "retry",
  "cancel",
  "halt",
] as const

const LEAD_ACTIONS = new Set(["answer", "amend", "message", "retry", "cancel", "halt"])

function makeLeadManager(overrides: Overrides = {}) {
  const calls: Call[] = []
  const manager: Record<string, (sessionID: string, input: unknown) => Promise<unknown>> = {}
  for (const method of LEAD_METHODS) {
    manager[method] = async (sessionID, input) => {
      calls.push({ method, sessionID, input })
      const override = overrides[method]
      if (override) return override(sessionID, input)
      return LEAD_ACTIONS.has(method)
        ? { ok: true, text: method + " ok", task: { id: "T-1" } }
        : { text: method + " ok" }
    }
  }
  return { manager: manager as unknown as KabanManagerApi, calls }
}

interface LeadCase {
  name: string
  method: string
  input: Record<string, unknown>
}

const CASES: LeadCase[] = [
  { name: "kaban_delegate", method: "delegate", input: { tasks: [{ title: "A", goal: "B" }] } },
  { name: "kaban_agents", method: "agents", input: {} },
  { name: "kaban_await", method: "await", input: { wait_for: "any" } },
  { name: "kaban_status", method: "status", input: {} },
  { name: "kaban_get", method: "get", input: { task: "T-1" } },
  { name: "kaban_answer", method: "answer", input: { task: "T-1", answer: "yes" } },
  { name: "kaban_amend", method: "amend", input: { task: "T-1", patch: { title: "B" } } },
  { name: "kaban_message", method: "message", input: { task: "T-1", text: "go" } },
  { name: "kaban_retry", method: "retry", input: { task: "T-1" } },
  { name: "kaban_cancel", method: "cancel", input: { task: "T-1" } },
  { name: "kaban_halt", method: "halt", input: { reason: "stop" } },
]

const findTool = (batch: CapturedTool[], name: string): CapturedTool => {
  const found = batch.find((entry) => entry.name === name)
  if (!found) throw new Error("tool not registered: " + name)
  return found
}

const sentenceCount = (text: string): number => (text.match(/[.!?](?=\s|$)/g) ?? []).length

async function setup(overrides: Overrides = {}) {
  const host = makeHost()
  const fake = makeLeadManager(overrides)
  const registration = await registerLeadTools(host.ctx, fake.manager)
  return { host, fake, registration, tools: host.batches[0] }
}

describe("lead tool registration", () => {
  it("registers exactly the eleven lead tools in contract order", async () => {
    const { registration, host, tools } = await setup()

    expect(registration).toBeDefined()
    expect(host.batches).toHaveLength(1)
    expect(tools).toHaveLength(11)
    expect(tools.map((entry) => entry.name)).toEqual([...LEAD_TOOL_NAMES])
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
    expect(findTool(tools, "kaban_delegate").description).toContain("DAG")
    expect(findTool(tools, "kaban_await").description.toLowerCase()).toContain("polling")
    expect(findTool(tools, "kaban_get").description).toContain("digests")
  })
})

describe("lead tool execution", () => {
  for (const testCase of CASES) {
    it(testCase.name + " takes the session from context and passes input unchanged", async () => {
      const { fake, tools } = await setup()
      const tool = findTool(tools, testCase.name)
      const input = { ...testCase.input, sessionID: "ses-injected" }

      const result = await tool.execute(input, { sessionID: "ses-context" })

      expect(result).toEqual({ content: testCase.method + " ok" })
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0].method).toBe(testCase.method)
      expect(fake.calls[0].sessionID).toBe("ses-context")
      expect(fake.calls[0].input).toBe(input)
    })

    it(testCase.name + " turns a thrown manager error into ERROR text with a hint", async () => {
      const { tools } = await setup({
        [testCase.method]: () => {
          throw new Error("boom-" + testCase.method)
        },
      })
      const tool = findTool(tools, testCase.name)

      const result = await tool.execute(testCase.input, { sessionID: "ses-context" })

      expect(result.isError).toBe(true)
      expect(result.content.startsWith("ERROR: ")).toBe(true)
      expect(result.content).toContain(testCase.name)
      expect(result.content).toContain("(lead tool)")
      expect(result.content).toContain("boom-" + testCase.method)
      expect(result.content).toContain("\nnext: ")
    })
  }

  it("translates a role error into a message naming the tool and the lead role", async () => {
    const { tools } = await setup({
      delegate: () => {
        throw new Error("session ses-1 is not the lead for this board")
      },
    })
    const tool = findTool(tools, "kaban_delegate")

    const result = await tool.execute({ tasks: [{ title: "A", goal: "B" }] }, { sessionID: "ses-1" })

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_delegate")
    expect(result.content).toContain("lead tool")
    expect(result.content).toContain("not the lead")
    expect(result.content).toMatch(/Lead tools run only in the lead session/i)
    expect(result.content).toContain("\nnext: ")
  })

  it("renders an ok:false action as an error with the manager text", async () => {
    const { tools } = await setup({
      halt: () => ({ ok: false, text: "board is already paused" }),
    })
    const tool = findTool(tools, "kaban_halt")

    const result = await tool.execute({ reason: "stop" }, { sessionID: "ses-context" })

    expect(result.isError).toBe(true)
    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_halt")
    expect(result.content).toContain("board is already paused")
    expect(result.content).toContain("next: Call kaban_status to inspect the paused board.")
  })

  it("reports a missing manager method as ERROR with the tool hint", async () => {
    const host = makeHost()
    await registerLeadTools(host.ctx, {} as KabanManagerApi)
    const tool = findTool(host.batches[0], "kaban_halt")

    const result = await tool.execute({ reason: "stop" }, { sessionID: "ses-context" })

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("kaban_halt")
    expect(result.content).toContain("next: Call kaban_status to inspect the paused board.")
  })

  it("rejects a missing context session before calling the manager", async () => {
    const { fake, tools } = await setup()
    const tool = findTool(tools, "kaban_status")

    const result = await tool.execute({}, {})

    expect(result.content.startsWith("ERROR: ")).toBe(true)
    expect(result.content).toContain("missing session id")
    expect(result.content).toContain("next: ")
    expect(fake.calls).toHaveLength(0)
  })

  it("keeps registrations isolated when two managers register separately", async () => {
    const hostA = makeHost()
    const fakeA = makeLeadManager()
    await registerLeadTools(hostA.ctx, fakeA.manager)

    const hostB = makeHost()
    const fakeB = makeLeadManager({ halt: () => ({ ok: true, text: "B halted" }) })
    await registerLeadTools(hostB.ctx, fakeB.manager)

    expect(hostA.batches).toHaveLength(1)
    expect(hostB.batches).toHaveLength(1)
    expect(hostA.batches[0]).toHaveLength(11)
    expect(hostB.batches[0]).toHaveLength(11)
    expect(hostA.batches[0]).not.toBe(hostB.batches[0])

    const resultA = await findTool(hostA.batches[0], "kaban_halt").execute(
      { reason: "stop" },
      { sessionID: "ses-a" },
    )
    const resultB = await findTool(hostB.batches[0], "kaban_halt").execute(
      { reason: "stop" },
      { sessionID: "ses-b" },
    )

    expect(resultA.content).toBe("halt ok")
    expect(resultB.content).toBe("B halted")
    expect(fakeA.calls).toHaveLength(1)
    expect(fakeB.calls).toHaveLength(1)
    expect(fakeA.calls[0].sessionID).toBe("ses-a")
    expect(fakeB.calls[0].sessionID).toBe("ses-b")
  })
})
