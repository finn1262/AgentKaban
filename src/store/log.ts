import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { KNOWN_EVENT_TYPES, isKabanEvent, type KabanEvent } from "../core/events"

const RENAME_ATTEMPTS = 8
const RENAME_RETRY_MS = 10
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])

let tempCounter = 0

const errorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = errorCode(error)
      if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === RENAME_ATTEMPTS - 1) throw error
      await delay(RENAME_RETRY_MS * (attempt + 1))
    }
  }
}

export class LogCorruptError extends Error {
  readonly line?: number

  constructor(message: string, line?: number) {
    super(message)
    this.name = "LogCorruptError"
    this.line = line
  }
}

export interface ReadLogResult {
  events: KabanEvent[]
  warnings: string[]
  truncatedTail: boolean
}

/**
 * Append-only JSONL event log. One event per line. `appendMany` writes the whole
 * batch with one open/write/fsync so callers do not pay per-event I/O.
 * Reads fail closed on corruption; only an unterminated final line is tolerated
 * (it is dropped as a truncated write).
 */
export class EventLog {
  readonly file: string
  private queue: Promise<void> = Promise.resolve()

  constructor(file: string) {
    this.file = file
  }

  async readAll(): Promise<ReadLogResult> {
    await this.queue
    const warnings: string[] = []
    let text: string
    try {
      text = await readFile(this.file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { events: [], warnings, truncatedTail: false }
      }
      throw error
    }
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    if (text.length === 0) return { events: [], warnings, truncatedTail: false }

    const terminated = text.endsWith("\n")
    const lines = text.split("\n")
    let truncatedTail = false
    if (terminated) {
      lines.pop()
    } else {
      lines.pop()
      truncatedTail = true
      warnings.push("dropped truncated final line " + (lines.length + 1) + " (no trailing newline)")
    }

    const events: KabanEvent[] = []
    for (let index = 0; index < lines.length; index += 1) {
      const lineNumber = index + 1
      const line = lines[index].endsWith("\r") ? lines[index].slice(0, -1) : lines[index]
      if (line.trim().length === 0) {
        throw new LogCorruptError("empty log line " + lineNumber, lineNumber)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        throw new LogCorruptError("invalid JSON at line " + lineNumber, lineNumber)
      }
      if (!isKabanEvent(parsed)) {
        const type = (parsed as { type?: unknown } | null)?.type
        if (typeof type === "string" && !(KNOWN_EVENT_TYPES as readonly string[]).includes(type)) {
          throw new LogCorruptError("unknown event type \"" + type + "\" at line " + lineNumber, lineNumber)
        }
        throw new LogCorruptError("invalid event shape at line " + lineNumber, lineNumber)
      }
      events.push(parsed)
    }
    return { events, warnings, truncatedTail }
  }

  /**
   * Appends are serialized through a promise queue so concurrent callers never
   * interleave partial lines. Each append opens, writes one line, fsyncs, closes.
   */
  append(event: KabanEvent): Promise<void> {
    return this.appendMany([event])
  }

  /**
   * Append a batch with one open, one buffered write and one fsync. An empty batch
   * is a no-op and does not touch the file.
   */
  appendMany(events: KabanEvent[]): Promise<void> {
    if (!Array.isArray(events)) return Promise.reject(new Error("EventLog.appendMany requires an array of events"))
    if (events.length === 0) return Promise.resolve()
    const next = this.queue.then(() => this.writeLines(events))
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * Atomically replace the whole log with `events` (temp file -> fsync -> rename).
   * Used by snapshot-based archive rotation to trim the active tail in one step.
   */
  replaceAll(events: KabanEvent[]): Promise<void> {
    if (!Array.isArray(events)) return Promise.reject(new Error("EventLog.replaceAll requires an array of events"))
    const next = this.queue.then(() => this.writeAll(events))
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async close(): Promise<void> {
    await this.queue
  }

  private async writeLines(events: KabanEvent[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const text = events.map((event) => JSON.stringify(event) + "\n").join("")
    const handle = await open(this.file, "a")
    try {
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  private async writeAll(events: KabanEvent[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    tempCounter += 1
    const temp = join(dirname(this.file), "." + basename(this.file) + "." + process.pid + "." + tempCounter + ".tmp")
    let handle: FileHandle | undefined
    try {
      handle = await open(temp, "w")
      if (events.length > 0) {
        await handle.writeFile(events.map((event) => JSON.stringify(event) + "\n").join(""), "utf8")
      }
      await handle.sync()
      await handle.close()
      handle = undefined
      await renameWithRetry(temp, this.file)
    } catch (error) {
      if (handle) await handle.close().catch(() => undefined)
      await unlink(temp).catch(() => undefined)
      throw error
    }
  }
}
