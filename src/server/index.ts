import { Plugin } from "@opencode/plugin"
import { OpenKabanRpc } from "../rpc"
import { OpenKabanEngine } from "./engine"
import { registerTools } from "./tools"

/** RPC schemas reject undefined; JSON is the wire format, so drop undefined keys first. */
const clean = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

type RawHandler = (input: unknown, context: { error(type: string, message: string, data?: unknown): unknown }) => Promise<unknown>

export default Plugin.define({
  id: "openkaban",
  async setup(ctx) {
    let registration: Awaited<ReturnType<typeof ctx.rpc.register<typeof OpenKabanRpc>>> | undefined
    const engine = new OpenKabanEngine(ctx, async (directory, kind) => {
      if (!registration) return
      await registration.events.emit("changed", { directory, kind })
    })

    const raw: Record<string, RawHandler> = {
      projects: async (input) => {
        const { directories } = input as { directories: string[] }
        return clean({ projects: await engine.projects(directories) })
      },
      board: async (input) => {
        const { directory } = input as { directory: string }
        return clean(await engine.board(directory))
      },
      boards: async (input) => clean(await engine.boardsFromRpc(input as never)),
      task: async (input) => {
        const { directory, id } = input as { directory: string; id: string }
        const board = await engine.board(directory)
        const task = board.tasks.find((value) => value.id === id.toUpperCase())
        if (!task) throw new Error("Task " + id + " not found")
        return clean({ task })
      },
      create: async (input) => clean(await engine.createFromRpc(input as never)),
      update: async (input) => clean(await engine.updateFromRpc(input as never)),
      attach: async (input) => clean(await engine.attachFromRpc(input as never)),
      detach: async (input) => clean(await engine.detachFromRpc(input as never)),
      move: async (input) => clean(await engine.moveFromRpc(input as never)),
      answer: async (input) => clean(await engine.answerFromRpc(input as never)),
      comment: async (input) => clean(await engine.commentFromRpc(input as never)),
      run: async (input) => clean(await engine.runFromRpc(input as never)),
      triage: async (input) => {
        const { directory } = input as { directory: string }
        return clean(await engine.triageFromRpc(directory))
      },
      pause: async (input) => clean(await engine.pauseFromRpc(input as never)),
      config: async (input) => {
        const { directory } = input as { directory: string }
        return clean(await engine.configFromRpc(directory))
      },
      updateConfig: async (input) => clean(await engine.updateConfigFromRpc(input as never)),
      enable: async (input) => {
        const { directory } = input as { directory: string }
        await engine.enable(directory)
        return { ok: true }
      },
      summary: async () => clean(await engine.summary()),
    }

    const guarded = Object.fromEntries(
      Object.entries(raw).map(([name, handler]) => [
        name,
        async (input: never, context: never) => {
          const call = context as unknown as {
            error(type: string, message: string, data?: unknown): unknown
          }
          try {
            return await handler(input, call)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return call.error("failed", message, { message })
          }
        },
      ]),
    )

    registration = await ctx.rpc.register(OpenKabanRpc, guarded as never)
    await registerTools(ctx, engine)
    engine.start()

    return () => {
      engine.dispose()
    }
  },
})
