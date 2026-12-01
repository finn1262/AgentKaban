import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { presetConfig } from "../src/core/config"
import type { Lease, Task } from "../src/core/types"
import { BoardStore, type BoardStoreOptions, type EventInput } from "../src/store/board-store"
import { readSnapshot } from "../src/store/snapshot"

const TMP_ROOT = join(process.cwd(), "test", ".tmp")
const T0 = 1_700_000_000_000

let clock = T0
let dirs: string[] = []
let stores: BoardStore[] = []

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "T-1",
    title: "Test task",
    goal: "Do the test",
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
    status: "pending",
    attempt: 0,
    created_at: T0,
    updated_at: T0,
    version: 1,
    ...overrides,
  }
}

function taskCreated(task: Task = makeTask()): EventInput {
  return { type: "task.created", actor: "lead", data: { task } }
}

function budget(tokens = 1): EventInput {
  return { type: "budget", actor: "engine", data: { tokens } }
}

function note(text: string): EventInput {
  return { type: "task.note", actor: "lead", task: "T-1", data: { text, kind: "note" } }
}

async function tempDir(): Promise<string> {
  await mkdir(TMP_ROOT, { recursive: true })
  const dir = await mkdtemp(join(TMP_ROOT, "board-"))
  dirs.push(dir)
  return dir
}

function createStore(directory: string, overrides: Partial<BoardStoreOptions> = {}): BoardStore {
  const store = new BoardStore({
    boardID: "ses_lead",
    directory,
    now: () => clock,
    ...overrides,
  })
  stores.push(store)
  return store
}

beforeEach(() => {
  clock = T0
  dirs = []
  stores = []
})

