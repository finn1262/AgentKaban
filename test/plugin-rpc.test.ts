import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"
import { AgentKabanRpc, type BoardSummaryView } from "../src/rpc"
import { registerAgentKabanRpc } from "../src/plugin/rpc"
import type { KabanManagerApi } from "../src/engine/manager-types"

type Handler = (input: unknown, context: CallContext) => Promise<unknown>

function callContext() {
  const error = vi.fn((type: string, message: string, data?: unknown) => ({
    failed: true,
    type,
    message,
    data,
  }))
  return { signal: new AbortController().signal, error }
}
type CallContext = ReturnType<typeof callContext>

const summary: BoardSummaryView = {
  id: "ses_board",
  directory: "C:\\repo",
  project: "repo",
  status: "active" as const,
  preset: "balanced" as const,
  counts: { pending: 0, ready: 1, running: 1, waiting_lead: 0, done: 2, failed: 0, cancelled: 0 },
  running: 1,
  waitingLead: 0,
  pending: 1,
  done: 2,
  failed: 0,
  createdAt: 10,
  updatedAt: 20,
  budget: { tokens: 100, cost_usd: 0.5, tasks: 3 },
  eventCount: 12,
  // The real manager leaves optional keys undefined; the adapter must strip them.
  pausedReason: undefined,
  readOnly: undefined,
  ownerPid: undefined,
}

const task = {
  id: "T-1",
  title: "Implement parser",
  status: "done" as const,
  priority: 1,
  version: 2,
  attempt: 1,
  depends_on: [],
  created_at: 10,
  updated_at: 20,
  session: undefined,
}

function fakeContext(options: { registerError?: unknown } = {}) {
  const captured: { definition?: unknown; handlers?: Record<string, Handler> } = {}
  const emit = vi.fn(async (..._args: unknown[]) => undefined)
  const dispose = vi.fn(async () => undefined)
  const register = vi.fn(async (definition: unknown, handlers: unknown) => {
    if (options.registerError) throw options.registerError
    captured.definition = definition
    captured.handlers = handlers as Record<string, Handler>
    return { events: { emit }, dispose }
  })
  const ctx = { rpc: { register } } as unknown as Plugin.Context
  return { ctx, register, captured, emit, dispose }
}

function fakeManager() {
  let listener: ((boardID: string, kind: string) => void) | undefined
  const unsubscribe = vi.fn()
  const manager = {
    identity: vi.fn((sessionID: string) => ({ role: "none" as const, sessionID })),
    start: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
    delegate: vi.fn(),
    await: vi.fn(),
    status: vi.fn(),
    get: vi.fn(),
    answer: vi.fn(),
    amend: vi.fn(),
    message: vi.fn(),
    retry: vi.fn(),
    cancel: vi.fn(),
    halt: vi.fn(),
    agents: vi.fn(async () => ({ agents: [], text: "" })),
    note: vi.fn(),
    progress: vi.fn(),
    done: vi.fn(),
    ask: vi.fn(),
    block: vi.fn(),
    boards: vi.fn(async (_directory?: string) => [summary]),
    boardView: vi.fn(async (_boardID: string) => ({
      board: summary,
      config: {},
      agents: [{ id: "general", name: "General", mode: "primary", hidden: false }],
      tasks: [task],
      events: [],
      locks: [],
      critical_path: [],
    })),
    taskView: vi.fn(async (_boardID: string, _taskID: string) => ({ task, events: [] })),
    events: vi.fn(async (_boardID: string, _cursor?: number, _limit?: number) => ({
      events: [],
      next: undefined,
    })),
    rpcAnswer: vi.fn(async (_boardID: string, _taskID: string, _answer: string, _key?: string) => ({
      ok: true,
      task,
    })),
    rpcRetry: vi.fn(async (_boardID: string, _taskID: string, _note?: string, _key?: string) => ({ ok: true })),
    rpcCancel: vi.fn(async (_boardID: string, _taskID: string, _cascade?: boolean, _key?: string) => ({ ok: true })),
    rpcHalt: vi.fn(async (_boardID: string, _keep?: boolean) => ({ ok: true })),
    rpcResume: vi.fn(async (_boardID: string) => ({ ok: true })),
    rpcSetPreset: vi.fn(async (_boardID: string, _preset: string, _key?: string) => ({ ok: true })),
    summary: vi.fn(async (_directory?: string) => ({
      boards: 1,
      running: 2,
      waitingLead: 3,
      done: 4,
      failed: 5,
    })),
    sessionIdle: vi.fn(async (_sessionID: string) => undefined),
    leadIdle: vi.fn(async (_sessionID: string) => undefined),
    compactionDigest: vi.fn(async (_sessionID: string) => undefined),
    onChanged: vi.fn((next: (boardID: string, kind: string) => void) => {
      listener = next
      return unsubscribe
    }),
  }
  return {
    manager: manager as unknown as KabanManagerApi,
    raw: manager,
    unsubscribe,
    change: (boardID: string, kind: string) => listener?.(boardID, kind),
  }
}

