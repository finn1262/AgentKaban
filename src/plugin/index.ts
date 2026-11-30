import { Plugin } from "@opencode/plugin"
import { KabanManager } from "../engine/manager"
import { createVerifierRunner } from "../engine/verifier"
import { createAgentCatalog } from "../host/agents"
import { createSessionHost } from "../host/sessions"
import { createWorktreeHost } from "../host/worktrees"
import { registerLeadTools } from "../tools/lead"
import { registerWorkerTools } from "../tools/worker"
import { registerAgentKabanRpc } from "./rpc"

/**
 * AgentKaban plugin entry. This is the only place that talks to the host for
 * wiring: it builds the manager with its host adapters, registers the tools and
 * RPC surface, forwards session lifecycle hooks, and disposes everything.
 *
 * No orchestration or board mutation lives here; every call below delegates to
 * KabanManager or a narrow host adapter.
 */

const SESSION_EVENT_TYPES = [
  "session.deleted",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

const DIGEST_PREFIX = "AgentKaban board context (authoritative):\n"

/** Discard host events that do not carry a string session id. */
const sessionIDOf = (event: unknown): string | undefined => {
  if (!event || typeof event !== "object") return undefined
  const data = (event as { data?: unknown }).data
  if (!data || typeof data !== "object") return undefined
  const sessionID = (data as { sessionID?: unknown }).sessionID
  return typeof sessionID === "string" && sessionID.length > 0 ? sessionID : undefined
}

export default Plugin.define({
  id: "agentkaban",
  async setup(ctx) {
    const locationDirectory = ctx.location?.directory
    const directory =
      typeof locationDirectory === "string" && locationDirectory.length > 0
        ? locationDirectory
        : process.cwd()
    const projectID = ctx.location?.project?.id

    const manager = new KabanManager({
      directory,
      sessions: createSessionHost(ctx),
      agents: createAgentCatalog(ctx),
      // Worktree tasks fail closed when the host has no project identity; never
      // invent a projectID for ctx.worktree.create.
      ...(projectID ? { worktrees: createWorktreeHost(ctx) } : {}),
      verifier: createVerifierRunner(),
      resolveDirectory: async (sessionID) => {
        try {
          const info = await ctx.session.get({ sessionID })
          const hostDirectory = info?.location?.directory
          if (typeof hostDirectory === "string" && hostDirectory.length > 0) return hostDirectory
        } catch {
          /* a missing or unreachable session falls back to the plugin location */
        }
        return typeof locationDirectory === "string" && locationDirectory.length > 0
          ? locationDirectory
          : undefined
      },
    })

    await manager.start()

    // RPC before tools: the UI must be able to observe boards as soon as tools
    // begin producing events.
    const rpc = await registerAgentKabanRpc(ctx, manager)
    await registerLeadTools(ctx, manager)
    await registerWorkerTools(ctx, manager)

    // Lead and worker idle handling share one manager entry point; the manager
    // decides which role owns the session.
    await ctx.session.hook("experimental.idle", async (input) => {
      await manager.sessionIdle(input.sessionID)
    })

    // Add board context to the compaction request without replacing the model's
    // summary (never set input.result).
    await ctx.session.hook("compaction", async (input) => {
      const digest = await manager.compactionDigest(input.sessionID)
      if (!digest) return
      input.system.push({ type: "text", text: DIGEST_PREFIX + digest })
    })

    // session.deleted is the durable path for a closed lead (experimental.idle
    // does not run after interruption or failure). Other session failures wake
    // the manager's idle reconciliation so leases do not stall.
    const eventsAbort = new AbortController()
    const eventsLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [...SESSION_EVENT_TYPES],
          signal: eventsAbort.signal,
        })) {
          try {
            const sessionID = sessionIDOf(event)
            if (!sessionID) continue
            if (event.type === "session.deleted") {
              const role = manager.identity(sessionID).role
              if (role === "lead") {
                await manager.leadGone(sessionID)
              } else if (role === "worker") {
                await manager.sessionIdle(sessionID)
              }
            } else {
              await manager.sessionIdle(sessionID)
            }
          } catch {
            /* one bad event must never stop the subscription or crash the host */
          }
        }
      } catch {
        /* aborted on cleanup or the event transport closed */
      }
    })()

    return async () => {
      await rpc.dispose()
      eventsAbort.abort()
      await eventsLoop.catch(() => undefined)
      await manager.dispose()
    }
  },
})