afterEach(async () => {
  await Promise.all(stores.map((store) => store.close().catch(() => undefined)))
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("BoardStore", () => {
  it("creates a board on first open with board.created and the expected paths", async () => {
    const dir = await tempDir()
    const store = createStore(dir)

    const { board, warnings } = await store.open()

    expect(warnings).toEqual([])
    expect(board.id).toBe("ses_lead")
    expect(board.directory).toBe(resolve(dir))
    expect(board.status).toBe("active")
    expect(board.preset).toBe("balanced")
    expect(board.config).toEqual(presetConfig("balanced"))
    expect(board.last_seq).toBe(1)
    expect(store.state).toBe(board)
    expect(store.boardID).toBe("ses_lead")
    expect(store.directory).toBe(resolve(dir))
    expect(store.root).toBe(join(resolve(dir), ".agentkaban", "boards", "ses_lead"))

    const page = await store.readEvents()
    expect(page.events).toHaveLength(1)
    expect(page.events[0]).toMatchObject({
      type: "board.created",
      seq: 1,
      actor: "system",
      data: {
        id: "ses_lead",
        directory: resolve(dir),
        preset: "balanced",
        config: presetConfig("balanced"),
      },
    })

    const raw = await readFile(join(store.root, "events.jsonl"), "utf8")
    expect(raw.endsWith("\n")).toBe(true)
    expect(raw.trim().split("\n")).toHaveLength(1)

    await store.close()
    const entries = await readdir(store.root)
    expect(entries).toContain("events.jsonl")
    expect(entries).toContain("snapshot.json")
    expect(entries).toContain("board.md")
    expect(entries).not.toContain("board.lock")
  })

  it("assigns monotonic seq, reduces state, and keeps the log clean on reducer failure", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    const created = await store.append(taskCreated())
    expect(created.seq).toBe(2)
    expect(created.at).toBe(T0)
    expect(store.state.tasks["T-1"]?.status).toBe("pending")

    const ready = await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "pending", to: "ready" },
    })
    expect(ready.seq).toBe(3)
    expect(store.state.tasks["T-1"]?.status).toBe("ready")
    expect(store.state.tasks["T-1"]?.version).toBe(2)
    expect(store.state.last_seq).toBe(3)

    const before = await readFile(join(store.root, "events.jsonl"), "utf8")
    await expect(store.append(taskCreated())).rejects.toThrow(/reducer rejected.*duplicate task T-1/)
    expect(await readFile(join(store.root, "events.jsonl"), "utf8")).toBe(before)
    expect(store.state.last_seq).toBe(3)
    expect(store.state.tasks["T-1"]?.version).toBe(2)

    const next = await store.append(note("after the rejected event"))
    expect(next.seq).toBe(4)
  })

  it("rejects an illegal transition before it reaches the log", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(taskCreated())
    await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "pending", to: "ready" },
    })

    const before = await readFile(join(store.root, "events.jsonl"), "utf8")
    await expect(
      store.append({
        type: "task.status",
        actor: "lead",
        task: "T-1",
        data: { from: "ready", to: "running" },
      }),
    ).rejects.toThrow(/Illegal transition/)

    expect(await readFile(join(store.root, "events.jsonl"), "utf8")).toBe(before)
    expect(store.state.tasks["T-1"]?.status).toBe("ready")
    expect(store.state.last_seq).toBe(3)
  })

  it("serializes concurrent appends through one queue", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    const events = await Promise.all(
      Array.from({ length: 10 }, (_, index) => store.append(budget(index + 1))),
    )

    expect(events.map((event) => event.seq)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(store.state.last_seq).toBe(11)
    expect(store.state.budget.tokens).toBe(55)
    const all = await store.readEvents(1, 200)
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  })

  it("appendMany preserves order and contiguity, and stops on the first failure", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    const many = await store.appendMany([
      budget(1),
      taskCreated(makeTask({ title: "First" })),
      { type: "task.patch", actor: "lead", task: "T-1", data: { patch: { title: "Renamed" } } },
    ])

    expect(many.map((event) => event.seq)).toEqual([2, 3, 4])
    expect(store.state.tasks["T-1"]?.title).toBe("Renamed")
    expect(store.state.budget.tokens).toBe(1)

    await expect(
      store.appendMany([
        note("applied before the failure"),
        taskCreated(makeTask()),
        budget(50),
      ]),
    ).rejects.toThrow(/appendMany failed at index 1/)

    expect(store.state.last_seq).toBe(5)
    expect(store.state.budget.tokens).toBe(1)
    const all = await store.readEvents(1, 200)
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(all.events[4]?.type).toBe("task.note")
  })

  it("batches appendMany into one log write while preserving prefix semantics", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    await store.appendMany([budget(1), budget(2), budget(3), budget(4), budget(5)])
    expect(store.state.last_seq).toBe(6)

    const lines = (await readFile(join(store.root, "events.jsonl"), "utf8")).trim().split("\n")
    expect(lines).toHaveLength(6)
    expect(lines.map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it("debounces board.md and flushes it on export, snapshot, and close", async () => {
    const dir = await tempDir()
    const store = createStore(dir, { markdownDebounceMs: 60_000 })
    await store.open()
    const file = join(store.root, "board.md")

    await store.append(taskCreated(makeTask({ title: "Debounced task" })))
    expect(await readFile(file, "utf8")).not.toContain("Debounced task")

    await store.exportMarkdown()
    expect(await readFile(file, "utf8")).toContain("Debounced task")

    await store.append(note("before snapshot"))
    expect(await readFile(file, "utf8")).not.toContain("before snapshot")
    await store.snapshot()
    expect(await readFile(file, "utf8")).toContain("before snapshot")

    await store.append(note("before close"))
    expect(await readFile(file, "utf8")).not.toContain("before close")
    await store.close()
    expect(await readFile(file, "utf8")).toContain("before close")
  })

  it("flushes a pending debounced board.md through flush()", async () => {
    const dir = await tempDir()
    const store = createStore(dir, { markdownDebounceMs: 60_000 })
    await store.open()
    await store.append(taskCreated(makeTask({ title: "Flush task" })))

    await store.flush()

    expect(await readFile(join(store.root, "board.md"), "utf8")).toContain("Flush task")
  })

  it("archives snapshot-covered events and recovers from an older snapshot plus archive", async () => {
    const dir = await tempDir()
    const options = { snapshotEvery: 100, archiveEvery: 2, archiveMaxEntries: 100 }
    const store = createStore(dir, options)
    await store.open()
    await store.append(taskCreated(makeTask({ title: "Archived task" })))
    await store.append(note("first archived note"))
    await store.snapshot()
    const olderSnapshot = await readFile(join(store.root, "snapshot.json"), "utf8")

    await store.append(note("after the snapshot one"))
    await store.append(note("after the snapshot two"))
    await store.close()

    const archiveText = await readFile(join(store.root, "events.archive.jsonl"), "utf8")
    expect(archiveText.trim().split("\n")).toHaveLength(5)
    expect(await readFile(join(store.root, "events.jsonl"), "utf8")).toBe("")

    await writeFile(join(store.root, "snapshot.json"), olderSnapshot, "utf8")
    const reopened = createStore(dir, options)
    const { board, warnings } = await reopened.open()
    expect(warnings).toEqual([])
    expect(board.last_seq).toBe(5)
    expect(board.tasks["T-1"]?.title).toBe("Archived task")

    const history = await reopened.readAllEvents()
    expect(history.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(history.map((event) => event.type)).toEqual([
      "board.created",
      "task.created",
      "task.note",
      "task.note",
      "task.note",
    ])
    const page = await reopened.readEvents(1, 200)
    expect(page.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
    await reopened.close()
  })

  it("bounds the archive to the newest entries without breaking recovery", async () => {
    const dir = await tempDir()
    const options = { snapshotEvery: 1, archiveEvery: 1, archiveMaxEntries: 3 }
    const store = createStore(dir, options)
    await store.open()
    await store.appendMany(Array.from({ length: 6 }, (_, index) => budget(index + 1)))
    await store.close()

    const archiveText = await readFile(join(store.root, "events.archive.jsonl"), "utf8")
    const archived = archiveText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { seq: number })
    expect(archived.map((event) => event.seq)).toEqual([5, 6, 7])
    expect(await readFile(join(store.root, "events.jsonl"), "utf8")).toBe("")

    const reopened = createStore(dir, options)
    const { board, warnings } = await reopened.open()
    expect(warnings).toEqual([])
    expect(board.last_seq).toBe(7)
    expect(board.budget.tokens).toBe(21)
    expect((await reopened.readAllEvents()).map((event) => event.seq)).toEqual([5, 6, 7])
    await reopened.close()
  })

  it("close flushes appends that were queued before it", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    const pending = store.append(budget(7))
    const pendingMany = store.appendMany([budget(8), budget(9)])
    await store.close()

    await expect(pending).resolves.toMatchObject({ seq: 2 })
    await expect(pendingMany).resolves.toMatchObject([{ seq: 3 }, { seq: 4 }])

    const reopened = createStore(dir)
    const { board } = await reopened.open()
    expect(board.last_seq).toBe(4)
    expect(board.budget.tokens).toBe(24)
    await reopened.close()
  })

  it("snapshots on the event cadence and reopens from snapshot plus log tail", async () => {
    const dir = await tempDir()
    const store = createStore(dir, { snapshotEvery: 2 })
    await store.open()
    expect(await readSnapshot(join(store.root, "snapshot.json"))).toBeUndefined()

    await store.append(taskCreated())
    expect((await readSnapshot(join(store.root, "snapshot.json")))?.last_seq).toBe(2)

    await store.append(note("one"))
    expect((await readSnapshot(join(store.root, "snapshot.json")))?.last_seq).toBe(2)

    await store.append(note("two"))
    expect((await readSnapshot(join(store.root, "snapshot.json")))?.last_seq).toBe(4)

    await store.close()

    const reopened = createStore(dir, { snapshotEvery: 2 })
    const { board, warnings } = await reopened.open()
    expect(warnings).toEqual([])
    expect(board.last_seq).toBe(4)
    expect(board.tasks["T-1"]?.title).toBe("Test task")
    expect(board.tasks["T-1"]?.status).toBe("pending")

    const tail = await reopened.readEvents(5, 10)
    expect(tail.events).toEqual([])
    await reopened.close()
  })

  it("replays the log tail after reopening from an older snapshot", async () => {
    const dir = await tempDir()
    const store = createStore(dir, { snapshotEvery: 100 })
    await store.open()
    await store.append(taskCreated())
    await store.snapshot()
    await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "pending", to: "ready" },
    })
    await store.append(note("after the snapshot"))

    const snapshotAtTwo = await readFile(join(store.root, "snapshot.json"), "utf8")
    await store.close()
    await writeFile(join(store.root, "snapshot.json"), snapshotAtTwo, "utf8")

    const reopened = createStore(dir, { snapshotEvery: 100 })
    const { board, warnings } = await reopened.open()
    expect(warnings).toEqual([])
    expect(board.last_seq).toBe(4)
    expect(board.tasks["T-1"]?.status).toBe("ready")
    expect(board.tasks["T-1"]?.version).toBe(2)
    await reopened.close()
  })

  it("snapshots on the time interval even below the event cadence", async () => {
    const dir = await tempDir()
    const store = createStore(dir, { snapshotEvery: 100, snapshotIntervalMs: 50 })
    await store.open()

    clock += 60
    await store.append(budget(1))
    expect((await readSnapshot(join(store.root, "snapshot.json")))?.last_seq).toBe(2)

    await store.append(budget(2))
    expect((await readSnapshot(join(store.root, "snapshot.json")))?.last_seq).toBe(2)
  })

  it("paginates readEvents with a next-seq cursor bounded by the limit", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.appendMany([budget(1), budget(2), budget(3), budget(4), budget(5)])

    const all = await store.readEvents()
    expect(all.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(all.next).toBeUndefined()

    const first = await store.readEvents(2, 2)
    expect(first.events.map((event) => event.seq)).toEqual([2, 3])
    expect(first.next).toBe(4)

    const second = await store.readEvents(first.next, 2)
    expect(second.events.map((event) => event.seq)).toEqual([4, 5])
    expect(second.next).toBe(6)

    const third = await store.readEvents(second.next, 2)
    expect(third.events.map((event) => event.seq)).toEqual([6])
    expect(third.next).toBeUndefined()

    const past = await store.readEvents(99, 10)
    expect(past.events).toEqual([])
    expect(past.next).toBeUndefined()

    const capped = await store.readEvents(1, 999)
    expect(capped.events).toHaveLength(6)
  })

  it("readAllEvents returns complete task history beyond the readEvents page clamp", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(taskCreated())
    const noteCount = 260
    await store.appendMany(Array.from({ length: noteCount }, (_, index) => note("history " + (index + 1))))

    const page = await store.readEvents(1, 5000)
    expect(page.events).toHaveLength(200)
    expect(page.next).toBe(201)

    const all = await store.readAllEvents()
    expect(all).toHaveLength(noteCount + 2)
    expect(all.map((event) => event.seq)).toEqual(
      Array.from({ length: noteCount + 2 }, (_, index) => index + 1),
    )
    const taskEvents = all.filter((event) => event.task === "T-1")
    expect(taskEvents).toHaveLength(noteCount)
    expect(taskEvents[taskEvents.length - 1]).toMatchObject({
      type: "task.note",
      data: { text: "history " + noteCount },
    })
  })

  it("tolerates and repairs a truncated final line", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(budget(1))
    await store.close()

    const file = join(store.root, "events.jsonl")
    await appendFile(file, '{"type":"budget","seq":99', "utf8")

    const reopened = createStore(dir)
    const { board, warnings } = await reopened.open()
    expect(warnings.some((warning) => /truncated/i.test(warning))).toBe(true)
    expect(board.last_seq).toBe(2)
    expect(board.budget.tokens).toBe(1)

    const next = await reopened.append(budget(2))
    expect(next.seq).toBe(3)
    expect(reopened.state.last_seq).toBe(3)

    const text = await readFile(file, "utf8")
    expect(text.trim().split("\n")).toHaveLength(3)
    expect(text.endsWith("\n")).toBe(true)
  })

  it("pauses on a corrupt mid-log line instead of silently resetting", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(taskCreated())
    await store.append(note("one"))
    await store.append(note("two"))
    await store.close()

    await rm(join(store.root, "snapshot.json"))
    const file = join(store.root, "events.jsonl")
    const lines = (await readFile(file, "utf8")).trimEnd().split("\n")
    lines[2] = '{"type":"task.note",'
    await writeFile(file, lines.join("\n") + "\n", "utf8")

    const reopened = createStore(dir)
    const { board, warnings } = await reopened.open()

    expect(board.status).toBe("paused")
    expect(board.paused_reason).toMatch(/corrupt/i)
    expect(board.last_seq).toBe(2)
    expect(board.tasks["T-1"]).toBeDefined()
    expect(warnings.some((warning) => /corrupt/i.test(warning))).toBe(true)
    await expect(reopened.append(budget(1))).rejects.toThrow(/paused/i)

    const text = await readFile(file, "utf8")
    expect(text).toContain('{"type":"task.note",')
    expect(reopened.state.last_seq).toBe(2)
  })

  it("blocks a live second owner and releases the lock on close", async () => {
    const dir = await tempDir()
    const first = createStore(dir)
    await first.open()
    const lockFile = join(first.root, "board.lock")
    const lock = JSON.parse(await readFile(lockFile, "utf8")) as { pid: number; token: string }
    expect(lock.pid).toBe(process.pid)

    const second = createStore(dir)
    await expect(second.open()).rejects.toThrow(/already open/i)
    await second.close()
    expect((await readFile(lockFile, "utf8")).length).toBeGreaterThan(0)

    await first.close()
    await expect(readFile(lockFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" })

    const third = createStore(dir)
    const { board } = await third.open()
    expect(board.id).toBe("ses_lead")
  })

  it("replaces a stale pid lock", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await mkdir(store.root, { recursive: true })
    await writeFile(
      join(store.root, "board.lock"),
      JSON.stringify({ pid: 2_147_483_647, token: "stale", board: "ses_lead", acquired_at: T0 }),
      "utf8",
    )

    const { board } = await store.open()
    expect(board.status).toBe("active")
    const lock = JSON.parse(await readFile(join(store.root, "board.lock"), "utf8")) as {
      pid: number
      token: string
    }
    expect(lock.pid).toBe(process.pid)
    expect(lock.token).not.toBe("stale")
  })

  it("writes artifacts under the board and rejects traversal in ids and names", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    const ref = await store.writeArtifact("T-1", "report.md", "hello")
    expect(ref).toBe(".agentkaban/boards/ses_lead/artifacts/T-1/report.md")
    expect(ref).not.toContain("\\")
    expect(await readFile(join(dir, ref), "utf8")).toBe("hello")
    expect(store.artifactRef("T-1", "report.md")).toBe(ref)
    expect(store.logRef("T-1")).toBe(".agentkaban/boards/ses_lead/logs/T-1.tail")

    const nested = await store.writeArtifact("T-1", "nested/out.txt", "nested")
    expect(nested).toBe(".agentkaban/boards/ses_lead/artifacts/T-1/nested/out.txt")
    expect(await readFile(join(dir, nested), "utf8")).toBe("nested")

    await expect(store.writeArtifact("../escape", "x.txt", "x")).rejects.toThrow(/task id/)
    await expect(store.writeArtifact("T-1", "../escape.txt", "x")).rejects.toThrow(/traversal/)
    await expect(store.writeArtifact("T-1", "/absolute.txt", "x")).rejects.toThrow(/relative/)
    await expect(store.writeArtifact("T-1", "C:\\absolute.txt", "x")).rejects.toThrow(/relative/)
    await expect(store.writeArtifact("T-1", "a//b.txt", "x")).rejects.toThrow(/empty or traversal/)
    expect(() => store.artifactRef("..", "x.txt")).toThrow(/task id/)
    expect(() => store.logRef("../T-1")).toThrow(/task id/)

    const sanitized = await store.writeArtifact("T-1", "bad:name?.txt", "x")
    expect(sanitized).toBe(".agentkaban/boards/ses_lead/artifacts/T-1/bad_name_.txt")
    expect(await readFile(join(dir, sanitized), "utf8")).toBe("x")
  })

  it("returns a bounded log tail and empty output when the log is missing", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()

    expect(await store.logTail("T-404")).toBe("")

    const file = join(store.root, "logs", "T-1.tail")
    await writeFile(file, "a\nb\nc\nd\ne\n", "utf8")
    expect(await store.logTail("T-1", 2)).toBe("d\ne")
    expect(await store.logTail("T-1")).toBe("a\nb\nc\nd\ne")

    const many = Array.from({ length: 250 }, (_, index) => "line " + index).join("\n") + "\n"
    await writeFile(file, many, "utf8")
    const tail = await store.logTail("T-1", 1000)
    expect(tail.split("\n")).toHaveLength(200)
    expect(tail.startsWith("line 50\n")).toBe(true)
    expect(tail.endsWith("line 249")).toBe(true)

    await expect(store.logTail("../T-1")).rejects.toThrow(/task id/)
  })

  it("exports board.md with status, task, and recent event information", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(taskCreated(makeTask({ title: "Build thing" })))
    await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "pending", to: "ready" },
    })

    await store.exportMarkdown()

    const markdown = await readFile(join(store.root, "board.md"), "utf8")
    expect(markdown).toContain("# AgentKaban board ses_lead")
    expect(markdown).toContain("- Status: active")
    expect(markdown).toContain("| T-1 | Build thing | - | P2 | build | 0 | - |")
    expect(markdown).toContain("## Ready")
    expect(markdown).toContain("## Recent events")
    expect(markdown).toContain("created T-1 Build thing")
    expect(markdown).toContain("pending -> ready")
    expect((await readdir(store.root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  })

  it("repairs a running task with an expired lease on open", async () => {
    const dir = await tempDir()
    const store = createStore(dir)
    await store.open()
    await store.append(taskCreated())
    await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "pending", to: "ready" },
    })
    const lease: Lease = { session: "ses_worker", expires_at: T0 + 5_000, renewed_at: T0, nudges: 0 }
    await store.append({
      type: "task.status",
      actor: "engine",
      task: "T-1",
      data: { from: "ready", to: "running", patch: { lease } },
    })
    expect(store.state.tasks["T-1"]?.status).toBe("running")
    expect(store.state.last_seq).toBe(4)
    await store.close()

    clock = T0 + 60_000
    const reopened = createStore(dir)
    const { board, warnings } = await reopened.open()

    expect(board.status).toBe("active")
    expect(board.last_seq).toBe(5)
    expect(board.tasks["T-1"]?.status).toBe("waiting_lead")
    expect(board.tasks["T-1"]?.waiting_reason).toBe("lease_expired")
    expect(warnings.some((warning) => /lease expired/i.test(warning))).toBe(true)

    const repair = await reopened.readEvents(5, 10)
    expect(repair.events).toHaveLength(1)
    expect(repair.events[0]).toMatchObject({
      type: "task.status",
      seq: 5,
      actor: "engine",
      task: "T-1",
      data: { from: "running", to: "waiting_lead", reason: "lease_expired" },
    })
  })
})
