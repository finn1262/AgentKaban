import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { presetConfig } from "../src/core/config"
import type { KabanEvent } from "../src/core/events"
import { EventLog, LogCorruptError } from "../src/store/log"

const io = vi.hoisted(() => ({ opens: 0, syncs: 0 }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      io.opens += 1
      return {
        writeFile: (...writeArgs: Parameters<typeof handle.writeFile>) => handle.writeFile(...writeArgs),
        sync: async (): Promise<void> => {
          io.syncs += 1
          await handle.sync()
        },
        close: (): Promise<void> => handle.close(),
      } as Awaited<ReturnType<typeof actual.open>>
    },
  }
})

const TMP_ROOT = join(process.cwd(), "test", ".tmp")
const CREATED_AT = 1_700_000_000_000

let dir: string
let file: string

beforeEach(async () => {
  await mkdir(TMP_ROOT, { recursive: true })
  dir = await mkdtemp(join(TMP_ROOT, "log-"))
  file = join(dir, "events.jsonl")
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

function boardCreated(seq = 1): KabanEvent {
  return {
    type: "board.created",
    seq,
    at: CREATED_AT + seq,
    actor: "system",
    data: {
      id: "ses_lead",
      directory: "C:/project",
      preset: "balanced",
      config: presetConfig("balanced"),
    },
  }
}

function note(seq: number, text = "note " + seq): KabanEvent {
  return {
    type: "task.note",
    seq,
    at: CREATED_AT + seq,
    actor: "lead",
    task: "T-1",
    data: { text, kind: "note" },
  }
}

async function corruption(log: EventLog): Promise<LogCorruptError> {
  try {
    await log.readAll()
  } catch (error) {
    expect(error).toBeInstanceOf(LogCorruptError)
    return error as LogCorruptError
  }
  throw new Error("expected readAll to throw LogCorruptError")
}

describe("EventLog", () => {
  it("round-trips events through append and readAll", async () => {
    const log = new EventLog(join(dir, "nested", "events.jsonl"))
    const first = boardCreated(1)
    const second = note(2)
    await log.append(first)
    await log.append(second)
    await log.close()

    const result = await log.readAll()
    expect(result.events).toEqual([first, second])
    expect(result.warnings).toEqual([])
    expect(result.truncatedTail).toBe(false)
  })

  it("returns an empty log for a missing file", async () => {
    const result = await new EventLog(file).readAll()
    expect(result).toEqual({ events: [], warnings: [], truncatedTail: false })
  })

  it("drops a truncated final line with a warning", async () => {
    const log = new EventLog(file)
    await log.append(boardCreated(1))
    await appendFile(file, '{"type":"task.note","seq":2', "utf8")

    const result = await log.readAll()
    expect(result.events).toEqual([boardCreated(1)])
    expect(result.truncatedTail).toBe(true)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain("line 2")
  })

  it("drops an unterminated final line even when it parses", async () => {
    await writeFile(file, JSON.stringify(boardCreated(1)), "utf8")
    const result = await new EventLog(file).readAll()
    expect(result.events).toEqual([])
    expect(result.truncatedTail).toBe(true)
    expect(result.warnings).toHaveLength(1)
  })

  it("throws LogCorruptError with the 1-based line of a corrupt middle line", async () => {
    const log = new EventLog(file)
    await log.append(boardCreated(1))
    await appendFile(file, '{"type":\n', "utf8")
    await log.append(note(3))

    const error = await corruption(log)
    expect(error.line).toBe(2)
    expect(error.message).toContain("line 2")
  })

  it("throws LogCorruptError for an unknown event type", async () => {
    await writeFile(
      file,
      JSON.stringify({ type: "task.teleport", seq: 1, at: CREATED_AT, actor: "system", data: {} }) + "\n",
      "utf8",
    )

    const error = await corruption(new EventLog(file))
    expect(error.line).toBe(1)
    expect(error.message).toContain("task.teleport")
    expect(error.message).toContain("line 1")
  })

  it("throws LogCorruptError for a known type with a bad shape", async () => {
    await writeFile(
      file,
      JSON.stringify({ type: "task.note", seq: "one", at: CREATED_AT, actor: "lead", data: {} }) + "\n",
      "utf8",
    )

    const error = await corruption(new EventLog(file))
    expect(error.line).toBe(1)
    expect(error.message).toContain("line 1")
  })

  it("keeps appended events after reopening the log", async () => {
    const first = new EventLog(file)
    await first.append(boardCreated(1))
    await first.close()

    const reopened = new EventLog(file)
    expect((await reopened.readAll()).events).toEqual([boardCreated(1)])
    await reopened.append(note(2))
    await reopened.close()

    const again = new EventLog(file)
    expect((await again.readAll()).events).toEqual([boardCreated(1), note(2)])
  })

  it("serializes concurrent appends into fully parseable lines", async () => {
    const log = new EventLog(file)
    const events = Array.from({ length: 40 }, (_, index) => note(index + 1))
    await Promise.all(events.map((event) => log.append(event)))
    await log.close()

    const result = await log.readAll()
    expect(result.events).toEqual(events)
    expect(result.warnings).toEqual([])
    expect(result.truncatedTail).toBe(false)

    const text = await readFile(file, "utf8")
    expect(text.endsWith("\n")).toBe(true)
    expect(text.split("\n").filter((line) => line.length > 0)).toHaveLength(events.length)
  })

  it("writes appendMany as one buffered open and one fsync", async () => {
    const log = new EventLog(file)
    const events = [boardCreated(1), note(2), note(3)]
    const opensBefore = io.opens
    const syncsBefore = io.syncs

    await log.appendMany(events)

    expect(io.opens - opensBefore).toBe(1)
    expect(io.syncs - syncsBefore).toBe(1)
    expect((await log.readAll()).events).toEqual(events)

    const text = await readFile(file, "utf8")
    expect(text.endsWith("\n")).toBe(true)
    expect(text.split("\n").filter((line) => line.length > 0)).toHaveLength(3)
  })

  it("treats an empty appendMany batch as a no-op", async () => {
    const log = new EventLog(file)
    const opensBefore = io.opens
    const syncsBefore = io.syncs

    await log.appendMany([])

    expect(io.opens).toBe(opensBefore)
    expect(io.syncs).toBe(syncsBefore)
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("replaceAll atomically swaps the log and can empty it", async () => {
    const log = new EventLog(file)
    await log.appendMany([boardCreated(1), note(2)])

    await log.replaceAll([note(5)])
    expect((await log.readAll()).events).toEqual([note(5)])
    expect((await readdir(dir)).filter((name) => name.includes(".tmp"))).toEqual([])

    await log.replaceAll([])
    expect((await log.readAll()).events).toEqual([])
    expect(await readFile(file, "utf8")).toBe("")
    expect((await readdir(dir)).filter((name) => name.includes(".tmp"))).toEqual([])
  })

  it("close waits for pending appends", async () => {
    const log = new EventLog(file)
    const pending = log.append(boardCreated(1))
    await log.close()
    await expect(pending).resolves.toBeUndefined()
    expect((await log.readAll()).events).toHaveLength(1)
  })

  it("strips a UTF-8 BOM and tolerates CRLF line endings", async () => {
    await writeFile(file, "\uFEFF" + JSON.stringify(boardCreated(1)) + "\r\n", "utf8")
    const result = await new EventLog(file).readAll()
    expect(result.events).toEqual([boardCreated(1)])
    expect(result.truncatedTail).toBe(false)
    expect(result.warnings).toEqual([])
  })
})
