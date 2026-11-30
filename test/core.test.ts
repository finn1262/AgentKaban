import { copyFile, mkdtemp, readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, beforeEach, afterEach } from "vitest"
import { BoardStore } from "../src/core/store"
import { scaffold } from "../src/core/scaffold"
import { canTransition } from "../src/core/state"
import { globsMayOverlap } from "../src/core/glob"
import { applyConfigPatch, normalizeConfig, parseConfig, serializeConfig } from "../src/core/config"
import { DEFAULT_CONFIG } from "../src/core/config"
import { OpenKabanRpc } from "../src/rpc"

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

  it("copies attachments into the board and detaches them", async () => {
    const board = store()
    const source = join(directory, "screenshot.png")
    await writeFile(source, Buffer.from("fake-image"), "utf8")
    const task = await board.create(
      {
        title: "Attach evidence",
        attachments: [{ path: source, name: "screenshot.png" }],
      },
      "user",
      "user",
    )
    expect(task.attachments).toHaveLength(1)
    expect(task.attachments[0].name).toBe("screenshot.png")
    expect(task.attachments[0].path).toMatch(/^\.openkaban\/attachments\/OK-0001\/screenshot\.png$/)
    const copied = join(directory, task.attachments[0].path)
    expect((await stat(copied)).isFile()).toBe(true)
    expect(await readFile(copied, "utf8")).toBe("fake-image")
    const raw = await readFile(task.file!, "utf8")
    expect(raw).toContain("attachments:")
    expect(raw).toContain("screenshot.png")
    expect((await board.getTask(task.id))?.attachments).toHaveLength(1)

    const detached = await board.detach(task.id, task.attachments[0].path)
    expect(detached.attachments).toHaveLength(0)
    await expect(stat(copied)).rejects.toThrow()
  })

  it("lets the user finish tasks directly from Inbox or Ready", async () => {
    const board = store()
    const inbox = await board.create({ title: "Quick win" }, "user", "user")
    expect((await board.move(inbox.id, "done", "user", "user")).status).toBe("done")
    const ready = await board.create({ title: "Ship it" }, "user", "user")
    await board.move(ready.id, "ready", "user", "user")
    expect((await board.move(ready.id, "done", "user", "user")).status).toBe("done")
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

  it("quarantines invalid YAML frontmatter even when the parser supplies a code", async () => {
    const board = store()
    await writeFile(
      join(directory, ".openkaban", "tasks", "OK-9997-bad-yaml.md"),
      "---\nid: OK-9997\ntitle: [\n---\nbody\n",
      "utf8",
    )
    const result = await board.listTasks()
    expect(result.errors).toHaveLength(1)
    expect(await readdir(join(directory, ".openkaban", "_invalid"))).toHaveLength(1)
  })

  it("rejects empty task titles before allocating a file", async () => {
    const board = store()
    await expect(board.create({ title: "   " }, "user", "user")).rejects.toThrow(/title/i)
    expect(await readdir(join(directory, ".openkaban", "tasks"))).toHaveLength(0)
  })

  it("confines attachment paths to the task's attachment folder", async () => {
    const board = store()
    const task = await board.create({ title: "Hand edited attachments" }, "user", "user")
    const raw = await readFile(task.file!, "utf8")
    expect(raw).toContain("attachments: []")
    const edited = raw.replace(
      "attachments: []",
      [
        "attachments:",
        "  - name: escape.txt",
        "    path: ../../escape.txt",
        "  - name: other.txt",
        "    path: .openkaban/attachments/OK-0002/other.txt",
        "  - name: valid.txt",
        "    path: .openkaban/attachments/OK-0001/valid.txt",
      ].join("\n"),
    )
    await writeFile(task.file!, edited, "utf8")
    const loaded = await board.getTask(task.id)
    expect(loaded?.attachments.map((attachment) => attachment.name)).toEqual(["valid.txt"])
    expect(loaded?.attachments[0].path).toBe(".openkaban/attachments/OK-0001/valid.txt")
  })

  it("quarantines duplicate task ids deterministically", async () => {
    const board = store()
    const first = await board.create({ title: "First" }, "user", "user")
    await copyFile(first.file!, join(directory, ".openkaban", "tasks", "OK-0001-zzz.md"))
    const result = await board.listTasks()
    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0].title).toBe("First")
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].message).toMatch(/Duplicate task id OK-0001/)
    expect(await readdir(join(directory, ".openkaban", "tasks"))).toEqual(["OK-0001-first.md"])
  })

  it("does not quarantine files that fail with a filesystem error", async () => {
    const board = store()
    const broken = join(directory, ".openkaban", "tasks", "OK-9998-directory.md")
    await mkdir(broken)
    const result = await board.listTasks()
    expect(result.tasks).toHaveLength(0)
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0].file).toBe("OK-9998-directory.md")
    expect(await readdir(join(directory, ".openkaban", "_invalid"))).toHaveLength(0)
    expect(await readdir(join(directory, ".openkaban", "tasks"))).toContain("OK-9998-directory.md")
  })
})

describe("rpc contract", () => {
  it("defines the project-wide board methods", () => {
    expect(OpenKabanRpc.id).toBe("openkaban.board")
    const methods = OpenKabanRpc.methods as Record<string, unknown>
    expect(methods.boards).toBeTruthy()
    expect(methods.attach).toBeTruthy()
    expect(methods.detach).toBeTruthy()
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

  it("fails closed on invalid YAML", async () => {
    const board = store()
    await writeFile(board.paths.config, "paused: [not-valid", "utf8")
    expect((await board.loadConfig()).paused).toBe(true)
    expect(parseConfig("not: [valid").paused).toBe(true)
  })

  it("applies autonomy presets unless the patch overrides the limits", () => {
    const strict = applyConfigPatch(DEFAULT_CONFIG, { autonomy: "strict" })
    expect(strict.auto_triage).toBe(false)
    expect(strict.max_concurrent).toBe(1)
    expect(strict.attempt_cap).toBe(2)
    const explicit = applyConfigPatch(DEFAULT_CONFIG, { autonomy: "strict", max_concurrent: 4 })
    expect(explicit.max_concurrent).toBe(4)
  })

  it("falls back to the default daily budget for invalid values", () => {
    expect(normalizeConfig({ daily_budget_usd: "not-a-number" }).daily_budget_usd).toBe(DEFAULT_CONFIG.daily_budget_usd)
    expect(normalizeConfig({ daily_budget_usd: Number.NaN }).daily_budget_usd).toBe(DEFAULT_CONFIG.daily_budget_usd)
    expect(normalizeConfig({ daily_budget_usd: 0 }).daily_budget_usd).toBe(0)
  })

  it("serializes concurrent config mutations without losing either change", async () => {
    const board = store()
    await Promise.all([
      board.mutateConfig((config) => {
        config.paused = true
      }),
      board.mutateConfig((config) => {
        config.max_concurrent = 7
      }),
    ])
    const config = await board.loadConfig()
    expect(config.paused).toBe(true)
    expect(config.max_concurrent).toBe(7)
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
