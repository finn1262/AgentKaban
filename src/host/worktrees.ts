import type { Plugin } from "@opencode/plugin"
import type { WorktreeHandle, WorktreeHost } from "../core/ports"

/**
 * Host-side worktree adapter. Every OpenCode worktree call for a board goes through
 * here so the engine only sees the narrow WorktreeHost port.
 *
 * The project id is always explicit: the caller's project id wins, then the factory
 * project id, then ctx.location.project.id. We never generate or guess one.
 */

const contextProjectID = (ctx: Plugin.Context): string | undefined => ctx.location?.project?.id

class OpenCodeWorktreeHandle implements WorktreeHandle {
  readonly directory: string
  private readonly ctx: Plugin.Context
  private readonly projectID: string

  constructor(ctx: Plugin.Context, projectID: string, directory: string) {
    this.ctx = ctx
    this.projectID = projectID
    this.directory = directory
  }

  async remove(force = false): Promise<void> {
    await this.ctx.worktree.remove({ projectID: this.projectID, directory: this.directory, force })
  }
}

export class OpenCodeWorktreeHost implements WorktreeHost {
  private readonly ctx: Plugin.Context
  private readonly projectID: string | undefined

  constructor(ctx: Plugin.Context, projectID?: string) {
    this.ctx = ctx
    this.projectID = projectID ?? contextProjectID(ctx)
  }

  async create(input: {
    projectID?: string
    directory: string
    name: string
    source?: string
  }): Promise<WorktreeHandle> {
    const projectID = input.projectID ?? this.projectID
    if (!projectID) {
      throw new Error(
        "Worktree host has no project id: pass one to createWorktreeHost or call create with projectID",
      )
    }
    const created = await this.ctx.worktree.create({
      projectID,
      name: input.name,
      directory: input.directory,
      ...(input.source === undefined ? {} : { from: input.source }),
    })
    return new OpenCodeWorktreeHandle(this.ctx, projectID, created.directory)
  }
}

export function createWorktreeHost(ctx: Plugin.Context, projectID?: string): WorktreeHost {
  return new OpenCodeWorktreeHost(ctx, projectID)
}
