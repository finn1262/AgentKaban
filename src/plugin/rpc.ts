import type { Plugin } from "@opencode/plugin"
import { AgentKabanRpc } from "../rpc"
import type { KabanManagerApi } from "../engine/manager-types"
import type { Preset } from "../core/types"

/**
 * RPC adapter: the only bridge between the fixed AgentKabanRpc definition and the
 * manager. Every method is a thin call into KabanManagerApi; no board logic lives
 * here. The manager is already the single source of truth, so failures simply
 * become the definition's "failed" error and the UI shows the message.
 */

/** The changed event payload emitted to GUI subscribers. */
type ChangedArgs = [name: "changed", data: Readonly<Record<string, unknown>>]

/** Minimal structural view of ctx.rpc.register's result; the host disposes it. */
interface RpcRegistrationLike {
  readonly events: {
    readonly emit: (...args: ChangedArgs) => Promise<void>
  }
  readonly dispose: () => Promise<void>
}

/** What setup keeps: emitChanged is wired to manager.onChanged by this module. */
export interface AgentKabanRpcHandle {
  emitChanged(boardID: string, kind: string): Promise<void>
  dispose(): Promise<void>
}

type RpcInput = Record<string, unknown>

/** The part of the host call context this adapter uses. */
interface RpcContext {
  readonly signal: AbortSignal
  error(type: "failed", message: string, data: { message: string }): unknown
}

type Handler = (input: unknown, context: RpcContext) => Promise<unknown>

/** RPC output schemas reject undefined; JSON is the wire format. */
const clean = <T>(value: T): T => {
  if (value === undefined) return value
  return JSON.parse(JSON.stringify(value)) as T
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) return error.message || error.name
  if (error && typeof error === "object") {
    const value = error as { message?: unknown; _tag?: unknown; name?: unknown }
    if (typeof value.message === "string" && value.message) return value.message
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

const asInput = (value: unknown): RpcInput =>
  value && typeof value === "object" ? (value as RpcInput) : {}

const requiredString = (input: RpcInput, key: string): string => {
  const value = input[key]
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("rpc input is missing " + key + "; refresh the board and retry")
  }
  return value
}

const optionalString = (input: RpcInput, key: string): string | undefined => {
  const value = input[key]
  return typeof value === "string" ? value : undefined
}

const optionalNumber = (input: RpcInput, key: string): number | undefined => {
  const value = input[key]
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

const optionalBoolean = (input: RpcInput, key: string): boolean | undefined => {
  const value = input[key]
  return typeof value === "boolean" ? value : undefined
}

/**
 * Register the AgentKaban RPC definition. The returned handle emits "changed" to
 * GUI subscribers and disposes the registration plus the manager listener.
 */
export async function registerAgentKabanRpc(
  ctx: Plugin.Context,
  manager: KabanManagerApi,
): Promise<AgentKabanRpcHandle> {
  const handlers: Record<keyof typeof AgentKabanRpc.methods, Handler> = {
    boards: async (input) => {
      const data = asInput(input)
      const directory = optionalString(data, "directory")
      return clean({ boards: await manager.boards(directory) })
    },
    board: async (input) => {
      const data = asInput(input)
      return clean(await manager.boardView(requiredString(data, "boardID")))
    },
    task: async (input) => {
      const data = asInput(input)
      return clean(await manager.taskView(requiredString(data, "boardID"), requiredString(data, "taskID")))
    },
    events: async (input) => {
      const data = asInput(input)
      const cursor = optionalNumber(data, "cursor")
      const limit = optionalNumber(data, "limit")
      return clean(await manager.events(requiredString(data, "boardID"), cursor, limit))
    },
    answer: async (input) => {
      const data = asInput(input)
      return clean(
        await manager.rpcAnswer(
          requiredString(data, "boardID"),
          requiredString(data, "taskID"),
          requiredString(data, "answer"),
          optionalString(data, "idempotency_key"),
        ),
      )
    },
    retry: async (input) => {
      const data = asInput(input)
      return clean(
        await manager.rpcRetry(
          requiredString(data, "boardID"),
          requiredString(data, "taskID"),
          optionalString(data, "note"),
          optionalString(data, "idempotency_key"),
        ),
      )
    },
    cancel: async (input) => {
      const data = asInput(input)
      return clean(
        await manager.rpcCancel(
          requiredString(data, "boardID"),
          requiredString(data, "taskID"),
          optionalBoolean(data, "cascade"),
          optionalString(data, "idempotency_key"),
        ),
      )
    },
    halt: async (input) => {
      const data = asInput(input)
      return clean(
        await manager.rpcHalt(requiredString(data, "boardID"), optionalBoolean(data, "keep_results")),
      )
    },
    resume: async (input) => {
      const data = asInput(input)
      return clean(await manager.rpcResume(requiredString(data, "boardID")))
    },
    setPreset: async (input) => {
      const data = asInput(input)
      return clean(
        await manager.rpcSetPreset(
          requiredString(data, "boardID"),
          requiredString(data, "preset") as Preset,
          optionalString(data, "idempotency_key"),
        ),
      )
    },
    summary: async (input) => {
      const data = asInput(input)
      return clean(await manager.summary(optionalString(data, "directory")))
    },
  }

  const guarded = Object.fromEntries(
    Object.entries(handlers).map(([name, handler]) => [
      name,
      async (input: unknown, context: RpcContext) => {
        try {
          return await handler(input, context)
        } catch (error) {
          const message = messageOf(error)
          return context.error("failed", message, { message })
        }
      },
    ]),
  ) as Record<keyof typeof AgentKabanRpc.methods, Handler>

  let registration: RpcRegistrationLike | undefined
  let unsubscribe: (() => void) | undefined

  // A change can arrive while the registration is still being installed; dropping
  // it is safe (the UI refetches) and must never throw into the manager.
  const emitChanged = async (boardID: string, kind: string): Promise<void> => {
    const current = registration
    if (!current) return
    try {
      await current.events.emit("changed", { boardID, kind })
    } catch {
      /* a closed or missing UI must never break board changes */
    }
  }

  unsubscribe = manager.onChanged((boardID, kind) => {
    void emitChanged(boardID, kind)
  })

  try {
    registration = (await ctx.rpc.register(AgentKabanRpc as never, guarded as never)) as unknown as RpcRegistrationLike
  } catch (error) {
    unsubscribe()
    unsubscribe = undefined
    throw error
  }

  let disposing: Promise<void> | undefined
  const dispose = (): Promise<void> => {
    if (disposing) return disposing
    disposing = (async () => {
      const stop = unsubscribe
      unsubscribe = undefined
      stop?.()
      const current = registration
      registration = undefined
      if (current) {
        try {
          await current.dispose()
        } catch {
          /* the host may already have removed the registration */
        }
      }
    })()
    return disposing
  }

  return { emitChanged, dispose }
}
