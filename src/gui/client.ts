import { AgentKabanRpc, type AgentKabanRpcClient, type BoardSummaryView, type EventView } from "../rpc"
import type { Status } from "../core/types"

/**
 * The host exposes `ctx.client.rpc(definition)`. The generated client types `events` twice: once
 * as the `events` RPC method and once as the event subscription helper. At runtime the helper
 * wins the property assignment, so this factory rebuilds a callable `events` method that falls
 * back to `rpc.call` when the host has shadowed it. Everything else is forwarded untouched.
 */
export interface KabanClientContext {
  readonly client: {
    rpc(definition: typeof AgentKabanRpc): unknown
  }
}

type EventPage = { events: EventView[]; next?: number }
type ChangedEvent = { type?: string; data?: { boardID?: string; kind?: string } }

export function createKabanClient(ctx: KabanClientContext): AgentKabanRpcClient {
  const host = (): AgentKabanRpcClient => ctx.client.rpc(AgentKabanRpc) as AgentKabanRpcClient

  const eventMethod = (input: { boardID: string; cursor?: number; limit?: number }): Promise<EventPage> => {
    const value = (host() as unknown as { events?: unknown }).events
    if (typeof value === "function") {
      return (value as (input: { boardID: string; cursor?: number; limit?: number }) => Promise<EventPage>)(input)
    }
    // The host's per-definition client shadows the `events` method with its event helper, so
    // call the raw RPC API to reach method named `events`.
    const raw = ctx.client as unknown as {
      rpc?: { call?: (input: { rpcID: string; method: string; input?: unknown }) => Promise<{ output?: unknown }> }
    }
    if (raw.rpc?.call) {
      return raw.rpc
        .call({ rpcID: AgentKabanRpc.id, method: "events", input })
        .then((result) => (result?.output ?? { events: [], next: undefined }) as EventPage)
    }
    return Promise.reject(new Error("AgentKaban is still starting: the events RPC is unavailable."))
  }

  const events = Object.assign(eventMethod, {
    on(name: "changed", listener: (event: ChangedEvent) => void): () => void {
      const client = host() as unknown as {
        events?: { on?: (name: string, handler: (event: ChangedEvent) => void) => () => void }
      }
      const subscribe = client.events?.on
      if (typeof subscribe !== "function") return () => {}
      return subscribe.call(client.events, name, listener)
    },
  })

  const forward = (name: string) => {
    return (input?: unknown) => {
      const client = host() as unknown as Record<string, unknown>
      const method = client[name]
      if (typeof method !== "function") {
        return Promise.reject(new Error("AgentKaban is still starting: " + name + " is unavailable."))
      }
      return (method as (value?: unknown) => Promise<unknown>).call(client, input)
    }
  }

  const client = new Proxy({} as AgentKabanRpcClient, {
    get(_target, property) {
      if (property === "events") return events
      if (typeof property !== "string") return undefined
      return forward(property)
    },
  })

  return client
}

/** Subscribe to the board `changed` event, tolerating a host that is still starting. */
export function subscribeChanged(
  client: AgentKabanRpcClient,
  listener: (change: { boardID: string; kind: string }) => void,
): () => void {
  try {
    const subscribe = (client.events as unknown as {
      on?: (name: string, handler: (event: ChangedEvent) => void) => () => void
    }).on
    if (typeof subscribe !== "function") return () => {}
    const off = subscribe.call(client.events, "changed", (event) => {
      const data = event?.data ?? (event as unknown as { boardID?: string; kind?: string })
      if (!data || typeof data.boardID !== "string") return
      listener({ boardID: data.boardID, kind: data.kind ?? "" })
    })
    return typeof off === "function" ? off : () => {}
  } catch {
    return () => {}
  }
}

/* ── Pure helpers ──────────────────────────────────────────────────────── */

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/** The final path segment, for Windows and POSIX paths. */
export function dirName(path: string): string {
  const parts = String(path ?? "")
    .split(/[\\/]/)
    .filter(Boolean)
  return parts[parts.length - 1] || String(path ?? "")
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === "string") return error
  if (error && typeof error === "object" && "message" in error) return String((error as { message: unknown }).message)
  return String(error)
}

