import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import type { BoardSummaryView, EventView } from "../src/rpc"
import {
  MAX_EVENTS,
  boardDotStatus,
  budgetPercentage,
  dirName,
  errorText,
  eventLine,
  formatClock,
  formatCost,
  formatDuration,
  formatRelative,
  formatTokens,
  formatUntil,
  isCorruptBoard,
  isImmediateEvent,
  mergeBoards,
  mergeDirectories,
  mergeEvents,
  sameDirectory,
  shortID,
  sortBoards,
  statusLabel,
  createKabanClient,
  subscribeChanged,
} from "../src/gui/client"

const board = (patch: Partial<BoardSummaryView> = {}): BoardSummaryView => ({
  id: "board-1",
  directory: "C:\\work\\one",
  project: "one",
  status: "active",
  preset: "balanced",
  counts: { pending: 0, ready: 0, running: 0, waiting_lead: 0, done: 0, failed: 0, cancelled: 0 },
  running: 0,
  waitingLead: 0,
  pending: 0,
  done: 0,
  failed: 0,
  createdAt: 1,
  updatedAt: 1,
  budget: { tokens: 0, cost_usd: 0, tasks: 0 },
  eventCount: 0,
  ...patch,
})

const event = (seq: number, patch: Partial<EventView> = {}): EventView => ({
  seq,
  at: 1_000 + seq,
  type: "task.status",
  actor: "engine",
  text: "running -> waiting_lead (asked)",
  ...patch,
})

