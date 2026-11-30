import { open, readFile, rename, unlink } from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Board } from "../core/types"

const SNAPSHOT_VERSION = 1
const RENAME_ATTEMPTS = 8
const RENAME_RETRY_MS = 10
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])

export class SnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message)
    this.name = "SnapshotError"
    if (options && "cause" in options) this.cause = options.cause
  }
}

interface SnapshotEnvelope {
  version: 1
  seq: number
  board: Board
}

let tempCounter = 0

const errorCode = (error: unknown): string | undefined => {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const tempPath = (file: string): string => {
  tempCounter += 1
  return join(dirname(file), "." + basename(file) + "." + process.pid + "." + tempCounter + ".tmp")
}

const removeTemp = async (file: string): Promise<void> => {
  await unlink(file).catch(() => undefined)
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = errorCode(error)
      const canRetry = code !== undefined && RETRYABLE_RENAME_CODES.has(code)
      if (!canRetry || attempt === RENAME_ATTEMPTS - 1) throw error
      await delay(RENAME_RETRY_MS * (attempt + 1))
    }
  }
}

function validateEnvelope(file: string, value: unknown): SnapshotEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new SnapshotError("snapshot " + file + " is not an object")
  }
  const envelope = value as Partial<SnapshotEnvelope>
  if (envelope.version !== SNAPSHOT_VERSION) {
    throw new SnapshotError("snapshot " + file + " has unsupported version " + String(envelope.version))
  }
  if (!envelope.board || typeof envelope.board !== "object" || Array.isArray(envelope.board)) {
    throw new SnapshotError("snapshot " + file + " has no board")
  }
  if (!Number.isInteger(envelope.seq)) {
    throw new SnapshotError("snapshot " + file + " has an invalid seq")
  }
  if (envelope.seq !== envelope.board.last_seq) {
    throw new SnapshotError(
      "snapshot " + file + " seq " + String(envelope.seq) + " does not match board.last_seq " + String(envelope.board.last_seq),
    )
  }
  return envelope as SnapshotEnvelope
}

export async function readSnapshot(file: string): Promise<Board | undefined> {
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined
    throw new SnapshotError("cannot read snapshot " + file + ": " + errorMessage(error), { cause: error })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new SnapshotError("snapshot " + file + " is not valid JSON: " + errorMessage(error), { cause: error })
  }
  return validateEnvelope(file, parsed).board
}

export async function writeSnapshot(file: string, board: Board): Promise<void> {
  if (!board || typeof board !== "object") {
    throw new SnapshotError("cannot write snapshot " + file + ": board is missing")
  }
  if (!Number.isInteger(board.last_seq) || board.last_seq < 0) {
    throw new SnapshotError("cannot write snapshot " + file + ": board.last_seq must be a non-negative integer")
  }
  const envelope: SnapshotEnvelope = { version: SNAPSHOT_VERSION, seq: board.last_seq, board }
  const text = JSON.stringify(envelope) + "\n"
  const temp = tempPath(file)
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
    await removeTemp(temp)
    throw new SnapshotError("cannot write snapshot " + file + ": " + errorMessage(error), { cause: error })
  }
}
