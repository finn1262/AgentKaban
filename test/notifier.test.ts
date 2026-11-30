import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Notifier, type Notice } from "../src/engine/notifier"

interface Delivery {
  boardID: string
  text: string
}

function build(options: { debounce_ms?: number; idle?: (boardID: string) => boolean } = {}) {
  const deliveries: Delivery[] = []
  let clock = 1_000
  const notifier = new Notifier({
    now: () => clock,
    debounce_ms: options.debounce_ms ?? 2_000,
    isLeadIdle: options.idle ?? (() => true),
    deliver: async (boardID, text) => {
      deliveries.push({ boardID, text })
    },
  })
  return {
    notifier,
    deliveries,
    at(ms: number) {
      clock = ms
    },
    advance(ms: number) {
      clock += ms
    },
  }
}

const notice = (boardID: string, text: string, priority: Notice["priority"] = "deferred", at = 1_000): Notice => ({
  boardID,
  at,
  priority,
  text,
})

const block = (boardID: string, seconds: string, ...lines: string[]): string =>
  "<kaban_event board=" + boardID + " t=+" + seconds + "s>\n" + lines.join("\n") + "\n</kaban_event>"

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("Notifier", () => {
  it("coalesces a deferred burst into one delivery inside the debounce window", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "one"))
    harness.notifier.push(notice("b1", "two"))
    harness.notifier.push(notice("b1", "three"))

    await vi.advanceTimersByTimeAsync(1_999)
    expect(harness.deliveries).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "one", "two", "three") }])

    harness.notifier.dispose()
  })

  it("delivers immediate notices on the next macrotask and merges same-tick pushes", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "ping", "immediate"))
    harness.notifier.push(notice("b1", "pong", "immediate"))
    expect(harness.deliveries).toEqual([])

    await vi.advanceTimersByTimeAsync(0)
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "ping", "pong") }])

    harness.notifier.dispose()
  })

  it("keeps immediate and deferred batches on their own schedules", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "slow"))
    harness.notifier.push(notice("b1", "fast", "immediate"))

    await vi.advanceTimersByTimeAsync(0)
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "fast") }])

    await vi.advanceTimersByTimeAsync(1_999)
    expect(harness.deliveries).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(1)
    expect(harness.deliveries).toEqual([
      { boardID: "b1", text: block("b1", "0", "fast") },
      { boardID: "b1", text: block("b1", "0", "slow") },
    ])

    harness.notifier.dispose()
  })

  it("buffers for drain when the lead is not idle", async () => {
    const harness = build({ idle: () => false })
    harness.notifier.push(notice("b1", "one"))
    harness.notifier.push(notice("b1", "two"))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.deliveries).toEqual([])

    const drained = harness.notifier.drain("b1")
    expect(drained.map((item) => item.text)).toEqual(["one", "two"])
    expect(harness.notifier.drain("b1")).toEqual([])

    harness.notifier.dispose()
  })

  it("drain clears pending notices and their timers", async () => {
    const harness = build({ idle: () => false })
    harness.notifier.push(notice("b1", "early"))
    harness.notifier.push(notice("b1", "fast", "immediate"))

    expect(harness.notifier.drain("b1").map((item) => item.text)).toEqual(["early", "fast"])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.deliveries).toEqual([])

    harness.notifier.dispose()
  })

  it("flush delivers buffered notices even when the lead is not idle", async () => {
    const harness = build({ idle: () => false })
    harness.notifier.push(notice("b1", "one"))
    harness.notifier.push(notice("b1", "two"))

    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.deliveries).toEqual([])

    await harness.notifier.flush("b1")
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "one", "two") }])
    expect(harness.notifier.drain("b1")).toEqual([])

    harness.notifier.dispose()
  })

  it("flush delivers pending notices without waiting for the debounce", async () => {
    const harness = build({ idle: () => false })
    harness.notifier.push(notice("b1", "now"))

    await harness.notifier.flush("b1")
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "now") }])

    await vi.advanceTimersByTimeAsync(5_000)
    expect(harness.deliveries).toHaveLength(1)

    harness.notifier.dispose()
  })

  it("keeps boards isolated", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "a"))
    harness.notifier.push(notice("b2", "b"))
    harness.notifier.push(notice("b1", "c", "immediate"))

    await vi.advanceTimersByTimeAsync(0)
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "0", "c") }])

    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.deliveries).toEqual([
      { boardID: "b1", text: block("b1", "0", "c") },
      { boardID: "b1", text: block("b1", "0", "a") },
      { boardID: "b2", text: block("b2", "0", "b") },
    ])

    harness.notifier.dispose()
  })

  it("stamps the block with elapsed seconds since the burst started", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "slow", "deferred", 1_000))
    harness.at(3_500)

    await vi.advanceTimersByTimeAsync(2_000)
    expect(harness.deliveries).toEqual([{ boardID: "b1", text: block("b1", "2.5", "slow") }])

    harness.notifier.dispose()
  })

  it("dispose cancels timers and ignores later pushes", async () => {
    const harness = build()
    harness.notifier.push(notice("b1", "deferred"))
    harness.notifier.push(notice("b2", "immediate", "immediate"))

    harness.notifier.dispose()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(harness.deliveries).toEqual([])

    harness.notifier.push(notice("b1", "late"))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(harness.deliveries).toEqual([])
    expect(harness.notifier.drain("b1")).toEqual([])
  })
})
