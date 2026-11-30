import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"
import { presetConfig } from "../src/core/config"
import type { Board, ModelRef, Task } from "../src/core/types"
import { OpenCodeSessionHost, createSessionHost, modelForTier } from "../src/host/sessions"

const CURRENT_DIRECTORY = resolve("test", ".tmp", "current-project")

interface CreateRequest {
  title: string
  agent: string
  parentID?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string }
}

function fakeContext(options: { currentDirectory?: string } = {}) {
  const session = {
    create: vi.fn(async (_input: CreateRequest) => ({ id: "ses_child" })),
    prompt: vi.fn(async (_input: { sessionID: string; text: string }) => ({})),
    synthetic: vi.fn(async (_input: { sessionID: string; text: string }) => ({})),
    interrupt: vi.fn(async (_input: { sessionID: string; resume: boolean }) => ({})),
    remove: vi.fn(async (_input: { sessionID: string }) => undefined),
    get: vi.fn(
      async (input: { sessionID: string }): Promise<{
        id: string
        model?: { providerID: string; id: string; variant?: string }
      }> => ({ id: input.sessionID }),
    ),
  }
  const ctx = {
    session,
    location: { directory: options.currentDirectory ?? CURRENT_DIRECTORY },
  } as unknown as Plugin.Context
  return { ctx, session }
}

function createRequest(session: ReturnType<typeof fakeContext>["session"]): CreateRequest {
  return session.create.mock.calls[0][0] as CreateRequest
}

function makeBoard(modelTiers: Board["config"]["model_tiers"]): Board {
  return {
    id: "ses_lead",
    directory: CURRENT_DIRECTORY,
    status: "active",
    preset: "balanced",
    config: { ...presetConfig("balanced"), model_tiers: modelTiers },
    tasks: {},
    next_task: 1,
    last_seq: 0,
    budget: { tokens: 0, cost_usd: 0, tasks: 0 },
    counters: { window_started_at: 0, window_tasks: 0 },
    created_at: 0,
    updated_at: 0,
  }
}

describe("OpenCodeSessionHost.model", () => {
  it("reads the current session model, including a variant", async () => {
    const { ctx, session } = fakeContext()
    session.get.mockResolvedValueOnce({
      id: "ses_lead",
      model: { providerID: "opencode", id: "deepseek-v4.1-flash", variant: "fast" },
    })
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.model("ses_lead")).resolves.toEqual({
      providerID: "opencode",
      id: "deepseek-v4.1-flash",
      variant: "fast",
    })
    expect(session.get).toHaveBeenCalledWith({ sessionID: "ses_lead" })
  })

  it("returns undefined when the session has no model or the host omits it", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.model("ses_lead")).resolves.toBeUndefined()
    session.get.mockResolvedValueOnce({
      id: "ses_lead",
      model: { id: 42 as unknown as string, providerID: "x" },
    })
    await expect(host.model("ses_lead")).resolves.toBeUndefined()
  })
})

describe("OpenCodeSessionHost.create", () => {
  it("maps title, agent, parentID and model, and omits location for the current directory", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)
    const model: ModelRef = { providerID: "anthropic", id: "claude-sonnet", variant: "fast" }

    const result = await host.create({
      title: "Implement parser",
      agent: "build",
      directory: CURRENT_DIRECTORY,
      parentID: "ses_lead",
      model,
    })

    expect(result).toEqual({ id: "ses_child" })
    expect(session.create).toHaveBeenCalledTimes(1)
    const request = createRequest(session)
    expect(request).toEqual({
      title: "Implement parser",
      agent: "build",
      parentID: "ses_lead",
      model: { providerID: "anthropic", id: "claude-sonnet", variant: "fast" },
    })
    expect(Object.prototype.hasOwnProperty.call(request, "location")).toBe(false)
  })

  it("passes an absolute location only when the directory differs", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)
    const other = resolve("test", ".tmp", "other-project")

    await host.create({ title: "Elsewhere", agent: "build", directory: other })

    const request = createRequest(session)
    expect(request.location).toEqual({ directory: other })
    expect(request).not.toHaveProperty("parentID")
    expect(request).not.toHaveProperty("model")
  })

  it("resolves a relative directory against the current location", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)

    await host.create({ title: "Nested", agent: "build", directory: "nested" })

    expect(createRequest(session).location).toEqual({ directory: resolve(CURRENT_DIRECTORY, "nested") })
  })

  it("uses an explicit constructor lead session only when parentID is absent", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx, { leadSessionID: "ses_lead" })

    await host.create({ title: "Default parent", agent: "build", directory: CURRENT_DIRECTORY })
    expect(createRequest(session).parentID).toBe("ses_lead")

    await host.create({
      title: "Explicit parent",
      agent: "build",
      directory: CURRENT_DIRECTORY,
      parentID: "ses_other",
    })
    expect(session.create.mock.calls[1][0]).toMatchObject({ parentID: "ses_other" })
  })

  it("omits undefined optional keys from the create request", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)

    await host.create({ title: "Bare", agent: "build", directory: CURRENT_DIRECTORY })

    const request = createRequest(session)
    expect(request).toEqual({ title: "Bare", agent: "build" })
  })

  it("createSessionHost builds the adapter", () => {
    const { ctx } = fakeContext()
    expect(createSessionHost(ctx)).toBeInstanceOf(OpenCodeSessionHost)
  })

  it("wraps create failures with context", async () => {
    const { ctx, session } = fakeContext()
    session.create.mockRejectedValueOnce(new Error("agent missing"))
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.create({ title: "Fail", agent: "build", directory: CURRENT_DIRECTORY })).rejects.toThrow(
      "session host create failed: agent missing",
    )
  })
})