describe("client helpers", () => {
  it("extracts names from Windows and POSIX directories", () => {
    expect(dirName("C:\\Users\\daved\\project")).toBe("project")
    expect(dirName("/home/daved/project/")).toBe("project")
    expect(dirName("")).toBe("")
  })

  it("formats errors from Error, strings and objects", () => {
    expect(errorText(new Error("boom"))).toBe("boom")
    expect(errorText("plain")).toBe("plain")
    expect(errorText({ message: "shaped" })).toBe("shaped")
  })

  it("merges directories case-insensitively and keeps first spelling", () => {
    expect(
      mergeDirectories(
        ["C:\\Work\\One\\", "c:/work/one", undefined, "  "],
        ["/home/daved/two/", "/HOME/DAVED/TWO"],
      ),
    ).toEqual(["C:\\Work\\One", "/home/daved/two"])
    expect(mergeDirectories(["C:\\", "C:/"])).toEqual(["C:\\"])
    expect(mergeDirectories(["/", "/"])).toEqual(["/"])
    expect(sameDirectory("C:\\Work\\One", "c:/work/one/")).toBe(true)
    expect(sameDirectory("", "c:/work")).toBe(false)
  })

  it("sorts boards active, paused, archived then by attention", () => {
    const archived = board({ id: "archived", status: "archived", updatedAt: 99 })
    const paused = board({ id: "paused", status: "paused", waitingLead: 9 })
    const waiting = board({ id: "waiting", waitingLead: 3, updatedAt: 2 })
    const running = board({ id: "running", running: 3, updatedAt: 3 })
    expect(sortBoards([archived, running, paused, waiting]).map((value) => value.id)).toEqual([
      "waiting",
      "running",
      "paused",
      "archived",
    ])
  })

  it("merges board pages by id, keeping the freshest summary", () => {
    const older = board({ id: "a", updatedAt: 1, running: 0 })
    const newer = board({ id: "a", updatedAt: 2, running: 4 })
    const other = board({ id: "b", updatedAt: 1 })
    const merged = mergeBoards([older], [other, newer])
    expect(merged).toHaveLength(2)
    expect(merged.find((value) => value.id === "a")?.running).toBe(4)
  })

  it("derives board dot status without inventing status names", () => {
    expect(boardDotStatus(board({ status: "paused", running: 2 }))).toBe("cancelled")
    expect(boardDotStatus(board({ waitingLead: 1 }))).toBe("waiting_lead")
    expect(boardDotStatus(board({ running: 1 }))).toBe("running")
    expect(boardDotStatus(board({ failed: 1 }))).toBe("failed")
    expect(boardDotStatus(board({ done: 1 }))).toBe("done")
    expect(boardDotStatus(board())).toBe("pending")
  })

  it("detects corrupt paused boards", () => {
    expect(isCorruptBoard(board({ status: "paused", pausedReason: "LogCorruptError: invalid JSON" }))).toBe(true)
    expect(isCorruptBoard(board({ status: "paused", pausedReason: "halted by lead" }))).toBe(false)
    expect(isCorruptBoard(board({ status: "active", pausedReason: "corrupt" }))).toBe(false)
  })

  it("formats tokens, cost and budget percentages", () => {
    expect(formatTokens(0)).toBe("0")
    expect(formatTokens(999)).toBe("999")
    expect(formatTokens(1_000)).toBe("1k")
    expect(formatTokens(1_500)).toBe("1.5k")
    expect(formatTokens(12_000)).toBe("12k")
    expect(formatTokens(1_500_000)).toBe("1.5m")
    expect(formatCost(0)).toBe("$0.00")
    expect(formatCost(0.005)).toBe("<$0.01")
    expect(formatCost(1.2)).toBe("$1.20")
    expect(budgetPercentage(0, 200)).toBe(0)
    expect(budgetPercentage(50, 200)).toBe(25)
    expect(budgetPercentage(300, 200)).toBe(100)
    expect(budgetPercentage(50, 0)).toBeUndefined()
    expect(budgetPercentage(50, -1)).toBeUndefined()
  })

  it("formats clocks, durations and relative times in tabular form", () => {
    const at = Date.UTC(2026, 0, 1, 12, 34, 56)
    expect(formatClock(at, "UTC")).toBe("12:34:56")
    expect(formatDuration(45_000)).toBe("45s")
    expect(formatDuration(125_000)).toBe("2m 05s")
    expect(formatDuration(3_723_000)).toBe("1h 02m")
    expect(formatUntil(at - 1, at)).toBe("expired")
    expect(formatUntil(at + 65_000, at)).toBe("in 1m 05s")
    expect(formatRelative(at - 10_000, at)).toBe("just now")
    expect(formatRelative(at - 120_000, at)).toBe("2m ago")
  })

  it("capitalises status names", () => {
    expect(statusLabel("waiting_lead")).toBe("Waiting Lead")
    expect(statusLabel("done")).toBe("Done")
    expect(statusLabel("")).toBe("unknown")
    expect(shortID("abcdefghij")).toBe("abcdefgh")
  })

  it("classifies immediate events from type and status text", () => {
    expect(isImmediateEvent(event(1))).toBe(true)
    expect(isImmediateEvent(event(2, { text: "running -> failed" }))).toBe(true)
    expect(isImmediateEvent(event(3, { type: "board.status", text: "board paused (budget)" }))).toBe(true)
    expect(isImmediateEvent(event(4, { type: "task.note", text: "error: verification failed" }))).toBe(true)
    expect(isImmediateEvent(event(5, { type: "task.note", text: "note: a deferred observation" }))).toBe(false)
    expect(isImmediateEvent(event(5, { type: "task.note", text: "note: blocked on the API key" }))).toBe(false)
    expect(isImmediateEvent(event(5, { type: "task.note", text: "message: blocked, need a decision" }))).toBe(true)
    expect(isImmediateEvent(event(6, { type: "budget", text: "budget +120 tokens" }))).toBe(false)
    expect(isImmediateEvent(event(7, { type: "task.note", text: "question: choose a strategy" }))).toBe(true)
    expect(isImmediateEvent(event(8, { type: "task.patch", text: "updated question" }))).toBe(true)
    expect(isImmediateEvent(event(9, { type: "task.status", text: "pending -> ready" }))).toBe(false)
  })

  it("formats an event line and merges pages newest first without duplicates", () => {
    expect(eventLine(event(1))).toBe("task.status · running -> waiting_lead (asked)")
    const merged = mergeEvents([event(2), event(1)], [event(2, { text: "newer" })], [event(3)])
    expect(merged.map((value) => value.seq)).toEqual([3, 2, 1])
    expect(merged[1].text).toBe("newer")
  })

  it("keeps event history beyond the DOM window and dedupes overlapping pages", () => {
    const total = MAX_EVENTS + 75
    const firstPage = Array.from({ length: 120 }, (_, index) => event(index + 1))
    const secondPage = Array.from({ length: 150 }, (_, index) => event(index + 51))
    const merged = mergeEvents(firstPage, secondPage)
    expect(merged).toHaveLength(200)
    expect(merged.map((value) => value.seq)).toEqual(
      Array.from({ length: 200 }, (_, index) => 200 - index),
    )

    const history = Array.from({ length: total }, (_, index) =>
      event(index + 1, { text: "first pass " + index }),
    )
    const replay = history.map((value) => event(value.seq, { text: "newer pass " + value.seq }))
    const all = mergeEvents(history, replay)
    expect(all).toHaveLength(total)
    expect(all[0].seq).toBe(total)
    expect(all[total - 1].seq).toBe(1)
    expect(all[0].text).toBe("newer pass " + total)
  })
})


