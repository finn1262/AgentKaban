import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"
import { OpenCodeAgentCatalog, createAgentCatalog } from "../src/host/agents"

function fakeContext(agents: unknown[]) {
  const list = vi.fn(async (_input?: { location?: { directory?: string } }) => ({
    location: { directory: "C:\\work\\project" },
    data: agents,
  }))
  const ctx = { agent: { list } } as unknown as Plugin.Context
  return { ctx, list }
}

describe("OpenCodeAgentCatalog", () => {
  it("maps id, name, description, mode, hidden and model", async () => {
    const { ctx, list } = fakeContext([
      {
        id: "general",
        name: "General",
        description: "  General-purpose worker.  ",
        mode: "subagent",
        hidden: false,
        model: { providerID: "anthropic", id: "claude-sonnet", variant: "fast" },
      },
      { id: "build", name: "Build", mode: "primary", hidden: false },
    ])
    const catalog = createAgentCatalog(ctx)

    const agents = await catalog.list("C:\\work\\project")

    expect(list).toHaveBeenCalledWith({ location: { directory: "C:\\work\\project" } })
    expect(agents).toEqual([
      {
        id: "general",
        name: "General",
        description: "General-purpose worker.",
        mode: "subagent",
        hidden: false,
        model: { providerID: "anthropic", id: "claude-sonnet", variant: "fast" },
      },
      { id: "build", name: "Build", mode: "primary", hidden: false },
    ])
  })

  it("omits location when no directory is given and tolerates an empty payload", async () => {
    const { ctx, list } = fakeContext([])
    const catalog = new OpenCodeAgentCatalog(ctx)

    await expect(catalog.list()).resolves.toEqual([])
    expect(list).toHaveBeenCalledWith({})
  })
})
