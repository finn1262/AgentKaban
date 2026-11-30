import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { AgentKabanRpc } from "../src/rpc"

/**
 * The plugin entry imports src/store/board-store.ts, src/tools/lead.ts and
 * src/tools/worker.ts from parallel workstreams. A missing file cannot be
 * mocked for a static import, so the suite is skipped until those land and the
 * entry is imported dynamically once they exist.
 */
const sourceRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "src")
const pluginReady = ["store/board-store.ts", "tools/lead.ts", "tools/worker.ts"].every((file) =>
  existsSync(join(sourceRoot, file)),
)

const managerState = vi.hoisted(() => {
  const instances: any[] = []
  class FakeManager {
    options: any
    start = vi.fn(async () => undefined)
    dispose = vi.fn(async () => undefined)
    identity = vi.fn((sessionID: string) => ({ role: "none", sessionID }))
    leadGone = vi.fn(async (_sessionID: string) => undefined)
    sessionIdle = vi.fn(async (_sessionID: string) => undefined)
    compactionDigest = vi.fn(async (_sessionID: string): Promise<string | undefined> => undefined)
    onChanged = vi.fn((_listener: (boardID: string, kind: string) => void) => () => undefined)

    constructor(options: any) {
      this.options = options
      instances.push(this)
    }
  }
  return { instances, FakeManager }
})

const toolMocks = vi.hoisted(() => ({
  lead: vi.fn(async (_ctx: unknown, _manager: unknown) => ({ dispose: async () => undefined })),
  worker: vi.fn(async (_ctx: unknown, _manager: unknown) => ({ dispose: async () => undefined })),
}))

vi.mock("../src/engine/manager", () => ({ KabanManager: managerState.FakeManager }))
vi.mock("../src/tools/lead", () => ({ registerLeadTools: toolMocks.lead }))
vi.mock("../src/tools/worker", () => ({ registerWorkerTools: toolMocks.worker }))

let plugin: (typeof import("../src/plugin/index"))["default"]

interface FakeOptions {
  projectID?: string | null
  sessionDirectory?: string
  sessionGetError?: unknown
  events?: unknown[]
  gated?: boolean
}

function fakeContext(options: FakeOptions = {}) {
  const hooks = new Map<string, (input: any) => Promise<void>>()
  const hook = vi.fn(async (name: string, callback: (input: any) => Promise<void>) => {
    hooks.set(name, callback)
    return { dispose: vi.fn(async () => undefined) }
  })
  const emit = vi.fn(async (..._args: unknown[]) => undefined)
  const dispose = vi.fn(async () => undefined)
  const register = vi.fn(async (definition: unknown, handlers: unknown) => ({
    definition,
    handlers,
    events: { emit },
    dispose,
  }))
  const sessionGet = vi.fn(async (input: { sessionID: string }) => {
    if (options.sessionGetError) throw options.sessionGetError
    return {
      id: input.sessionID,
      location: { directory: options.sessionDirectory ?? "C:\\session-project" },
    }
  })
  const signalRef: { signal?: AbortSignal } = {}
  let releaseEvents: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    releaseEvents = resolve
  })
  const subscribe = vi.fn((subscribeOptions?: { signal?: AbortSignal; types?: readonly string[] }) => {
    signalRef.signal = subscribeOptions?.signal
    const events = options.events ?? []
    return (async function* () {
      if (options.gated) await gate
      for (const event of events) yield event
      const signal = subscribeOptions?.signal
      if (!signal || signal.aborted) return
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true })
        if (signal.aborted) resolve()
      })
    })()
  })
  const location: Record<string, unknown> = { directory: "C:\\plugin-project" }
  if (options.projectID !== null) {
    location.project = { id: options.projectID ?? "prj_test" }
  }
  const ctx = {
    location,
    rpc: { register },
    tool: { transform: vi.fn(async () => ({ dispose: vi.fn(async () => undefined) })) },
    session: { hook, get: sessionGet },
    event: { subscribe },
    // tolerate the agent catalog wired in as manager.options.agents
    agent: { list: vi.fn(async () => ({ data: [] })) },
  } as unknown as Plugin.Context
  return { ctx, hooks, register, emit, dispose, subscribe, sessionGet, signalRef, releaseEvents }
}

const cleanups: Array<() => Promise<void> | void> = []

async function start(options: FakeOptions = {}) {
  const fake = fakeContext(options)
  const cleanup = await plugin.setup(fake.ctx)
  if (!cleanup) throw new Error("plugin setup returned no cleanup")
  cleanups.push(cleanup)
  const manager = managerState.instances[managerState.instances.length - 1]
  return { ...fake, cleanup, manager }
}

beforeEach(() => {
  managerState.instances.length = 0
  toolMocks.lead.mockClear()
  toolMocks.worker.mockClear()
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.clearAllMocks()
})

const describePlugin = pluginReady ? describe : describe.skip

