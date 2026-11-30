import { OpenKabanRpc, type BoardRpcClient } from "../rpc"

export function boardClient(ctx: { client: unknown }): BoardRpcClient {
  const current = () => (ctx.client as { rpc: (definition: unknown) => BoardRpcClient }).rpc(OpenKabanRpc)
  return new Proxy({} as BoardRpcClient, {
    get(_target, property) {
      if (typeof property !== "string") return undefined
      const client = current()
      const value = (client as unknown as Record<string, unknown>)[property]
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(client) : value
    },
  })
}

export function selectedDirectory(ctx: {
  stores: { selected: { value: { directory: string } } }
  sessions: { current(): { directory: string } | undefined }
}): string {
  return ctx.stores.selected.value.directory || ctx.sessions.current()?.directory || ""
}

export function dirName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