const directoryKey = (path: string): string => {
  const normalized = path.replace(/[\\/]+/g, "/").replace(/\/+$/, "")
  return normalized ? normalized.toLowerCase() : "/"
}

/** Join directory lists, dropping blanks and case-insensitive duplicates while keeping the first spelling. */
export function mergeDirectories(
  ...groups: ReadonlyArray<readonly (string | undefined | null)[] | undefined | null>
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const group of groups) {
    for (const value of group ?? []) {
      if (typeof value !== "string") continue
      const path = value.trim()
      if (!path) continue
      const key = directoryKey(path)
      if (!key || seen.has(key)) continue
      seen.add(key)
      const isRoot = path === "/" || /^[A-Za-z]:[\\/]$/.test(path)
      result.push(isRoot ? path : path.replace(/[\\/]+$/, ""))
    }
  }
  return result
}

export function sameDirectory(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false
  return directoryKey(left.trim()) === directoryKey(right.trim())
}

export function shortID(id: string): string {
  return String(id ?? "").slice(0, 8)
}

export function boardName(board: Pick<BoardSummaryView, "project" | "directory">): string {
  return board.project?.trim() || dirName(board.directory) || "board"
}

const BOARD_STATUS_RANK: Record<BoardSummaryView["status"], number> = {
  active: 0,
  paused: 1,
  archived: 2,
}

/** Active before paused before archived, then by work that needs attention. */
export function compareBoards(left: BoardSummaryView, right: BoardSummaryView): number {
  return (
    BOARD_STATUS_RANK[left.status] - BOARD_STATUS_RANK[right.status] ||
    right.waitingLead - left.waitingLead ||
    right.running - left.running ||
    right.updatedAt - left.updatedAt ||
    compare(boardName(left).toLowerCase(), boardName(right).toLowerCase()) ||
    compare(left.id, right.id)
  )
}

export function sortBoards(boards: readonly BoardSummaryView[]): BoardSummaryView[] {
  return [...boards].sort(compareBoards)
}

/** Merge board pages, keeping the freshest row for each id and sorting the result. */
export function mergeBoards(...groups: ReadonlyArray<readonly BoardSummaryView[] | undefined | null>): BoardSummaryView[] {
  const byID = new Map<string, BoardSummaryView>()
  for (const group of groups) {
    for (const board of group ?? []) {
      const current = byID.get(board.id)
      if (!current || board.updatedAt >= current.updatedAt) byID.set(board.id, board)
    }
  }
  return sortBoards([...byID.values()])
}

/** The dot status for a board row; paused boards read as cancelled to avoid a false "running" signal. */
export function boardDotStatus(board: BoardSummaryView): Status {
  if (board.status === "paused") return "cancelled"
  if (board.waitingLead > 0) return "waiting_lead"
  if (board.running > 0) return "running"
  if (board.failed > 0) return "failed"
  if (board.done > 0) return "done"
  return "pending"
}

export function isCorruptBoard(board: Pick<BoardSummaryView, "status" | "pausedReason">): boolean {
  if (board.status !== "paused") return false
  return /corrupt|snapshot|log|integrity|unknown event|invalid|mismatch/i.test(board.pausedReason ?? "")
}

export function statusLabel(status: Status | string): string {
  const value = String(status ?? "")
  if (!value) return "unknown"
  return value
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "0"
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) {
    const number = value / 1_000
    return (number < 10 ? number.toFixed(1) : String(Math.round(number))).replace(/\.0$/, "") + "k"
  }
  const number = value / 1_000_000
  return (number < 10 ? number.toFixed(1) : String(Math.round(number))).replace(/\.0$/, "") + "m"
}

export function formatCost(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0.00"
  if (value < 0.01) return "<$0.01"
  return "$" + value.toFixed(2)
}