describePlugin("agentkaban plugin entry", () => {
  beforeAll(async () => {
    plugin = (await import("../src/plugin/index")).default
  })

  it("has the agentkaban id and wires the manager, RPC and tools in order", async () => {
    const { ctx, register, manager } = await start({ projectID: "prj_1" })

    expect(plugin.id).toBe("agentkaban")
    expect(manager.options.directory).toBe("C:\\plugin-project")
    expect(manager.options.sessions).toBeDefined()
    expect(manager.options.worktrees).toBeDefined()
    expect(manager.options.verifier).toBeDefined()
    expect(manager.options.agents).toBeDefined()
    expect(typeof manager.options.resolveDirectory).toBe("function")
    expect(manager.start).toHaveBeenCalledTimes(1)
    expect(register).toHaveBeenCalledWith(AgentKabanRpc, expect.any(Object))
    expect(manager.start.mock.invocationCallOrder[0]).toBeLessThan(register.mock.invocationCallOrder[0])
    expect(register.mock.invocationCallOrder[0]).toBeLessThan(
      toolMocks.lead.mock.invocationCallOrder[0],
    )
    expect(toolMocks.lead).toHaveBeenCalledWith(ctx, manager)
    expect(toolMocks.worker).toHaveBeenCalledWith(ctx, manager)
    expect(toolMocks.lead.mock.invocationCallOrder[0]).toBeLessThan(
      toolMocks.worker.mock.invocationCallOrder[0],
    )
  })

  it("leaves worktrees undefined when the host has no project id", async () => {
    const { manager } = await start({ projectID: null })

    expect(manager.options.worktrees).toBeUndefined()
  })

  it("resolves the lead directory from session info, then falls back to the location", async () => {
    const { manager, sessionGet } = await start({ sessionDirectory: "C:\\session-dir" })
    const resolve = manager.options.resolveDirectory as (sessionID: string) => Promise<string | undefined>

    await expect(resolve("ses_lead")).resolves.toBe("C:\\session-dir")
    expect(sessionGet).toHaveBeenCalledWith({ sessionID: "ses_lead" })

    sessionGet.mockRejectedValueOnce(new Error("session is gone"))
    await expect(resolve("ses_gone")).resolves.toBe("C:\\plugin-project")
  })

  it("hooks experimental.idle into manager.sessionIdle", async () => {
    const { hooks, manager } = await start()
    const idle = hooks.get("experimental.idle")

    expect(idle).toBeDefined()
    await idle!({ sessionID: "ses_worker", background: [] })
    expect(manager.sessionIdle).toHaveBeenCalledWith("ses_worker")
  })

  it("appends a text system part for compaction and never replaces the result", async () => {
    const { hooks, manager } = await start()
    const compaction = hooks.get("compaction")
    expect(compaction).toBeDefined()

    manager.compactionDigest.mockResolvedValueOnce("board digest: 1 running, 0 waiting")
    const input = {
      sessionID: "ses_lead",
      system: [{ type: "text", text: "existing instructions" }],
      result: undefined,
    }
    await compaction!(input)

    expect(manager.compactionDigest).toHaveBeenCalledWith("ses_lead")
    expect(input.system).toHaveLength(2)
    expect(input.system[1]).toMatchObject({ type: "text" })
    expect(input.system[1].text).toContain("board digest: 1 running, 0 waiting")
    expect(input.result).toBeUndefined()

    manager.compactionDigest.mockResolvedValueOnce(undefined)
    const untouched = { sessionID: "ses_none", system: [] as Array<{ type: string; text: string }> }
    await compaction!(untouched)
    expect(untouched.system).toEqual([])
  })

  it("handles deleted lead sessions and wakes idle reconciliation for workers and failures", async () => {
    const { manager, releaseEvents } = await start({
      gated: true,
      events: [
        { type: "session.deleted", data: { sessionID: "ses_lead" } },
        { type: "session.deleted", data: { sessionID: "ses_worker" } },
        { type: "session.execution.failed", data: { sessionID: "ses_failed" } },
      ],
    })
    manager.identity.mockImplementation((sessionID: string) => {
      if (sessionID === "ses_lead") return { role: "lead", sessionID, boardID: sessionID }
      if (sessionID === "ses_worker") {
        return { role: "worker", sessionID, boardID: "ses_lead", taskID: "T-1" }
      }
      return { role: "none", sessionID }
    })

    releaseEvents()
    await vi.waitFor(() => expect(manager.leadGone).toHaveBeenCalledWith("ses_lead"))
    expect(manager.leadGone).toHaveBeenCalledTimes(1)
    expect(manager.sessionIdle).toHaveBeenCalledWith("ses_worker")
    expect(manager.sessionIdle).toHaveBeenCalledWith("ses_failed")
  })

  it("disposes RPC, aborts the event subscription and disposes the manager", async () => {
    const { cleanup, dispose, manager, signalRef } = await start()

    await cleanup()

    expect(dispose).toHaveBeenCalledTimes(1)
    expect(manager.dispose).toHaveBeenCalledTimes(1)
    expect(signalRef.signal?.aborted).toBe(true)
  })
})