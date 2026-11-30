import { mkdir, open, readFile } from "node:fs/promises"
import { dirname } from "node:path"
import { KNOWN_EVENT_TYPES, isKabanEvent, type KabanEvent } from "../core/events"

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
 * Append-only JSONL event log. One event per line, fsynced on every append.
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
    const next = this.queue.then(() => this.writeLine(event))
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async close(): Promise<void> {
    await this.queue
  }

  private async writeLine(event: KabanEvent): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const handle = await open(this.file, "a")
    try {
      await handle.writeFile(JSON.stringify(event) + "\n", "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
  }
}