/** Budget fill percentage; undefined when no cap is configured, so the meter is omitted. */
export function budgetPercentage(spent: number, cap: number): number | undefined {
  if (!Number.isFinite(cap) || cap <= 0) return undefined
  if (!Number.isFinite(spent) || spent <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((spent / cap) * 100)))
}

export function formatClock(at: number, timeZone?: string): string {
  if (!Number.isFinite(at)) return "--:--"
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
      timeZone,
    }).format(new Date(at))
  } catch {
    return new Date(at).toISOString().slice(11, 19)
  }
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000))
  if (seconds < 60) return seconds + "s"
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return minutes + "m " + String(seconds % 60).padStart(2, "0") + "s"
  const hours = Math.floor(minutes / 60)
  return hours + "h " + String(minutes % 60).padStart(2, "0") + "m"
}

export function formatUntil(at: number, now: number): string {
  if (!Number.isFinite(at)) return "unknown"
  if (at <= now) return "expired"
  return "in " + formatDuration(at - now)
}

export function formatRelative(at: number, now: number): string {
  if (!Number.isFinite(at)) return "unknown"
  if (at > now) return "in " + formatDuration(at - now)
  const elapsed = now - at
  if (elapsed < 45_000) return "just now"
  if (elapsed < 60 * 60_000) return Math.max(1, Math.round(elapsed / 60_000)) + "m ago"
  if (elapsed < 24 * 60 * 60_000) return Math.round(elapsed / 3_600_000) + "h ago"
  return Math.round(elapsed / 86_400_000) + "d ago"
}

export function sortEventsNewestFirst(events: readonly EventView[]): EventView[] {
  return [...events].sort((left, right) => right.seq - left.seq || right.at - left.at)
}

/**
 * Merge event pages without duplicates, newest first. The merged history is deliberately
 * unbounded: capping it here made the event RPC cursor stop advancing and hid all history
 * after the newest 200 records. The DOM still renders a bounded window (MAX_EVENTS).
 */
export function mergeEvents(
  ...groups: ReadonlyArray<readonly EventView[] | undefined | null>
): EventView[] {
  const bySeq = new Map<number, EventView>()
  for (const group of groups) {
    for (const event of group ?? []) {
      const current = bySeq.get(event.seq)
      if (!current || event.at >= current.at) bySeq.set(event.seq, event)
    }
  }
  return sortEventsNewestFirst([...bySeq.values()])
}

/** Maximum event rows kept in the DOM; the merge buffer may hold more history. */
export const MAX_EVENTS = 200

/**
 * Lead-attention events per UI.md. Status transitions to waiting_lead/failed, questions,
 * halts, paused boards and verification failures are immediate; notes and budget are not.
 */
export function isImmediateEvent(event: Pick<EventView, "type" | "text">): boolean {
  const type = event?.type ?? ""
  const text = event?.text ?? ""
  if (!type) return false
  if (type === "budget") return false
  if (type === "board.status") return /\bpaused\b/i.test(text)
  if (type === "task.status") return /\bwaiting_lead\b|\bfailed\b/i.test(text)
  if (type === "task.note") {
    const kind = text.split(":", 1)[0]?.trim().toLowerCase()
    if (kind === "error") return true
    if (kind === "message") return /\b(question|answer needed|blocked|verification failed)\b/i.test(text)
    if (kind === "note" || kind === "finding" || kind === "log") return false
    return /\b(question|answer needed|blocked|verification failed|halted|paused)\b/i.test(text)
  }
  if (type === "task.patch") return /\b(question|verification failed|failed)\b/i.test(text)
  return false
}

/** One-line event summary used by table-oriented tests and compact host surfaces. */
export function eventLine(event: Pick<EventView, "type" | "text">): string {
  return event.text ? event.type + " · " + event.text : event.type
}

export function newIdempotencyKey(prefix = "gui"): string {
  const random = globalThis.crypto?.randomUUID?.()
  if (random) return prefix + ":" + random
  return prefix + ":" + Date.now().toString(36) + ":" + Math.random().toString(36).slice(2, 10)
}
