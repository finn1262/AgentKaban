import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { presetConfig } from "../src/core/config"
import type { Board, Task } from "../src/core/types"
import { readSnapshot, SnapshotError, writeSnapshot } from "../src/store/snapshot"

const renameState = vi.hoisted(() => ({ failures: 0, code: "EBUSY" as string }))

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>()
  return {
    ...actual,
    rename: async (from: string, to: string): Promise<void> => {
      if (renameState.failures > 0) {
        renameState.failures -= 1
        const error = new Error("simulated rename failure") as NodeJS.ErrnoException
        error.code = renameState.code
        throw error
      }
      await actual.rename(from, to)
    },
  }
})

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Snapshot task",
    goal: "round-trip",
    context_refs: [],
    accept: [],
    depends_on: [],
    touches: { read: [], write: [] },
    agent: "build",
    isolation: "shared",
    autonomy: "assume",
    priority: 2,
    budget: {},
    review: "none",
    risk: "normal",
    status: "ready",
    attempt: 0,
    created_at: 1_000,
    updated_at: 2_000,
    version: 2,
    ...overrides,
  }
}

function makeBoard(last_seq: number, title = "Snapshot task"): Board {
  const task = makeTask({ title })
  return {
    id: "ses_lead",
    directory: "C:/project",
    status: "active",
    preset: "balanced",
    config: presetConfig("balanced"),
    tasks: { [task.id]: task },
    next_task: 2,
    last_seq,
    budget: { tokens: 12, cost_usd: 0.5, tasks: 1 },
    counters: { window_started_at: 1_000, window_tasks: 1 },
    created_at: 1_000,
    updated_at: 2_000,
  }
}

const tempFiles = async (dir: string): Promise<string[]> =>
  (await readdir(dir)).filter((name) => name.includes(".tmp"))

describe("snapshot store", () => {
  let dir: string

  beforeEach(async () => {
    const root = join(process.cwd(), "test", ".tmp")
    await mkdir(root, { recursive: true })
    dir = await mkdtemp(join(root, "snapshot-"))
    renameState.failures = 0
    renameState.code = "EBUSY"
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it("round-trips a board through the versioned envelope", async () => {
    const file = join(dir, "snapshot.json")
    const board = makeBoard(7, "café 東京 🚀")
    await writeSnapshot(file, board)

    expect(await readSnapshot(file)).toEqual(board)

    const raw = JSON.parse(await readFile(file, "utf8")) as { version: number; seq: number; board: Board }
    expect(raw.version).toBe(1)
    expect(raw.seq).toBe(7)
    expect(raw.board).toEqual(board)
    expect(await tempFiles(dir)).toEqual([])
  })

  it("returns undefined when the snapshot is missing", async () => {
    expect(await readSnapshot(join(dir, "nope.json"))).toBeUndefined()
  })

  it("rejects malformed JSON", async () => {
    const file = join(dir, "broken.json")
    await writeFile(file, "{ not json", "utf8")
    await expect(readSnapshot(file)).rejects.toBeInstanceOf(SnapshotError)
    await expect(readSnapshot(file)).rejects.toThrow(/not valid JSON/)
  })

  it("rejects a non-1 envelope version", async () => {
    const file = join(dir, "version.json")
    await writeFile(file, JSON.stringify({ version: 2, seq: 3, board: makeBoard(3) }), "utf8")
    await expect(readSnapshot(file)).rejects.toBeInstanceOf(SnapshotError)
    await expect(readSnapshot(file)).rejects.toThrow(/version/)
  })

  it("rejects a seq that disagrees with board.last_seq", async () => {
    const file = join(dir, "seq.json")
    await writeFile(file, JSON.stringify({ version: 1, seq: 2, board: makeBoard(3) }), "utf8")
    await expect(readSnapshot(file)).rejects.toBeInstanceOf(SnapshotError)
    await expect(readSnapshot(file)).rejects.toThrow(/board.last_seq/)
  })

  it("rejects an envelope without a board or seq", async () => {
    const file = join(dir, "shape.json")
    await writeFile(file, JSON.stringify({ version: 1, seq: 1 }), "utf8")
    await expect(readSnapshot(file)).rejects.toBeInstanceOf(SnapshotError)
    await writeFile(file, JSON.stringify({ version: 1, board: makeBoard(1) }), "utf8")
    await expect(readSnapshot(file)).rejects.toBeInstanceOf(SnapshotError)
  })

  it("keeps the last complete snapshot when two writers race", async () => {
    const first = makeBoard(10, "first")
    const second = makeBoard(12, "second")
    for (let round = 0; round < 8; round += 1) {
      const file = join(dir, "race-" + round + ".json")
      await Promise.all([writeSnapshot(file, first), writeSnapshot(file, second)])
      expect([first, second]).toContainEqual(await readSnapshot(file))
    }
    expect(await tempFiles(dir)).toEqual([])
  })

  it("atomically replaces an existing snapshot", async () => {
    const file = join(dir, "replace.json")
    await writeSnapshot(file, makeBoard(1, "old"))
    await writeSnapshot(file, makeBoard(2, "new"))
    const board = await readSnapshot(file)
    expect(board?.last_seq).toBe(2)
    expect(board?.tasks["T-1"]?.title).toBe("new")
    expect(await tempFiles(dir)).toEqual([])
  })

  it.each(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])("retries rename on Windows %s", async (code) => {
    renameState.failures = 3
    renameState.code = code
    const file = join(dir, "retry-" + code + ".json")
    await writeSnapshot(file, makeBoard(3))
    expect(renameState.failures).toBe(0)
    expect((await readSnapshot(file))?.last_seq).toBe(3)
    expect(await tempFiles(dir)).toEqual([])
  })

  it("does not retry an unexpected rename error and leaves the old snapshot intact", async () => {
    const file = join(dir, "no-retry.json")
    await writeSnapshot(file, makeBoard(2, "old"))

    renameState.failures = 1
    renameState.code = "ENOENT"
    await expect(writeSnapshot(file, makeBoard(3, "new"))).rejects.toBeInstanceOf(SnapshotError)
    expect(renameState.failures).toBe(0)
    expect((await readSnapshot(file))?.tasks["T-1"]?.title).toBe("old")
    expect(await tempFiles(dir)).toEqual([])
  })

  it("refuses to write a board without a valid last_seq", async () => {
    const file = join(dir, "invalid-board.json")
    const board = { ...makeBoard(1), last_seq: 1.5 }
    await expect(writeSnapshot(file, board)).rejects.toBeInstanceOf(SnapshotError)
    expect(await readSnapshot(file)).toBeUndefined()
  })
})
