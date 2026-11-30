import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import type { WorktreeHost } from "../src/core/ports"
import { createWorktreeHost, OpenCodeWorktreeHost } from "../src/host/worktrees"

interface CreateCall {
  projectID: string
  name?: string
  directory?: string
  from?: string
}

interface RemoveCall {
  projectID: string
  directory: string
  force: boolean
}

function fakeHost(options: { result?: string | ((input: CreateCall) => string); projectID?: string } = {}) {
  const creates: CreateCall[] = []
  const removes: RemoveCall[] = []
  const worktree = {
    create: vi.fn(async (input: CreateCall) => {
      creates.push({ ...input })
      const directory =
        typeof options.result === "function"
          ? options.result(input)
          : options.result ?? "/repo/.worktrees/created"
      return { directory }
    }),
    remove: vi.fn(async (input: RemoveCall) => {
      removes.push({ ...input })
    }),
  }
  const location = { project: { id: options.projectID ?? "prj_context" } }
  const ctx = { worktree, location } as unknown as Plugin.Context
  return { ctx, worktree, creates, removes }
}

describe("OpenCodeWorktreeHost.create", () => {
  it("maps our create input to the host call and returns the host directory", async () => {
    const { ctx, creates } = fakeHost({ result: "/repo/.worktrees/T-1" })
    const host: WorktreeHost = createWorktreeHost(ctx, "prj_factory")

    const handle = await host.create({
      projectID: "prj_call",
      directory: "C:\\repo\\task",
      name: "T-1",
    })

    expect(creates).toEqual([{ projectID: "prj_call", name: "T-1", directory: "C:\\repo\\task" }])
    expect("from" in creates[0]).toBe(false)
    expect(handle.directory).toBe("/repo/.worktrees/T-1")
  })

  it("uses the factory project id when the call omits projectID", async () => {
    const { ctx, creates } = fakeHost()
    const host = createWorktreeHost(ctx, "prj_factory")

    await host.create({ directory: "/repo/task", name: "T-2" })

    expect(creates[0].projectID).toBe("prj_factory")
  })

  it("falls back to ctx.location.project.id when no project id is passed", async () => {
    const { ctx, creates } = fakeHost({ projectID: "prj_context" })
    const host = createWorktreeHost(ctx)

    await host.create({ directory: "/repo/task", name: "T-3" })

    expect(creates[0].projectID).toBe("prj_context")
  })

  it("passes source as the host from ref", async () => {
    const { ctx, creates } = fakeHost()
    const host = createWorktreeHost(ctx, "prj_1")

    await host.create({ directory: "/repo/task", name: "T-4", source: "revamp/agentkaban" })

    expect(creates[0]).toEqual({
      projectID: "prj_1",
      name: "T-4",
      directory: "/repo/task",
      from: "revamp/agentkaban",
    })
  })

  it("throws and never calls the host when no project id is available", async () => {
    const worktree = {
      create: vi.fn(),
      remove: vi.fn(),
    }
    const ctx = { worktree, location: {} } as unknown as Plugin.Context
    const host = createWorktreeHost(ctx)

    await expect(host.create({ directory: "/repo/task", name: "T-5" })).rejects.toThrow(/no project id/i)
    expect(worktree.create).not.toHaveBeenCalled()
  })

  it("propagates create errors unchanged", async () => {
    const failure = new Error("worktree create failed")
    const ctx = {
      worktree: { create: vi.fn(async () => Promise.reject(failure)), remove: vi.fn() },
      location: { project: { id: "prj_1" } },
    } as unknown as Plugin.Context
    const host = createWorktreeHost(ctx, "prj_1")

    await expect(host.create({ directory: "/repo/task", name: "T-6" })).rejects.toBe(failure)
  })
})

describe("OpenCodeWorktreeHost remove", () => {
  it("removes with force=false by default using the created directory", async () => {
    const { ctx, removes } = fakeHost({ result: "/repo/.worktrees/T-7" })
    const host = createWorktreeHost(ctx, "prj_factory")
    const handle = await host.create({
      projectID: "prj_call",
      directory: "/repo/requested",
      name: "T-7",
    })

    await handle.remove()

    expect(removes).toEqual([
      { projectID: "prj_call", directory: "/repo/.worktrees/T-7", force: false },
    ])
  })

  it("removes with force=true when requested", async () => {
    const { ctx, removes } = fakeHost({ result: "/repo/.worktrees/T-8" })
    const host = createWorktreeHost(ctx, "prj_1")
    const handle = await host.create({ directory: "/repo/task", name: "T-8" })

    await handle.remove(true)

    expect(removes).toEqual([{ projectID: "prj_1", directory: "/repo/.worktrees/T-8", force: true }])
  })

  it("removes with explicit force=false", async () => {
    const { ctx, removes } = fakeHost()
    const host = new OpenCodeWorktreeHost(ctx, "prj_1")
    const handle = await host.create({ directory: "/repo/task", name: "T-9" })

    await handle.remove(false)

    expect(removes[0].force).toBe(false)
  })

  it("propagates remove errors unchanged", async () => {
    const failure = new Error("worktree is dirty")
    const { ctx } = fakeHost()
    ctx.worktree.remove = vi.fn(async () => Promise.reject(failure))
    const host = createWorktreeHost(ctx, "prj_1")
    const handle = await host.create({ directory: "/repo/task", name: "T-10" })

    await expect(handle.remove()).rejects.toBe(failure)
  })

  it("keeps handles independent", async () => {
    const { ctx, removes } = fakeHost({ result: (input) => "/repo/.worktrees/" + input.name })
    const host = createWorktreeHost(ctx, "prj_1")
    const first = await host.create({ directory: "/repo/a", name: "T-11" })
    const second = await host.create({ directory: "/repo/b", name: "T-12" })

    await first.remove()
    await second.remove(true)

    expect(removes).toEqual([
      { projectID: "prj_1", directory: "/repo/.worktrees/T-11", force: false },
      { projectID: "prj_1", directory: "/repo/.worktrees/T-12", force: true },
    ])
  })
})
