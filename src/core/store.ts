import { createHash, randomBytes } from "node:crypto"
import { copyFile, readFile, readdir, stat, writeFile, open, appendFile, mkdir, rename } from "node:fs/promises"
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path"
import { appendBody, goalOf, resultOf, serializeTask, splitFrontmatter, withResult } from "./frontmatter"
import { boardPaths, isEnabled, scaffold } from "./scaffold"
import { assertTransition, findCycle } from "./state"
import { DEFAULT_CONFIG, parseConfig, serializeConfig } from "./config"
import { exists, renameWithRetry, sleep, unlinkQuiet } from "./fsutil"
import type {
  Actor,
  Attachment,
  AttachmentSource,
  BoardConfig,
  BoardError,
  BoardSnapshot,
  CreateTaskInput,
  Review,
  Status,
  Task,
  TaskSummary,
} from "./types"

const hashOf = (text: string) => createHash("sha1").update(text).digest("hex")
const now = () => new Date().toISOString()

const slug = (title: string) => {
  const value = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
  return value || "task"
}

const normalizeId = (raw: unknown): string => String(raw ?? "").trim().toUpperCase()

const asStringArray = (raw: unknown): string[] =>
  Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : []

const STATUS_VALUES: Status[] = ["inbox", "ready", "in_progress", "needs_review", "blocked", "done", "cancelled"]

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const MAX_ATTACHMENTS = 20
const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
}

const attachmentName = (raw: string): string => {
  const cleaned = basename(raw)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .trim()
    .slice(0, 120)
  if (!cleaned) return "file"
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(cleaned)) return "_" + cleaned
  return cleaned
}

const mimeOf = (name: string) => MIME[extname(name).toLowerCase()] ?? "application/octet-stream"
const asRelative = (path: string) => path.split(sep).join("/")

function normalizeAttachments(raw: unknown): Attachment[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((value): value is Record<string, unknown> => !!value && typeof value === "object")
    .filter((value) => typeof value.path === "string" && value.path.trim())
    .slice(0, MAX_ATTACHMENTS)
    .map((value) => {
      const filePath = asRelative(String(value.path).trim())
      const name = String(value.name ?? basename(filePath)).trim() || basename(filePath)
      return {
        name,
        path: filePath,
        size: value.size === undefined || value.size === null ? undefined : Number.isFinite(Number(value.size)) ? Number(value.size) : undefined,
        mime: value.mime ? String(value.mime) : mimeOf(name),
      }
    })
}

function normalizeTask(data: Record<string, unknown>, body: string, file: string): Task {
  const id = normalizeId(data.id)
  if (!/^OK-[0-9]{4,}$/.test(id)) throw new Error("Invalid task id: " + String(data.id))
  const title = String(data.title ?? "").trim()
  if (!title) throw new Error("Task has no title")
  const status = String(data.status ?? "inbox") as Status
  if (!STATUS_VALUES.includes(status)) throw new Error("Invalid status: " + status)
  const priority = Number(data.priority ?? 2)
  if (![0, 1, 2, 3].includes(priority)) throw new Error("Invalid priority: " + String(data.priority))

  let lease: Task["lease"]
  const leaseRaw = data.lease
  if (leaseRaw && typeof leaseRaw === "object") {
    const value = leaseRaw as Record<string, unknown>
    if (value.session) {
      lease = {
        session: String(value.session),
        expires: Number(value.expires ?? 0),
        attempt: Number(value.attempt ?? 1),
        nudged: value.nudged === true,
        started: value.started ? String(value.started) : undefined,
      }
    }
  }

  let review: Review | undefined
  const reviewRaw = data.review
  if (reviewRaw && typeof reviewRaw === "object") {
    const value = reviewRaw as Record<string, unknown>
    review = {
      kind:
        value.kind === "approval" || value.kind === "signoff" || value.kind === "failure"
          ? value.kind
          : "question",
      question: String(value.question ?? ""),
      options: asStringArray(value.options),
      default: value.default === undefined || value.default === null ? undefined : String(value.default),
      proceed_after: value.proceed_after ? String(value.proceed_after) : undefined,
      risk: value.risk === "high" ? "high" : "normal",
      asked_by: value.asked_by ? String(value.asked_by) : undefined,
      answer: value.answer === undefined || value.answer === null ? undefined : String(value.answer),
      answered_by: value.answered_by ? String(value.answered_by) : undefined,
      answered_at: value.answered_at ? String(value.answered_at) : undefined,
    }
  }

  return {
    id,
    title,
    status,
    priority: priority as Task["priority"],
    priority_locked: data.priority_locked === true,
    kind: data.kind === "goal" ? "goal" : "task",
    created_by: String(data.created_by ?? "user"),
    assignee: data.assignee ? String(data.assignee) : undefined,
    parent: data.parent ? normalizeId(data.parent) : undefined,
    depends_on: asStringArray(data.depends_on).map(normalizeId),
    touches: asStringArray(data.touches),
    labels: asStringArray(data.labels),
    attachments: normalizeAttachments(data.attachments),
    risk: data.risk === "high" ? "high" : "normal",
    revision: Number(data.revision ?? 1) || 1,
    lease,
    review,
    blocked_reason: data.blocked_reason ? String(data.blocked_reason) : undefined,
    created: String(data.created ?? now()),
    updated: String(data.updated ?? now()),
    body: body.replace(/^\s*\n/, "").trimEnd() + "\n",
    file,
  }
}

