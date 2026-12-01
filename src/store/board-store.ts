import { randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, truncate, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { presetConfig } from "../core/config"
import { isKabanEvent, type KabanEvent } from "../core/events"
import { confinePath, displayPath } from "../core/paths"
import { reduce } from "../core/reducer"
import type { Board } from "../core/types"
import { renderBoardMarkdown } from "./export-md"
import { EventLog, LogCorruptError } from "./log"
import { recover } from "./recovery"
import { readSnapshot, writeSnapshot } from "./snapshot"

export interface BoardStoreOptions {
  /** Lead session id; also the board key and directory name. */
  boardID: string
  /** Project root. The board lives in <directory>/.agentkaban/boards/<boardID>/. */
  directory: string
  now?: () => number
  /** Snapshot after this many appended events. Default 50. */
  snapshotEvery?: number
  /** Snapshot after this many milliseconds. Default 30_000. */
  snapshotIntervalMs?: number
  /** Debounce board.md writes by this many milliseconds. Default 250. */
  markdownDebounceMs?: number
  /**
   * Move events covered by the latest snapshot into the archive once this many
   * events have accumulated in the active log. Default 200.
   */
  archiveEvery?: number
  /** Keep at most this many events in the archive. Default 5000. */
  archiveMaxEntries?: number
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** An event before the store assigns its seq and (optional) timestamp. */
export type EventInput = DistributiveOmit<KabanEvent, "seq" | "at"> & { at?: number }

const DEFAULT_SNAPSHOT_EVERY = 50
const DEFAULT_SNAPSHOT_INTERVAL_MS = 30_000
const DEFAULT_MARKDOWN_DEBOUNCE_MS = 250
const DEFAULT_ARCHIVE_EVERY = 200
const DEFAULT_ARCHIVE_MAX_ENTRIES = 5_000
const DEFAULT_READ_LIMIT = 50
const MAX_READ_LIMIT = 200
const DEFAULT_TAIL_LINES = 40
const MAX_TAIL_LINES = 200
const LOCK_ATTEMPTS = 4
const RENAME_ATTEMPTS = 8
const RENAME_RETRY_MS = 10
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])
const MAX_RECENT_EVENTS = 100

let tempCounter = 0

interface LockRecord {
  pid: number
  token: string
  board: string
  acquired_at: number
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback
  return Math.max(1, Math.floor(value))
}

function readLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_READ_LIMIT
  if (!Number.isFinite(value)) throw new Error("readEvents limit must be a finite number")
  return Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(value)))
}

function readCursor(value: number | undefined): number {
  if (value === undefined) return 1
  if (!Number.isFinite(value)) throw new Error("readEvents cursor must be a finite number")
  return Math.max(1, Math.floor(value))
}

function tailLines(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_TAIL_LINES
  return Math.min(MAX_TAIL_LINES, Math.max(1, Math.floor(value)))
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== "ESRCH"
  }
}

function assertSingleSegment(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(label + " must be a string")
  const text = value.trim()
  if (!text) throw new Error(label + " must not be empty")
  if (text === "." || text === "..") throw new Error(label + " must not be . or ..")
  if (text.includes("/") || text.includes("\\") || text.includes(":") || /[\x00-\x1f]/.test(text)) {
    throw new Error(label + " must be a single path segment: " + text)
  }
  if (text.endsWith(".")) throw new Error(label + " must not end with a dot: " + text)
  if (text.length > 200) throw new Error(label + " is too long")
  return text
}

/** Normalize an artifact name into a safe relative path below artifacts/<task>/. */
function normalizeArtifactName(name: unknown): string {
  if (typeof name !== "string") throw new Error("artifact name must be a string")
  const normalized = name.trim().replace(/\\/g, "/")
  if (!normalized) throw new Error("artifact name must not be empty")
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("artifact name must be relative: " + name)
  }
  const segments = normalized.split("/").map((segment) => {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("artifact name must not contain empty or traversal segments: " + name)
    }
    if (segment.includes("\0")) throw new Error("artifact name must not contain NUL bytes")
    let safe = segment.replace(/[<>:"|?*\x00-\x1f]/g, "_")
    safe = safe.replace(/[. ]+$/g, "")
    if (!safe) throw new Error("artifact name is not a usable file name: " + name)
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])([ .]|$)/i.test(safe)) safe = "_" + safe
    return safe
  })
  return segments.join("/")
}