describe("OpenCodeSessionHost session controls", () => {
  it("forwards prompt, synthetic, interrupt and remove calls", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)

    await host.prompt({ sessionID: "ses_1", text: "continue" })
    await host.synthetic({ sessionID: "ses_1", text: "<kaban_event/>" })
    await host.interrupt({ sessionID: "ses_1" })
    await host.remove({ sessionID: "ses_1" })

    expect(session.prompt).toHaveBeenCalledWith({ sessionID: "ses_1", text: "continue" })
    expect(session.synthetic).toHaveBeenCalledWith({ sessionID: "ses_1", text: "<kaban_event/>" })
    expect(session.interrupt).toHaveBeenCalledWith({ sessionID: "ses_1", resume: false })
    expect(session.remove).toHaveBeenCalledWith({ sessionID: "ses_1" })
  })

  it("wraps control failures with the operation and session", async () => {
    const { ctx, session } = fakeContext()
    session.prompt.mockRejectedValueOnce(new Error("provider exploded"))
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.prompt({ sessionID: "ses_1", text: "hi" })).rejects.toThrow(
      "session host prompt failed for session ses_1: provider exploded",
    )
  })
})

describe("OpenCodeSessionHost.exists", () => {
  it("returns true when the session is present", async () => {
    const { ctx, session } = fakeContext()
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.exists("ses_1")).resolves.toBe(true)
    expect(session.get).toHaveBeenCalledWith({ sessionID: "ses_1" })
  })

  it("returns false for the tagged SDK not-found error", async () => {
    const { ctx, session } = fakeContext()
    session.get.mockRejectedValueOnce({
      _tag: "SessionNotFoundError",
      sessionID: "ses_gone",
      message: "session not found",
    })
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.exists("ses_gone")).resolves.toBe(false)
  })

  it("returns false for a not-found Error message", async () => {
    const { ctx, session } = fakeContext()
    session.get.mockRejectedValueOnce(new Error("Session not found: ses_gone"))
    const host = new OpenCodeSessionHost(ctx)

    await expect(host.exists("ses_gone")).resolves.toBe(false)
  })

  it("rethrows other errors with context and the original cause", async () => {
    const { ctx, session } = fakeContext()
    const failure = new Error("permission denied")
    session.get.mockRejectedValue(failure)
    const host = new OpenCodeSessionHost(ctx)

    const error = (await host.exists("ses_1").catch((caught: unknown) => caught)) as Error
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe("session host exists failed for session ses_1: permission denied")
    expect(error.cause).toBe(failure)
  })
})

describe("modelForTier", () => {
  const fast: ModelRef = { providerID: "anthropic", id: "claude-haiku" }
  const standard: ModelRef = { providerID: "anthropic", id: "claude-sonnet" }

  it("returns the configured tier model", async () => {
    const { ctx } = fakeContext()
    const board = makeBoard({ fast, standard })

    await expect(modelForTier(ctx, board, { model_tier: "fast" } as Task)).resolves.toBe(fast)
  })

  it("defaults a task without a tier to standard", async () => {
    const { ctx } = fakeContext()
    const board = makeBoard({ fast, standard })

    await expect(modelForTier(ctx, board, {} as Task)).resolves.toBe(standard)
  })

  it("returns undefined for an unconfigured tier", async () => {
    const { ctx } = fakeContext()
    const board = makeBoard({ fast })

    await expect(modelForTier(ctx, board, { model_tier: "deep" } as Task)).resolves.toBeUndefined()
    await expect(modelForTier(ctx, board, {} as Task)).resolves.toBeUndefined()
  })

  it("never guesses when the board has no tiers", async () => {
    const { ctx } = fakeContext()

    await expect(modelForTier(ctx, makeBoard({}), { model_tier: "standard" } as Task)).resolves.toBeUndefined()
  })
})