export class StaleRevisionError extends Error {
  constructor(public readonly current: Task) {
    super("Task " + current.id + " changed (revision " + current.revision + "); reload and retry")
    this.name = "StaleRevisionError"
  }
}

export class BoardStore {
  readonly paths: ReturnType<typeof boardPaths>
  private queue: Promise<unknown> = Promise.resolve()
  private cache = new Map<string, { hash: string; revision: number }>()

  constructor(readonly directory: string) {
    this.paths = boardPaths(resolve(directory))
  }

  exists(): Promise<boolean> {
    return isEnabled(this.directory)
  }

  async ensure(): Promise<void> {
    await scaffold(this.directory)
  }

  async loadConfig(): Promise<BoardConfig> {
    try {
      return parseConfig(await readFile(this.paths.config, "utf8"))
    } catch {
      return { ...DEFAULT_CONFIG }
    }
  }

  async saveConfig(config: BoardConfig): Promise<BoardConfig> {
    await this.ensure()
    await writeFile(this.paths.config, serializeConfig(config), "utf8")
    return config
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const path = join(this.paths.locks, "board.lock")
    await mkdir(this.paths.locks, { recursive: true })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const handle = await open(path, "wx")
        await handle.writeFile(JSON.stringify({ pid: process.pid, time: Date.now() }))
        await handle.close()
        try {
          return await fn()
        } finally {
          await unlinkQuiet(path)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        try {
          const raw = await readFile(path, "utf8")
          const value = JSON.parse(raw) as { time?: number }
          if (Date.now() - Number(value.time ?? 0) > 30_000) {
            await unlinkQuiet(path)
            continue
          }
        } catch {
          await unlinkQuiet(path)
          continue
        }
        await sleep(50)
      }
    }
    throw new Error("Could not acquire .openkaban write lock")
  }

  async allocateId(): Promise<string> {
    await mkdir(this.paths.ids, { recursive: true })
    const files = await readdir(this.paths.tasks).catch(() => [] as string[])
    let max = 0
    for (const file of files) {
      const match = file.match(/^OK-([0-9]{4,})/)
      if (match) max = Math.max(max, Number(match[1]))
    }
    const markers = await readdir(this.paths.ids).catch(() => [] as string[])
    for (const marker of markers) {
      const match = marker.match(/^([0-9]{4,})$/)
      if (match) max = Math.max(max, Number(match[1]))
    }
    for (let n = max + 1; n < max + 10_000; n += 1) {
      const value = String(n).padStart(4, "0")
      try {
        const handle = await open(join(this.paths.ids, value), "wx")
        await handle.close()
        return "OK-" + value
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
        throw error
      }
    }
    throw new Error("Could not allocate a task id")
  }

  private async readTaskFile(file: string): Promise<Task> {
    const raw = await readFile(file, "utf8")
    const parsed = splitFrontmatter(raw)
    const task = normalizeTask(parsed.data, parsed.body, file)
    if (!basename(file).startsWith(task.id)) throw new Error("Filename does not match id " + task.id)
    const hash = hashOf(raw)
    const cached = this.cache.get(task.id)
    let revision = Math.max(task.revision, cached?.revision ?? 0)
    if (cached && cached.hash !== hash) {
      revision = Math.max(revision, cached.revision + 1)
      await this.log("system", "external_edit", task.id, "Adopted an edit made outside OpenKaban")
    }
    task.revision = revision
    this.cache.set(task.id, { hash, revision })
    return task
  }

  async listTasks(): Promise<{ tasks: Task[]; errors: BoardError[] }> {
    const errors: BoardError[] = []
    const files = await readdir(this.paths.tasks).catch(() => [] as string[])
    const tasks: Task[] = []
    for (const name of files) {
      if (!name.endsWith(".md")) continue
      const file = join(this.paths.tasks, name)
      try {
        tasks.push(await this.readTaskFile(file))
      } catch (error) {
        errors.push({ file: name, message: (error as Error).message })
        await this.quarantine(file, error as Error).catch(() => undefined)
      }
    }
    tasks.sort((a, b) => a.id.localeCompare(b.id))
    return { tasks, errors }
  }

  async getTask(id: string): Promise<Task | undefined> {
    const { tasks } = await this.listTasks()
    return tasks.find((task) => task.id === normalizeId(id))
  }

  async create(input: CreateTaskInput, actor: Actor, actorName?: string): Promise<Task> {
    return this.run(() =>
      this.withLock(async () => {
        await this.ensure()
        const { tasks } = await this.listTasks()
        const id = await this.allocateId()
        const timestamp = now()
        const body = input.body?.trim() || "## Goal\n" + input.title.trim() + "\n"
        const task: Task = {
          id,
          title: input.title.trim(),
          status: "inbox",
          priority: input.priority ?? 2,
          priority_locked: actor === "user" && input.priority !== undefined,
          kind: input.kind ?? "task",
          created_by: input.created_by ?? actorName ?? actor,
          assignee: input.assignee,
          parent: input.parent,
          depends_on: input.depends_on ?? [],
          touches: input.touches ?? [],
          labels: input.labels ?? [],
          attachments: [],
          risk: input.risk ?? "normal",
          revision: 1,
          created: timestamp,
          updated: timestamp,
          body: body.endsWith("\n") ? body : body + "\n",
        }
        const knownIds = new Set(tasks.map((value) => value.id))
        for (const dependency of task.depends_on) {
          if (!knownIds.has(dependency)) throw new Error("Dependency " + dependency + " does not exist")
        }
        const cycle = findCycle(tasks, task.id, task.depends_on)
        if (cycle) throw new Error("Dependency cycle: " + cycle.join(" -> "))
        await this.addAttachments(task, input.attachments ?? [])
        const file = join(this.paths.tasks, task.id + "-" + slug(task.title) + ".md")
        const serialized = serializeTask(task)
        await this.atomicWrite(file, serialized)
        task.file = file
        this.cache.set(id, { hash: hashOf(serialized), revision: 1 })
        await this.log(actorName ?? actor, "created", id, task.title)
        return task
      }),
    )
  }

  async update(
    id: string,
    expectedRevision: number | undefined,
    actor: Actor,
    actorName: string | undefined,
    mutate: (task: Task, all: Task[]) => void | Promise<void>,
  ): Promise<Task> {
    return this.run(() =>
      this.withLock(async () => {
        const all = await this.listTasks()
        const task = all.tasks.find((value) => value.id === normalizeId(id))
        if (!task) throw new Error("Task " + id + " not found")
        const cached = this.cache.get(task.id)
        const currentRevision = Math.max(task.revision, cached?.revision ?? 0)
        task.revision = currentRevision
        if (expectedRevision !== undefined && currentRevision !== expectedRevision) {
          throw new StaleRevisionError(task)
        }
        const before = task.status
        await mutate(task, all.tasks)
        if (task.status !== before) assertTransition(before, task.status, actor)
        const knownIds = new Set(all.tasks.map((value) => value.id))
        for (const dependency of task.depends_on) {
          if (!knownIds.has(dependency)) throw new Error("Dependency " + dependency + " does not exist")
        }
        const cycle = findCycle(all.tasks, task.id, task.depends_on)
        if (cycle) throw new Error("Dependency cycle: " + cycle.join(" -> "))
        task.revision += 1
        task.updated = now()
        if (!task.file) throw new Error("Task " + task.id + " has no file")
        const serialized = serializeTask(task)
        await this.atomicWrite(task.file, serialized)
        this.cache.set(task.id, { hash: hashOf(serialized), revision: task.revision })
        await this.log(actorName ?? actor, "updated", task.id, before + " -> " + task.status)
        return task
      }),
    )
  }

  async move(
    id: string,
    status: Status,
    actor: Actor,
    actorName?: string,
    expectedRevision?: number,
  ): Promise<Task> {
    return this.update(id, expectedRevision, actor, actorName, (task) => {
      task.status = status
    })
  }

  async complete(
    id: string,
    result: string,
    actor: Actor,
    actorName?: string,
    signoff?: boolean,
  ): Promise<Task> {
    return this.update(id, undefined, actor, actorName, (task) => {
      task.body = withResult(task.body, result)
      task.lease = undefined
      if (signoff) {
        task.status = "needs_review"
        task.review = {
          kind: "signoff",
          question: "Approve this result?",
          options: ["Approve", "Request changes"],
          default: "Approve",
          risk: task.risk,
          asked_by: actorName ?? actor,
        }
      } else {
        task.status = "done"
        task.review = undefined
      }
    })
  }

  async answerReview(id: string, answer: string, actorName = "user"): Promise<Task> {
    return this.update(id, undefined, "user", actorName, (task) => {
      if (task.status !== "needs_review" || !task.review) {
        throw new Error("Task " + task.id + " is not awaiting review")
      }
      const value = answer.trim()
      task.review.answer = value
      task.review.answered_by = actorName
      task.review.answered_at = now()
      task.lease = undefined
      if (task.review.kind === "failure" && /^\s*cancel\s*$/i.test(value)) {
        task.status = "cancelled"
      } else if (task.review.kind === "signoff" && /approve/i.test(value)) {
        task.status = "done"
      } else {
        task.status = "ready"
      }
    })
  }

  async comment(id: string, text: string, actorName = "user"): Promise<Task> {
    return this.update(id, undefined, "user", actorName, (task) => {
      task.body = appendBody(task.body, "Note " + now(), text)
    })
  }

  async attach(
    id: string,
    source: AttachmentSource,
    actor: Actor = "user",
    actorName = "user",
    expectedRevision?: number,
  ): Promise<Task> {
    return this.update(id, expectedRevision, actor, actorName, async (task) => {
      await this.addAttachments(task, [source])
    })
  }

  async detach(
    id: string,
    path: string,
    actor: Actor = "user",
    actorName = "user",
    expectedRevision?: number,
  ): Promise<Task> {
    const target = asRelative(path)
    const updated = await this.update(id, expectedRevision, actor, actorName, (task) => {
      const attachment = task.attachments.find((file) => file.path === target)
      if (!attachment) throw new Error("Attachment " + path + " is not on task " + task.id)
      task.attachments = task.attachments.filter((file) => file.path !== target)
    })
    const root = resolve(this.paths.attachments)
    const file = resolve(this.directory, target)
    if (file.toLowerCase().startsWith((root + sep).toLowerCase())) await unlinkQuiet(file)
    return updated
  }

  private async addAttachments(task: Task, sources: AttachmentSource[]): Promise<void> {
    if (!sources.length) return
    if (task.attachments.length + sources.length > MAX_ATTACHMENTS) {
      throw new Error("A task can hold at most " + MAX_ATTACHMENTS + " attachments")
    }
    const created: string[] = []
    const before = task.attachments.length
    try {
      for (const source of sources) {
        const copied = await this.copyAttachment(task, source)
        if (copied) created.push(copied)
      }
    } catch (error) {
      task.attachments = task.attachments.slice(0, before)
      await Promise.all(created.map((file) => unlinkQuiet(file)))
      throw error
    }
  }

  private async copyAttachment(task: Task, source: AttachmentSource): Promise<string | undefined> {
    const from = resolve(String(source.path ?? ""))
    if (!source.path?.trim()) throw new Error("Attachment path is empty")
    const info = await stat(from).catch(() => undefined)
    if (!info?.isFile()) throw new Error("Attachment is not a file: " + from)
    if (info.size > MAX_ATTACHMENT_BYTES) {
      throw new Error("Attachment is too large (max " + Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024) + " MB)")
    }
    const directory = join(this.paths.attachments, task.id)
    await mkdir(directory, { recursive: true })
    const name = await this.uniqueName(directory, attachmentName(source.name || basename(from)))
    const target = join(directory, name)
    let copied: string | undefined
    if (resolve(target).toLowerCase() !== from.toLowerCase()) {
      await copyFile(from, target)
      copied = target
    }
    task.attachments.push({
      name,
      path: asRelative(relative(this.directory, target)),
      size: info.size,
      mime: mimeOf(name),
    })
    return copied
  }

  private async uniqueName(directory: string, name: string): Promise<string> {
    const ext = extname(name)
    const stem = name.slice(0, name.length - ext.length) || "file"
    for (let index = 1; index < 1000; index += 1) {
      const candidate = index === 1 ? name : stem + "-" + index + ext
      if (!(await exists(join(directory, candidate)))) return candidate
    }
    throw new Error("Could not allocate an attachment name")
  }

  async appendActivity(actor: string, action: string, id: string | undefined, detail: string): Promise<void> {
    await this.log(actor, action, id, detail)
  }

  private async log(actor: string, action: string, id: string | undefined, detail: string): Promise<void> {
    try {
      await mkdir(this.paths.activity, { recursive: true })
      const month = new Date().toISOString().slice(0, 7)
      const file = join(this.paths.activity, month + ".jsonl")
      const line = JSON.stringify({ time: now(), actor, action, id, detail }) + "\n"
      await appendFile(file, line, "utf8")
    } catch {
      /* activity is best effort */
    }
  }

  private async atomicWrite(file: string, content: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const temp = join(
      dirname(file),
      "." + basename(file) + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp",
    )
    const handle = await open(temp, "w")
    try {
      await handle.writeFile(content, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await renameWithRetry(temp, file)
    } catch (error) {
      await unlinkQuiet(temp)
      throw error
    }
  }

  private async quarantine(file: string, error: Error): Promise<void> {
    await mkdir(this.paths.invalid, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    const target = join(this.paths.invalid, basename(file) + "." + stamp)
    await rename(file, target)
    await this.log("system", "quarantined", undefined, relative(this.directory, file) + ": " + error.message)
  }

  snapshot(tasks: Task[], errors: BoardError[], config: BoardConfig, name?: string): BoardSnapshot {
    const counts = {
      inbox: 0,
      ready: 0,
      in_progress: 0,
      needs_review: 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
    }
    for (const task of tasks) counts[task.status] += 1
    const summaries: TaskSummary[] = tasks.map((task) => ({
      ...task,
      file: task.file ?? "",
      goal: goalOf(task.body),
      result: resultOf(task.body),
      body: task.body,
    }))
    const revision = createHash("sha1")
      .update(tasks.map((task) => task.id + ":" + task.revision + ":" + task.updated).join("|"))
      .update(config.autonomy + String(config.paused))
      .digest("hex")
    return {
      directory: resolve(this.directory),
      name: name ?? basename(this.directory),
      exists: true,
      paused: config.paused,
      config,
      tasks: summaries,
      counts,
      errors,
      revision,
    }
  }
}