/** Remove a crashed/unterminated final write. Returns true when bytes were removed. */
async function removeTruncatedTail(file: string): Promise<boolean> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false
    throw error
  }
  if (!text || text.endsWith("\n")) return false
  const lastNewline = text.lastIndexOf("\n")
  await truncate(file, lastNewline + 1)
  return true
}

/**
 * Read the valid prefix of a corrupt log. The store never discards a complete event:
 * callers keep this prefix, mark the board paused, and refuse further appends.
 */
async function salvageEvents(file: string, warnings: string[]): Promise<KabanEvent[]> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return []
    throw error
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const lines = text.split("\n")
  if (text.endsWith("\n")) lines.pop()
  const events: KabanEvent[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].endsWith("\r") ? lines[index].slice(0, -1) : lines[index]
    if (!line.trim()) break
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      break
    }
    if (!isKabanEvent(parsed)) break
    events.push(parsed)
  }
  warnings.push("salvaged " + events.length + " complete event(s) before the corrupt line")
  return events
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

/** Temp-file -> fsync -> rename. Windows-safe replacement for board.md and artifacts. */
async function writeTextAtomic(file: string, text: string): Promise<void> {
  tempCounter += 1
  const temp = join(dirname(file), "." + basename(file) + "." + process.pid + "." + tempCounter + ".tmp")
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, "w")
    await handle.writeFile(text, "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await renameWithRetry(temp, file)
  } catch (error) {
    if (handle) await handle.close().catch(() => undefined)
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

function parseLockRecord(text: string): LockRecord | undefined {
  try {
    const parsed = JSON.parse(text) as Partial<LockRecord>
    if (!parsed || typeof parsed !== "object") return undefined
    if (typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined
    return {
      pid: parsed.pid,
      token: typeof parsed.token === "string" ? parsed.token : "",
      board: typeof parsed.board === "string" ? parsed.board : "",
      acquired_at: typeof parsed.acquired_at === "number" ? parsed.acquired_at : 0,
    }
  } catch {
    return undefined
  }
}

/** Owner recorded in a board.lock file. Kept minimal and read-only. */
export interface BoardLockOwner {
  pid: number
  acquired_at: number
}

/**
 * Read the advisory board lock without creating or changing it. Used by readers in
 * another process/window so they can report an owner instead of opening the board.
 */
export async function readBoardLockOwner(lockFile: string): Promise<BoardLockOwner | undefined> {
  let text: string
  try {
    text = await readFile(lockFile, "utf8")
  } catch {
    return undefined
  }
  const record = parseLockRecord(text)
  return record ? { pid: record.pid, acquired_at: record.acquired_at } : undefined
}

function buildEvent(input: EventInput, seq: number, at: number): KabanEvent {
  return { ...input, seq, at } as unknown as KabanEvent
}

/** Merge history sources by seq, keeping order and preferring the later source on duplicates. */
function mergeEvents(...groups: KabanEvent[][]): KabanEvent[] {
  const bySeq = new Map<number, KabanEvent>()
  for (const group of groups) {
    for (const event of group) bySeq.set(event.seq, event)
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

/**
 * The event log is the database. This class owns the append queue, recovery, snapshots,
 * the advisory process lock, Markdown export, artifacts and task log tails.
 *
 * No OpenCode imports and no time source other than the injected clock.
 */
export class BoardStore {
  readonly boardID: string
  readonly directory: string
  readonly root: string

  private readonly now: () => number
  private readonly snapshotEvery: number
  private readonly snapshotIntervalMs: number
  private readonly markdownDebounceMs: number
  private readonly archiveEvery: number
  private readonly archiveMaxEntries: number
  private readonly logFile: string
  private readonly snapshotFile: string
  private readonly archiveFile: string
  private readonly markdownFile: string
  private readonly lockFile: string
  private readonly artifactsDir: string
  private readonly logsDir: string
  private readonly log: EventLog
  private readonly archiveLog: EventLog

  private queue: Promise<void> = Promise.resolve()
  private current?: Board
  private events: KabanEvent[] = []
  private closed = false
  private corrupt = false
  private lockToken?: string
  private opening?: Promise<{ board: Board; warnings: string[] }>
  private closing?: Promise<void>
  private openWarnings: string[] = []
  private warnings: string[] = []
  private lastSnapshotSeq = 0
  private lastSnapshotAt = 0
  private archiveEvents: KabanEvent[] = []
  private archiveThroughSeq = 0
  private activeNeedsArchiveCleanup = false
  private markdownTimer?: NodeJS.Timeout
  private markdownDirty = false

  constructor(options: BoardStoreOptions) {
    if (!options || typeof options !== "object") throw new Error("BoardStore requires options")
    const boardID = assertSingleSegment(options.boardID, "boardID")
    if (typeof options.directory !== "string" || !options.directory.trim()) {
      throw new Error("BoardStore requires a project directory")
    }
    this.boardID = boardID
    this.directory = resolve(options.directory)
    this.root = confinePath(this.directory, join(".agentkaban", "boards", boardID))
    this.now = options.now ?? Date.now
    this.snapshotEvery = positiveInteger(options.snapshotEvery, DEFAULT_SNAPSHOT_EVERY)
    this.snapshotIntervalMs = positiveInteger(options.snapshotIntervalMs, DEFAULT_SNAPSHOT_INTERVAL_MS)
    this.markdownDebounceMs = positiveInteger(options.markdownDebounceMs, DEFAULT_MARKDOWN_DEBOUNCE_MS)
    this.archiveEvery = positiveInteger(options.archiveEvery, DEFAULT_ARCHIVE_EVERY)
    this.archiveMaxEntries = positiveInteger(options.archiveMaxEntries, DEFAULT_ARCHIVE_MAX_ENTRIES)

    this.logFile = join(this.root, "events.jsonl")
    this.snapshotFile = join(this.root, "snapshot.json")
    this.archiveFile = join(this.root, "events.archive.jsonl")
    this.markdownFile = join(this.root, "board.md")
    this.lockFile = join(this.root, "board.lock")
    this.artifactsDir = join(this.root, "artifacts")
    this.logsDir = join(this.root, "logs")
    this.log = new EventLog(this.logFile)
    this.archiveLog = new EventLog(this.archiveFile)
  }

  get state(): Board {
    if (!this.current) throw new Error("BoardStore.open() has not completed")
    return this.current
  }

  async open(): Promise<{ board: Board; warnings: string[] }> {
    if (this.closed) throw new Error("BoardStore is closed")
    if (this.current) return { board: this.current, warnings: [...this.openWarnings] }
    if (this.opening) return this.opening
    const opening = this.doOpen()
    this.opening = opening
    try {
      return await opening
    } finally {
      this.opening = undefined
    }
  }

  append(input: EventInput): Promise<KabanEvent> {
    if (this.closed) return Promise.reject(new Error("BoardStore is closed"))
    return this.enqueue(async () => {
      this.requireWritable()
      const event = this.prepareEvent(input)
      let next: Board
      try {
        next = reduce(this.current as Board, event)
      } catch (error) {
        throw new Error(
          "BoardStore.append: reducer rejected " + event.type + " at seq " + event.seq + ": " + messageOf(error),
          { cause: error },
        )
      }
      try {
        await this.log.append(event)
      } catch (error) {
        throw new Error("BoardStore.append: cannot write seq " + event.seq + ": " + messageOf(error), { cause: error })
      }
      this.current = next
      this.events.push(event)
      await this.afterChange()
      return event
    })
  }

  appendMany(inputs: EventInput[]): Promise<KabanEvent[]> {
    if (this.closed) return Promise.reject(new Error("BoardStore is closed"))
    return this.enqueue(async () => {
      this.requireWritable()
      if (!Array.isArray(inputs)) throw new Error("appendMany requires an array of events")
      if (inputs.length === 0) return []

      // Reduce the whole valid prefix first, then persist it with one EventLog write.
      // Keeping the prefix on a later failure preserves the historical "events before
      // the failing index are applied" guarantee.
      const prepared: KabanEvent[] = []
      let next = this.current as Board
      let failedAt: number | undefined
      let failure: unknown
      for (let index = 0; index < inputs.length; index += 1) {
        try {
          const event = this.prepareEvent(inputs[index], next)
          next = reduce(next, event)
          prepared.push(event)
        } catch (error) {
          failedAt = index
          failure = error
          break
        }
      }

      if (prepared.length > 0) {
        try {
          await this.log.appendMany(prepared)
        } catch (error) {
          throw new Error(
            "BoardStore.appendMany: cannot write " + prepared.length + " event(s) through seq " +
              prepared[prepared.length - 1].seq + ": " + messageOf(error),
            { cause: error },
          )
        }
        this.current = next
        this.events.push(...prepared)
        await this.afterChange()
      }

      if (failedAt !== undefined) {
        throw new Error("BoardStore.appendMany failed at index " + failedAt + ": " + messageOf(failure), {
          cause: failure,
        })
      }
      return prepared
    })
  }

  /** Paginated UI reads; a single page is clamped to MAX_READ_LIMIT (200) events. */
  async readEvents(cursor = 1, limit = DEFAULT_READ_LIMIT): Promise<{ events: KabanEvent[]; next?: number }> {
    if (!this.current) throw new Error("BoardStore is not open")
    const start = readCursor(cursor)
    const count = readLimit(limit)
    await this.queue
    const selected = this.events.filter((event) => event.seq >= start).slice(0, count)
    const last = selected[selected.length - 1]
    const finalSeq = this.events.length ? this.events[this.events.length - 1].seq : 0
    if (last && last.seq < finalSeq) return { events: selected, next: last.seq + 1 }
    return { events: selected }
  }

  /** Complete in-memory history after the append queue drains, including archived events. */
  async readAllEvents(): Promise<KabanEvent[]> {
    if (!this.current) throw new Error("BoardStore is not open")
    await this.queue
    return [...this.events]
  }

  async logTail(taskID: string, lines = DEFAULT_TAIL_LINES): Promise<string> {
    const task = assertSingleSegment(taskID, "task id")
    const file = confinePath(this.directory, join(this.root, "logs", task + ".tail"))
    const count = tailLines(lines)
    let text: string
    try {
      text = await readFile(file, "utf8")
    } catch {
      return ""
    }
    if (!text) return ""
    const normalized = text.endsWith("\n") ? text.slice(0, -1) : text
    return normalized.split(/\r?\n/).slice(-count).join("\n")
  }

  async writeArtifact(taskID: string, name: string, content: string): Promise<string> {
    const ref = this.artifactRef(taskID, name)
    const absolute = confinePath(this.directory, ref)
    await mkdir(dirname(absolute), { recursive: true })
    await writeTextAtomic(absolute, content)
    return ref
  }

  artifactRef(taskID: string, name: string): string {
    const task = assertSingleSegment(taskID, "task id")
    const artifact = normalizeArtifactName(name)
    const relative = [".agentkaban", "boards", this.boardID, "artifacts", task, ...artifact.split("/")].join("/")
    return displayPath(this.directory, confinePath(this.directory, relative))
  }

  logRef(taskID: string): string {
    const task = assertSingleSegment(taskID, "task id")
    const relative = [".agentkaban", "boards", this.boardID, "logs", task + ".tail"].join("/")
    return displayPath(this.directory, confinePath(this.directory, relative))
  }

  snapshot(): Promise<void> {
    if (!this.current) return Promise.reject(new Error("BoardStore is not open"))
    if (this.closed) return Promise.reject(new Error("BoardStore is closed"))
    this.cancelMarkdownTimer()
    return this.enqueue(async () => {
      this.cancelMarkdownTimer()
      await this.writeMarkdownNow()
      await this.writeSnapshotNow()
    })
  }

  exportMarkdown(): Promise<void> {
    if (!this.current) return Promise.reject(new Error("BoardStore is not open"))
    if (this.closed) return Promise.reject(new Error("BoardStore is closed"))
    this.cancelMarkdownTimer()
    return this.enqueue(() => {
      this.cancelMarkdownTimer()
      return this.writeMarkdownNow()
    })
  }

  /** Drain queued work and deterministically write a pending debounced board.md. */
  async flush(): Promise<void> {
    await this.queue
    if (!this.markdownDirty) return
    this.cancelMarkdownTimer()
    await this.enqueue(() => this.writeMarkdownNow())
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closing = this.doClose()
    return this.closing
  }

  private async doClose(): Promise<void> {
    this.closed = true
    this.cancelMarkdownTimer()
    if (this.opening) {
      await this.opening.catch(() => undefined)
    }
    await this.queue
    this.cancelMarkdownTimer()
    if (this.current) {
      try {
        await this.writeSnapshotNow()
      } catch (error) {
        this.warnings.push("final snapshot failed: " + messageOf(error))
      }
      try {
        await this.writeMarkdownNow()
      } catch (error) {
        this.warnings.push("final board.md export failed: " + messageOf(error))
      }
    }
    let failure: unknown
    try {
      await this.releaseLock()
    } catch (error) {
      failure = error
    }
    try {
      await this.log.close()
    } catch (error) {
      if (!failure) failure = error
    }
    if (failure) throw failure instanceof Error ? failure : new Error(messageOf(failure))
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => task())
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private requireWritable(): void {
    if (!this.current) throw new Error("BoardStore is not open")
    if (this.corrupt) {
      const reason = this.current.paused_reason ?? "unrecoverable event log"
      throw new Error("BoardStore is paused and cannot append: " + reason)
    }
  }

  private prepareEvent(input: EventInput, base: Board = this.current as Board): KabanEvent {
    if (!input || typeof input !== "object") throw new Error("event input must be an object")
    const at = input.at ?? this.now()
    if (!Number.isFinite(at)) throw new Error("event at must be a finite number")
    return buildEvent(input, base.last_seq + 1, at)
  }

  private async afterChange(): Promise<void> {
    this.scheduleMarkdown()
    try {
      if (!this.current) return
      const countDue = this.current.last_seq - this.lastSnapshotSeq >= this.snapshotEvery
      const timeDue = this.now() - this.lastSnapshotAt >= this.snapshotIntervalMs
      if (!countDue && !timeDue) return
      await this.writeSnapshotNow()
    } catch (error) {
      this.warnings.push("snapshot failed: " + messageOf(error))
    }
  }

  private scheduleMarkdown(): void {
    this.markdownDirty = true
    if (this.markdownTimer) return
    this.markdownTimer = setTimeout(() => {
      this.markdownTimer = undefined
      if (this.closed || !this.current) return
      void this.enqueue(() => this.writeMarkdownNow()).catch((error: unknown) => {
        this.warnings.push("board.md export failed: " + messageOf(error))
      })
    }, this.markdownDebounceMs)
    this.markdownTimer.unref?.()
  }

  private cancelMarkdownTimer(): void {
    if (!this.markdownTimer) return
    clearTimeout(this.markdownTimer)
    this.markdownTimer = undefined
  }

  private async writeSnapshotNow(): Promise<void> {
    if (!this.current) throw new Error("BoardStore is not open")
    await writeSnapshot(this.snapshotFile, this.current)
    this.lastSnapshotSeq = this.current.last_seq
    this.lastSnapshotAt = this.now()
    try {
      await this.rotateArchive()
    } catch (error) {
      this.warnings.push("archive rotation failed: " + messageOf(error))
    }
  }

  /**
   * Move snapshot-covered events out of the active log after the snapshot is durable.
   * The archive is written atomically first, then the active log is replaced atomically.
   * A crash in between can only duplicate events (deduped on open), never lose them.
   * The archive keeps the newest `archiveMaxEntries` entries; older history is dropped
   * because the snapshot already represents that state.
   */
  private async rotateArchive(): Promise<void> {
    const board = this.current
    if (!board) return
    const snapshotSeq = board.last_seq
    const candidates = this.events.filter(
      (event) => event.seq > this.archiveThroughSeq && event.seq <= snapshotSeq,
    )
    if (candidates.length < this.archiveEvery && !this.activeNeedsArchiveCleanup) return

    if (candidates.length > 0) {
      const merged = mergeEvents(this.archiveEvents, candidates)
      const kept =
        merged.length > this.archiveMaxEntries ? merged.slice(merged.length - this.archiveMaxEntries) : merged
      await this.archiveLog.replaceAll(kept)
      this.archiveEvents = kept
      this.archiveThroughSeq = kept.length ? kept[kept.length - 1].seq : this.archiveThroughSeq
    }

    try {
      const tail = this.events.filter((event) => event.seq > snapshotSeq)
      await this.log.replaceAll(tail)
      this.activeNeedsArchiveCleanup = false
    } catch (error) {
      // The archive is already durable, so leaving the active log untouched is safe:
      // the next snapshot retries the trim and duplicates are deduped on open.
      this.activeNeedsArchiveCleanup = true
      throw error
    }
  }

  private async writeMarkdownNow(): Promise<void> {
    if (!this.current) throw new Error("BoardStore is not open")
    const recent = this.events.slice(-MAX_RECENT_EVENTS)
    await writeTextAtomic(this.markdownFile, renderBoardMarkdown(this.current, recent))
    this.markdownDirty = false
  }

  private async doOpen(): Promise<{ board: Board; warnings: string[] }> {
    const warnings: string[] = []
    await mkdir(this.root, { recursive: true })
    await mkdir(this.artifactsDir, { recursive: true })
    await mkdir(this.logsDir, { recursive: true })
    await this.acquireLock()
    try {
      let snapshot: Board | undefined
      let snapshotError: unknown
      try {
        const loaded = await readSnapshot(this.snapshotFile)
        if (loaded && (loaded.id !== this.boardID || resolve(loaded.directory) !== this.directory)) {
          throw new Error(
            "snapshot belongs to board " + loaded.id + " in " + loaded.directory + ", not " + this.boardID + " in " + this.directory,
          )
        }
        snapshot = loaded
      } catch (error) {
        snapshotError = error
        warnings.push("ignored unreadable snapshot " + this.snapshotFile + ": " + messageOf(error))
      }

      let events: KabanEvent[] = []
      let truncatedTail = false
      let corruptReason: string | undefined
      try {
        const read = await this.log.readAll()
        events = read.events
        truncatedTail = read.truncatedTail
        warnings.push(...read.warnings)
      } catch (error) {
        if (!(error instanceof LogCorruptError)) throw error
        corruptReason = "event log corrupt: " + error.message
        warnings.push(corruptReason)
        events = await salvageEvents(this.logFile, warnings)
        truncatedTail = !(await endsWithNewline(this.logFile))
      }

      if (truncatedTail) {
        const removed = await removeTruncatedTail(this.logFile)
        if (removed && corruptReason) warnings.push("dropped truncated final log line")
      }

      let archiveEvents: KabanEvent[] = []
      let archiveUnavailable = false
      try {
        const archived = await this.archiveLog.readAll()
        archiveEvents = archived.events
        warnings.push(...archived.warnings)
        if (archived.truncatedTail) {
          await this.archiveLog.replaceAll(archiveEvents)
          warnings.push("repaired truncated archive " + this.archiveFile)
        }
      } catch (error) {
        archiveUnavailable = true
        warnings.push("ignored unreadable archive " + this.archiveFile + ": " + messageOf(error))
      }

      const history = mergeEvents(archiveEvents, events)
      this.archiveThroughSeq = archiveEvents.length ? archiveEvents[archiveEvents.length - 1].seq : 0
      this.activeNeedsArchiveCleanup = events.some((event) => event.seq <= this.archiveThroughSeq)

      if (!snapshot && archiveUnavailable && (history.length === 0 || history[0].seq !== 1)) {
        throw new Error(
          "cannot recover board " + this.boardID +
            ": the event log is incomplete and its archive is unreadable, with no snapshot to recover from",
        )
      }

      let board: Board
      let paused: string | undefined
      let blocked = !!corruptReason
      let repairs: ReturnType<typeof recover>["repairs"] = []

      if (history.length === 0 && !snapshot) {
        if (snapshotError) {
          throw new Error(
            "cannot recover board " + this.boardID + ": snapshot is unreadable and the event log is empty: " +
              messageOf(snapshotError),
            { cause: snapshotError },
          )
        }
        if (corruptReason) {
          throw new Error("cannot recover board " + this.boardID + ": " + corruptReason)
        }
        if (archiveUnavailable) {
          throw new Error("cannot recover board " + this.boardID + ": the event log archive is unreadable")
        }
        const event: KabanEvent = {
          type: "board.created",
          seq: 1,
          at: this.now(),
          actor: "system",
          data: {
            id: this.boardID,
            directory: this.directory,
            preset: "balanced",
            config: presetConfig("balanced"),
          },
        }
        board = reduce(undefined, event)
        await this.log.append(event)
        history.push(event)
      } else if (history.length === 0 && snapshot) {
        board = snapshot
        paused = corruptReason ?? "snapshot exists but the event log is empty"
        blocked = true
        warnings.push(paused)
      } else {
        const result = recover(history, snapshot, this.now())
        board = result.board
        warnings.push(...result.warnings)
        if (result.paused) {
          paused = result.paused
          blocked = true
        }
        if (!result.paused) repairs = result.repairs
      }

      if (board.id !== this.boardID) {
        const mismatch = "board id " + board.id + " does not match " + this.boardID
        warnings.push(mismatch)
        paused = paused ?? mismatch
        blocked = true
      } else if (
        typeof board.directory !== "string" ||
        !board.directory.trim() ||
        resolve(board.directory) !== this.directory
      ) {
        const mismatch = "board directory " + String(board.directory) + " does not match " + this.directory
        warnings.push(mismatch)
        paused = paused ?? mismatch
        blocked = true
      }

      if (corruptReason && !paused) {
        paused = corruptReason
        blocked = true
      }
      if (blocked) {
        board = {
          ...board,
          status: "paused",
          paused_reason: paused ?? "board is paused because its state could not be trusted",
        }
      } else {
        for (const repair of repairs) {
          const event: KabanEvent = {
            type: "task.status",
            seq: board.last_seq + 1,
            at: this.now(),
            actor: "engine",
            task: repair.task,
            data: repair.data,
          }
          board = reduce(board, event)
          await this.log.append(event)
          history.push(event)
        }
      }

      this.current = board
      this.events = history
      this.archiveEvents = archiveEvents
      this.corrupt = blocked
      this.lastSnapshotSeq = snapshot?.last_seq ?? 0
      this.lastSnapshotAt = this.now()

      try {
        await this.writeMarkdownNow()
      } catch (error) {
        warnings.push("board.md export failed: " + messageOf(error))
      }

      this.openWarnings = warnings
      return { board, warnings: [...warnings] }
    } catch (error) {
      await this.releaseLock().catch(() => undefined)
      throw error
    }
  }

  private async acquireLock(): Promise<void> {
    const token = randomUUID()
    const record: LockRecord = {
      pid: process.pid,
      token,
      board: this.boardID,
      acquired_at: this.now(),
    }
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      let handle: FileHandle | undefined
      let created = false
      try {
        handle = await open(this.lockFile, "wx")
        created = true
        await handle.writeFile(JSON.stringify(record) + "\n", "utf8")
        await handle.sync()
        await handle.close()
        handle = undefined
        this.lockToken = token
        return
      } catch (error) {
        if (handle) await handle.close().catch(() => undefined)
        if (created) await unlink(this.lockFile).catch(() => undefined)
        if (errorCode(error) !== "EEXIST") {
          throw new Error("cannot acquire board lock " + this.lockFile + ": " + messageOf(error), { cause: error })
        }
        let lockText: string
        try {
          lockText = await readFile(this.lockFile, "utf8")
        } catch (readError) {
          if (errorCode(readError) === "ENOENT") continue
          throw new Error("cannot read board lock " + this.lockFile + ": " + messageOf(readError), { cause: readError })
        }
        const existing = parseLockRecord(lockText)
        if (!existing) {
          throw new Error(
            "board " + this.boardID + " has an unreadable lock " + this.lockFile +
              "; remove it if no board owner is still running",
          )
        }
        if (processAlive(existing.pid)) {
          const owner =
            existing.pid === process.pid
              ? "another BoardStore in this process"
              : "process " + existing.pid
          throw new Error(
            "board " + this.boardID + " is already open by " + owner + " (lock " + this.lockFile + ")",
          )
        }
        try {
          await unlink(this.lockFile)
        } catch (unlinkError) {
          if (errorCode(unlinkError) !== "ENOENT") {
            throw new Error("cannot replace stale board lock " + this.lockFile + ": " + messageOf(unlinkError), {
              cause: unlinkError,
            })
          }
        }
      }
    }
    throw new Error("cannot acquire board lock " + this.lockFile + ": it kept reappearing")
  }

  private async releaseLock(): Promise<void> {
    const token = this.lockToken
    this.lockToken = undefined
    if (!token) return
    let text: string
    try {
      text = await readFile(this.lockFile, "utf8")
    } catch (error) {
      if (errorCode(error) === "ENOENT") return
      throw new Error("cannot read board lock " + this.lockFile + " while releasing it: " + messageOf(error), {
        cause: error,
      })
    }
    const existing = parseLockRecord(text)
    if (!existing || existing.token !== token) return
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await unlink(this.lockFile)
        return
      } catch (error) {
        if (errorCode(error) === "ENOENT") return
        const code = errorCode(error)
        if (!code || !RETRYABLE_RENAME_CODES.has(code) || attempt === 4) {
          throw new Error("cannot release board lock " + this.lockFile + ": " + messageOf(error), { cause: error })
        }
        await delay(RENAME_RETRY_MS * (attempt + 1))
      }
    }
  }
}

async function endsWithNewline(file: string): Promise<boolean> {
  try {
    const text = await readFile(file, "utf8")
    return text.length === 0 || text.endsWith("\n")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    throw error
  }
}
