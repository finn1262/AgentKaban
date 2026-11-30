import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionHost } from "../core/ports"
import type { Board, ModelRef, Task } from "../core/types"

/** Explicit host options; never infer the lead session. */
interface OpenCodeSessionHostOptions {
  /** Lead session used when a create call does not pass parentID. */
  leadSessionID?: string
}

interface SessionCreateRequest {
  title: string
  agent: string
  parentID?: string
  model?: { id: string; providerID: string; variant?: string }
  location?: { directory: string }
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (error && typeof error === "object") {
    const value = error as { _tag?: unknown; message?: unknown; name?: unknown }
    if (typeof value.message === "string" && value.message) {
      return typeof value._tag === "string" ? value._tag + ": " + value.message : value.message
    }
    if (typeof value._tag === "string") return value._tag
    if (typeof value.name === "string") return value.name
    try {
      return JSON.stringify(error)
    } catch {
      return String(error)
    }
  }
  return String(error)
}

function hostError(operation: string, sessionID: string | undefined, cause: unknown): Error {
  const target = sessionID ? " for session " + sessionID : ""
  return new Error("session host " + operation + " failed" + target + ": " + describeError(cause), { cause })
}

/** The SDK throws tagged plain objects for domain errors, not always Error instances. */
function isSessionNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const value = error as {
    _tag?: unknown
    name?: unknown
    status?: unknown
    code?: unknown
    message?: unknown
  }
  if (value._tag === "SessionNotFoundError" || value.name === "SessionNotFoundError") return true
  if (value.status === 404 || value.status === "404") return true
  if (value.code === 404 || value.code === "SESSION_NOT_FOUND") return true
  const message = typeof value.message === "string" ? value.message : ""
  return /session[^\n]*not\s*found|not\s*found[^\n]*session/i.test(message)
}

function normalizeDirectory(directory: string, base: string | undefined): string {
  return resolve(base ?? process.cwd(), directory)
}

function sameDirectory(left: string, right: string): boolean {
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}

function hostModel(model: ModelRef): { id: string; providerID: string; variant?: string } {
  const mapped: { id: string; providerID: string; variant?: string } = {
    id: model.id,
    providerID: model.providerID,
  }
  if (model.variant !== undefined) mapped.variant = model.variant
  return mapped
}

/**
 * Host adapter for worker sessions. All OpenCode SDK access for sessions lives here so the
 * engine can depend on the narrow SessionHost port and tests can use a fake.
 */
export class OpenCodeSessionHost implements SessionHost {
  private readonly ctx: Plugin.Context
  private readonly leadSessionID?: string

  constructor(ctx: Plugin.Context, options: OpenCodeSessionHostOptions = {}) {
    this.ctx = ctx
    this.leadSessionID = options.leadSessionID
  }

  async create(input: {
    title: string
    agent: string
    directory: string
    parentID?: string
    model?: ModelRef
  }): Promise<{ id: string }> {
    const current = this.currentDirectory()
    const directory = normalizeDirectory(input.directory, current)
    const request: SessionCreateRequest = { title: input.title, agent: input.agent }
    const parentID = input.parentID ?? this.leadSessionID
    if (parentID !== undefined) request.parentID = parentID
    if (input.model) request.model = hostModel(input.model)
    if (!current || !sameDirectory(directory, normalizeDirectory(current, undefined))) {
      request.location = { directory }
    }
    const info = await this.call("create", undefined, () => this.ctx.session.create(request))
    if (!info || typeof info.id !== "string" || info.id.length === 0) {
      throw new Error("session host create returned no session id")
    }
    return { id: info.id }
  }

  async model(sessionID: string): Promise<ModelRef | undefined> {
    const info = await this.call("model", sessionID, () => this.ctx.session.get({ sessionID }))
    const model = (info as { model?: { id?: unknown; providerID?: unknown; variant?: unknown } } | undefined)?.model
    if (!model || typeof model.id !== "string" || typeof model.providerID !== "string") return undefined
    const mapped: ModelRef = { id: model.id, providerID: model.providerID }
    if (typeof model.variant === "string" && model.variant) mapped.variant = model.variant
    return mapped
  }

  async prompt(input: { sessionID: string; text: string }): Promise<void> {
    await this.call("prompt", input.sessionID, () =>
      this.ctx.session.prompt({ sessionID: input.sessionID, text: input.text }),
    )
  }

  async synthetic(input: { sessionID: string; text: string }): Promise<void> {
    await this.call("synthetic", input.sessionID, () =>
      this.ctx.session.synthetic({ sessionID: input.sessionID, text: input.text }),
    )
  }

  async interrupt(input: { sessionID: string }): Promise<void> {
    await this.call("interrupt", input.sessionID, () =>
      this.ctx.session.interrupt({ sessionID: input.sessionID, resume: false }),
    )
  }

  async remove(input: { sessionID: string }): Promise<void> {
    await this.call("remove", input.sessionID, () => this.ctx.session.remove({ sessionID: input.sessionID }))
  }

  async exists(sessionID: string): Promise<boolean> {
    try {
      await this.ctx.session.get({ sessionID })
      return true
    } catch (error) {
      if (isSessionNotFound(error)) return false
      throw hostError("exists", sessionID, error)
    }
  }

  private currentDirectory(): string | undefined {
    const directory = this.ctx.location?.directory
    return typeof directory === "string" && directory.length > 0 ? directory : undefined
  }

  private async call<T>(operation: string, sessionID: string | undefined, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      throw hostError(operation, sessionID, error)
    }
  }
}

export function createSessionHost(ctx: Plugin.Context): SessionHost {
  return new OpenCodeSessionHost(ctx)
}

/**
 * Resolve a configured tier exactly. Missing tiers return undefined; this function never
 * substitutes a different model, agent default, or provider default.
 */
export async function modelForTier(
  ctx: Plugin.Context,
  board: Board,
  task: Task,
): Promise<ModelRef | undefined> {
  void ctx
  const tier = task.model_tier ?? "standard"
  return board.config.model_tiers[tier]
}