async function registered(options: { registerError?: unknown } = {}) {
  const context = fakeContext(options)
  const manager = fakeManager()
  const handle = await registerAgentKabanRpc(context.ctx, manager.manager)
  const handlers = context.captured.handlers
  if (!handlers) throw new Error("handlers were not registered")
  return { ...context, ...manager, handle, handlers }
}

describe("registerAgentKabanRpc", () => {
  it("registers the fixed definition with one handler per method", async () => {
    const { register, captured, handlers, raw } = await registered()

    expect(register).toHaveBeenCalledTimes(1)
    expect(captured.definition).toBe(AgentKabanRpc)
    expect(Object.keys(handlers).sort()).toEqual(Object.keys(AgentKabanRpc.methods).sort())
    expect(raw.onChanged).toHaveBeenCalledTimes(1)
  })

  it("maps boards and strips undefined keys from nested views", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()

    const result = (await handlers.boards({ directory: "C:\\other" }, context)) as {
      boards: Record<string, unknown>[]
    }

    expect(raw.boards).toHaveBeenCalledWith("C:\\other")
    expect(result.boards).toHaveLength(1)
    expect(result.boards[0]).not.toHaveProperty("pausedReason")
    expect(result.boards[0].id).toBe("ses_board")
  })

  it("exposes optional readOnly and ownerPid fields on board summaries", async () => {
    const { handlers, raw } = await registered()
    const schema = AgentKabanRpc.methods.boards as unknown as {
      output: {
        properties: {
          boards: { items: { properties: Record<string, unknown>; required: string[] } }
        }
      }
    }
    const item = schema.output.properties.boards.items

    expect(item.properties.readOnly).toEqual({ type: "boolean" })
    expect(item.properties.ownerPid).toEqual({ type: "number" })
    expect(item.required).toEqual([
      "id",
      "directory",
      "project",
      "status",
      "preset",
      "counts",
      "running",
      "waitingLead",
      "createdAt",
      "updatedAt",
    ])

    raw.boards.mockResolvedValueOnce([{ ...summary, readOnly: true, ownerPid: 4242 }])
    const result = (await handlers.boards({ directory: "C:\\repo" }, callContext())) as {
      boards: Record<string, unknown>[]
    }
    expect(result.boards[0]).toMatchObject({ readOnly: true, ownerPid: 4242 })
  })

  it("maps board and task reads", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()

    const board = (await handlers.board({ boardID: "ses_board" }, context)) as Record<string, unknown>
    const detail = (await handlers.task({ boardID: "ses_board", taskID: "T-1" }, context)) as {
      task: Record<string, unknown>
    }

    expect(raw.boardView).toHaveBeenCalledWith("ses_board")
    expect(board.board).toBeDefined()
    expect(board.critical_path).toEqual([])
    expect(board.agents).toEqual([{ id: "general", name: "General", mode: "primary", hidden: false }])
    expect(raw.taskView).toHaveBeenCalledWith("ses_board", "T-1")
    expect(detail.task).not.toHaveProperty("session")
  })

  it("accepts string and object review gates in the board task schema", () => {
    const board = AgentKabanRpc.methods.board as unknown as {
      output: { properties: { tasks: { items: { properties: { review: { anyOf: unknown[] } } } } } }
    }
    const review = board.output.properties.tasks.items.properties.review

    expect(review.anyOf).toEqual([
      { type: "string", enum: ["none", "verify"] },
      { type: "object", properties: { agent: { type: "string" } }, required: ["agent"], additionalProperties: true },
    ])
  })

  it("includes the agent catalog in the board payload", async () => {
    const { handlers } = await registered()
    const context = callContext()

    const board = (await handlers.board({ boardID: "ses_board" }, context)) as { agents: unknown[] }

    expect(board.agents).toEqual([{ id: "general", name: "General", mode: "primary", hidden: false }])
  })

  it("maps paged events and drops an undefined next cursor", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()

    const result = (await handlers.events(
      { boardID: "ses_board", cursor: 4, limit: 10 },
      context,
    )) as Record<string, unknown>

    expect(raw.events).toHaveBeenCalledWith("ses_board", 4, 10)
    expect(result).toEqual({ events: [] })
  })

  it("maps answer, retry, cancel, halt, resume, setPreset and summary", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()

    await handlers.answer(
      { boardID: "ses_board", taskID: "T-1", answer: "yes", idempotency_key: "k1" },
      context,
    )
    await handlers.retry({ boardID: "ses_board", taskID: "T-1", note: "try again" }, context)
    await handlers.cancel({ boardID: "ses_board", taskID: "T-1", cascade: true }, context)
    await handlers.halt({ boardID: "ses_board", keep_results: true }, context)
    await handlers.resume({ boardID: "ses_board" }, context)
    await handlers.setPreset(
      { boardID: "ses_board", preset: "strict", idempotency_key: "k2" },
      context,
    )
    const totals = await handlers.summary({ directory: "C:\\repo" }, context)

    expect(raw.rpcAnswer).toHaveBeenCalledWith("ses_board", "T-1", "yes", "k1")
    expect(raw.rpcRetry).toHaveBeenCalledWith("ses_board", "T-1", "try again", undefined)
    expect(raw.rpcCancel).toHaveBeenCalledWith("ses_board", "T-1", true, undefined)
    expect(raw.rpcHalt).toHaveBeenCalledWith("ses_board", true)
    expect(raw.rpcResume).toHaveBeenCalledWith("ses_board")
    expect(raw.rpcSetPreset).toHaveBeenCalledWith("ses_board", "strict", "k2")
    expect(raw.summary).toHaveBeenCalledWith("C:\\repo")
    expect(totals).toEqual({ boards: 1, running: 2, waitingLead: 3, done: 4, failed: 5 })
  })

  it("returns the definition's failed error when a manager call rejects", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()
    raw.boardView.mockRejectedValueOnce(new Error("board is paused"))

    const result = await handlers.board({ boardID: "ses_board" }, context)

    expect(context.error).toHaveBeenCalledWith("failed", "board is paused", {
      message: "board is paused",
    })
    expect(result).toEqual({
      failed: true,
      type: "failed",
      message: "board is paused",
      data: { message: "board is paused" },
    })
  })

  it("stringifies non-Error failures before reporting them", async () => {
    const { handlers, raw } = await registered()
    const context = callContext()
    raw.taskView.mockRejectedValueOnce("missing task")

    await handlers.task({ boardID: "ses_board", taskID: "T-9" }, context)

    expect(context.error).toHaveBeenCalledWith("failed", "missing task", { message: "missing task" })
  })

  it("rejects malformed input through the failed error", async () => {
    const { handlers } = await registered()
    const context = callContext()

    const result = await handlers.board({}, context)

    expect(context.error).toHaveBeenCalledTimes(1)
    expect(context.error).toHaveBeenCalledWith("failed", expect.stringContaining("boardID"), {
      message: expect.stringContaining("boardID"),
    })
    expect(result).toMatchObject({ failed: true, type: "failed" })
  })

  it("emits changed events from the manager listener", async () => {
    const { emit, change } = await registered()

    change("ses_board", "task.status")
    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith("changed", {
        boardID: "ses_board",
        kind: "task.status",
      })
    })
  })

  it("never throws when the UI event emitter rejects", async () => {
    const { emit, handle, change } = await registered()
    emit.mockRejectedValueOnce(new Error("ui closed"))

    change("ses_board", "task.note")
    await Promise.resolve()

    await expect(handle.emitChanged("ses_board", "task.note")).resolves.toBeUndefined()
  })

  it("disposes the registration and unsubscribes exactly once", async () => {
    const { handle, dispose, unsubscribe, emit } = await registered()

    await handle.dispose()
    await handle.dispose()

    expect(unsubscribe).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    await expect(handle.emitChanged("ses_board", "task.status")).resolves.toBeUndefined()
    expect(emit).not.toHaveBeenCalled()
  })

  it("unsubscribes when the host registration fails", async () => {
    const failure = new Error("rpc unavailable")

    await expect(registered({ registerError: failure })).rejects.toBe(failure)
  })

  it("unsubscribes the manager listener when registration fails", async () => {
    const context = fakeContext({ registerError: new Error("rpc unavailable") })
    const manager = fakeManager()

    await expect(registerAgentKabanRpc(context.ctx, manager.manager)).rejects.toThrow("rpc unavailable")
    expect(manager.unsubscribe).toHaveBeenCalledTimes(1)
  })
})
