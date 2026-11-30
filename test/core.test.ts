import { mkdtemp, readFile, writeFile, mkdir, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, beforeEach, afterEach } from "vitest"
import { BoardStore } from "../src/core/store"
import { scaffold } from "../src/core/scaffold"
import { canTransition } from "../src/core/state"
import { globsMayOverlap } from "../src/core/glob"
import { parseConfig, serializeConfig } from "../src/core/config"
import { DEFAULT_CONFIG } from "../src/core/config"

let directory = ""

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "openkaban-test-"))
  await scaffold(directory)
})

afterEach(async () => {
  await mkdir(directory, { recursive: true })
})

const store = () => new BoardStore(directory)

describe("task store", () => {
  it("creates Markdown tasks with sequential ids", async () => {
    const board = store()
    const a = await board.create({ title: "First task" }, "user", "user")
    const b = await board.create({ title: "Second task" }, "user", "user")
    expect(a.id).toBe("OK-0001")
    expect(b.id).toBe("OK-0002")
    const raw = await readFile(a.file!, "utf8")
    expect(raw).toContain("status: inbox")
    expect(raw).toContain("## Goal")
    expect((await board.listTasks()).tasks).toHaveLength(2)
  })

  it("enforces the state machine", async () => {
    const board = store()
    const task = await board.create({ title: "Move me" }, "user", "user")
    await board.move(task.id, "ready", "user", "user")
    await expect(board.move(task.id, "in_progress", "user", "user")).rejects.toThrow(/Illegal transition/)
    const claimed = await board.move(task.id, "in_progress", "dispatcher", "dispatcher")
    expect(claimed.status).toBe("in_progress")
    await expect(board.move(task.id, "done", "user", "user")).rejects.toThrow(/Illegal transition/)
    const done = await board.complete(task.id, "Shipped", "worker", "agent:build")
    expect(done.status).toBe("done")
    expect(done.body).toContain("## Result")
    expect(done.body).toContain("Shipped")
  })

  it("routes sign-off through Needs Review", async () => {
    const board = store()
    const task = await board.create({ title: "Risky" }, "user", "user")
    await board.move(task.id, "ready", "user")
    await board.move(task.id, "in_progress", "dispatcher", "dispatcher")
    const review = await board.complete(task.id, "Done", "worker", "agent:build", true)
    expect(review.status).toBe("needs_review")
    expect(review.review?.kind).toBe("signoff")
    const answered = await board.answerReview(task.id, "Approve")
    expect(answered.status).toBe("done")
  })

  it("adopts external edits and rejects stale revisions", async () => {
    const board = store()
    const task = await board.create({ title: "Human edit" }, "user", "user")
    const raw = await readFile(task.file!, "utf8")
    await writeFile(task.file!, raw.replace("title: Human edit", "title: Edited in Obsidian"), "utf8")
    const adopted = await board.getTask(task.id)
    expect(adopted?.title).toBe("Edited in Obsidian")
    expect(adopted?.revision).toBe(2)
    await expect(
      board.update(task.id, 1, "user", "user", (value) => {
        value.title = "stale"
      }),
    ).rejects.toThrow(/changed/)
    const updated = await board.update(task.id, 2, "user", "user", (value) => {
      value.title = "accepted"
    })
    expect(updated.revision).toBe(3)
  })

  it("rejects dependency cycles", async () => {
    const board = store()
    const a = await board.create({ title: "A" }, "user", "user")
    const b = await board.create({ title: "B" }, "user", "user")
    await board.update(a.id, a.revision, "planner", "agent:plan", (value) => {
      value.depends_on = [b.id]
    })
    await expect(
      board.update(b.id, b.revision, "planner", "agent:plan", (value) => {
        value.depends_on = [a.id]
      }),
    ).rejects.toThrow(/cycle/)
  })

  it("quarantines unparseable files", async () => {
    const board = store()
    await writeFile(join(directory, ".openkaban", "tasks", "OK-9999-broken.md"), "not frontmatter", "utf8")
    const result = await board.listTasks()
    expect(result.errors).toHaveLength(1)
    const invalid = await readdir(join(directory, ".openkaban", "_invalid"))
    expect(invalid.length).toBe(1)
    expect(await readdir(join(directory, ".openkaban", "tasks"))).toHaveLength(0)
  })
})

describe("config", () => {
  it("round-trips autonomy and guardrails", () => {
    const config = { ...DEFAULT_CONFIG, autonomy: "strict" as const, max_concurrent: 1 }
    const parsed = parseConfig(serializeConfig(config))
    expect(parsed.autonomy).toBe("strict")
    expect(parsed.max_concurrent).toBe(1)
    expect(parsed.max_depth).toBe(DEFAULT_CONFIG.max_depth)
  })
})

describe("transitions and globs", () => {
  it("keeps dispatcher claims exclusive", () => {
    expect(canTransition("ready", "in_progress", "dispatcher")).toBe(true)
    expect(canTransition("ready", "in_progress", "user")).toBe(false)
    expect(canTransition("in_progress", "done", "worker")).toBe(true)
  })

  it("conservatively detects overlapping touches", () => {
    expect(globsMayOverlap("src/api/**", "src/api/upload/**")).toBe(true)
    expect(globsMayOverlap("src/api/**", "src/ui/**")).toBe(false)
    expect(globsMayOverlap("src/**/*.ts", "src/a.ts")).toBe(true)
    expect(globsMayOverlap("docs/**", "src/**")).toBe(false)
  })
})