describe("rpc client factory", () => {
  it("forwards methods and restores the shadowed events method through rpc.call", async () => {
    const calls: unknown[] = []
    const listeners: Array<(event: unknown) => void> = []
    const raw = {
      boards: async (input: unknown) => ({ boards: [], input }),
      events: {
        on: (_name: string, handler: (event: unknown) => void) => {
          listeners.push(handler)
          return () => {
            listeners.pop()
          }
        },
      },
    }
    const request = async (input: unknown) => {
      calls.push(input)
      return { output: { events: [event(7)], next: 3 } }
    }
    const rpc = Object.assign((_definition: unknown) => raw, { call: request })
    const client = createKabanClient({ client: { rpc } })

    expect(await client.boards({ directory: "C:\\work" })).toMatchObject({ boards: [] })
    expect(await client.events({ boardID: "board-1", limit: 50 })).toMatchObject({
      next: 3,
      events: [{ seq: 7 }],
    })
    expect(calls[0]).toMatchObject({ rpcID: "agentkaban.board", method: "events" })

    const seen: string[] = []
    const off = subscribeChanged(client, (change) => seen.push(change.boardID + ":" + change.kind))
    listeners[0]?.({ type: "rpc.agentkaban.board.changed", data: { boardID: "board-1", kind: "task" } })
    expect(seen).toEqual(["board-1:task"])
    off()
  })

  it("keeps changed subscription safe when the host has no event stream", () => {
    const client = createKabanClient({ client: { rpc: () => ({}) } })
    expect(() => subscribeChanged(client, () => {})()).not.toThrow()
  })
})

describe("gui app change handling", () => {
  const source = readFileSync("src/gui/app.tsx", "utf8")
  const between = (start: string, end: string): string => {
    const from = source.indexOf(start)
    expect(from).toBeGreaterThanOrEqual(0)
    const to = source.indexOf(end, from)
    expect(to).toBeGreaterThan(from)
    return source.slice(from, to)
  }

  it("refreshes the changed board instead of reloading every host directory", () => {
    const onChanged = between("const onChanged", "onMount(() =>")
    expect(onChanged).toContain("change.boardID")
    expect(onChanged).toContain("refreshChanged()")
    expect(onChanged).not.toContain("loadAll(")

    const refresh = between("const refreshChanged", "const onChanged")
    expect(refresh).toContain("loadBoard(selected, false)")
    expect(refresh).toContain("api.boards({ directory })")
    expect(refresh).not.toContain("loadAll(")
  })

  it("still performs full host discovery on first load and manual refresh", () => {
    expect(source).toContain("void loadAll(true)")
    expect(source).toContain("void loadAll(false)")
  })

  it("keeps paging available after the DOM event window fills", () => {
    const hasMore = between("const hasMore", "\n")
    expect(hasMore).toContain("nextCursor() !== undefined")
    expect(hasMore).not.toContain("MAX_EVENTS")
  })

  it("advances the history cursor on incremental board reloads", () => {
    const load = between("const loadBoard = async", "const loadAll = async")
    expect(load).toContain("const cursor = initial ? 1 : (nextCursor() ?? 1)")
    expect(load).toContain("api.events({ boardID: id, cursor, limit: 100 })")
    expect(load).toContain("if (page) setNextCursor(page.next)")
  })
})
