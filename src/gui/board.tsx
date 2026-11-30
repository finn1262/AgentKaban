import { For, Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js"
import { usePlugin, type MountedSession, type SetupContext } from "@opencode/plugin/gui"
import type { definition } from "./definition"
import type { BoardView, ProjectView, TaskView } from "../rpc"
import { canTransition } from "../core/state"
import { emptyCounts } from "../core/types"
import { boardClient, dirName, errorText } from "./client"

type Ctx = SetupContext<typeof definition>

const COLUMNS = [
  { status: "needs_review", labelKey: "status.needs_review" },
  { status: "inbox", labelKey: "status.inbox" },
  { status: "ready", labelKey: "status.ready" },
  { status: "in_progress", labelKey: "status.in_progress" },
  { status: "blocked", labelKey: "status.blocked" },
  { status: "done", labelKey: "status.done" },
  { status: "cancelled", labelKey: "status.cancelled" },
] as const

type ScopedTask = { task: TaskView; directory: string; project: string }

const MOVE_REQUIRES_AGENT = new Set<TaskView["status"]>(["in_progress", "needs_review"])
const canMoveTo = (from: TaskView["status"], to: TaskView["status"]) =>
  !MOVE_REQUIRES_AGENT.has(to) && canTransition(from, to, "user")
const priorityClass = (priority: number) => "ok-priority p" + priority
const priorityLabel = (priority: number) => ["Urgent", "High", "Normal", "Low"][priority] ?? "Normal"
const splitList = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
const compact = <T extends Record<string, unknown>>(value: T): T => {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) if (item !== undefined) result[key] = item
  return result as T
}
const hostSeparator = (directory: string) => {
  // Windows drive or UNC paths need a backslash; POSIX paths keep the forward slash.
  if (/^[a-zA-Z]:[\\/]/.test(directory) || directory.startsWith("\\\\")) return "\\"
  if (directory.startsWith("/")) return "/"
  return directory.includes("\\") && !directory.includes("/") ? "\\" : "/"
}
const projectPath = (directory: string, path: string) => {
  const base = directory.replace(/[\\/]+$/, "")
  return path ? base + hostSeparator(directory) + path.replace(/^[\\/]+/, "") : base
}
const hue = (name: string) => {
  let value = 0
  for (const char of name) value = (value * 31 + char.charCodeAt(0)) % 360
  return value
}

export function Board(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()
  const api = boardClient(ctx)
  const [board, setBoard] = createSignal<BoardView>()
  const [boards, setBoards] = createSignal<BoardView[]>([])
  const [projects, setProjects] = createSignal<ProjectView[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [query, setQuery] = createSignal("")
  const [filter, setFilter] = createSignal<"all" | "needs" | "running">("all")
  let sequence = 0

  const [scope, setScope] = createSignal(ctx.stores.selected.value.directory || "")
  const cleanPath = (value: string) => {
    const stripped = (value || "").replace(/[\\/]+$/, "")
    // Preserve a root such as "/" while still treating a trailing separator as insignificant elsewhere.
    return stripped || value || ""
  }
  const sameDirectory = (a: string, b: string) => {
    // Windows paths are case-insensitive; POSIX paths are not. Normalize separators on both.
    const normalize = (value: string) => {
      const normalized = cleanPath(value).replace(/\\/g, "/")
      const windows = /^[a-zA-Z]:\//.test(normalized) || normalized.startsWith("//")
      return windows ? normalized.toLowerCase() : normalized
    }
    return normalize(a) === normalize(b)
  }

  const all = () => !scope()
  const directory = () => scope() || props.session.directory
  const enabled = () => projects().filter((project) => project.exists)
  const rail = () => {
    const list = enabled()
    const current = scope()
    if (!current || list.some((project) => sameDirectory(project.directory, current))) return list
    const known = projects().find((project) => sameDirectory(project.directory, current))
    return [
      ...list,
      known ?? {
        directory: current,
        name: dirName(current),
        exists: false,
        paused: false,
        counts: emptyCounts(),
        needsReview: 0,
      },
    ]
  }
  const projectName = (dir: string) =>
    projects().find((project) => sameDirectory(project.directory, dir))?.name ??
    boards().find((value) => sameDirectory(value.directory, dir))?.name ??
    dirName(dir)

  const withScopeProject = (list: ProjectView[], dir: string, value?: BoardView): ProjectView[] => {
    if (!dir) return list
    const index = list.findIndex((project) => sameDirectory(project.directory, dir))
    if (index < 0) {
      return [
        ...list,
        {
          directory: dir,
          name: value?.name ?? dirName(dir),
          exists: value?.exists ?? true,
          paused: value?.paused ?? false,
          counts: value?.counts ?? emptyCounts(),
          needsReview: value?.counts?.needs_review ?? 0,
        },
      ].sort((a, b) => a.name.localeCompare(b.name))
    }
    if (!value) return list
    const found = list[index]
    const next = [...list]
    next[index] = {
      ...found,
      directory: dir,
      name: value.name || found.name,
      exists: value.exists,
      paused: value.paused,
      counts: value.counts,
      needsReview: value.counts.needs_review,
    }
    return next
  }

  // The selected directory must always have an option, even before projects load or if the RPC omits it.
  const scopeOptions = () => withScopeProject(projects(), scope())

  const collectDirectories = async (current: string) => {
    const directories = new Set<string>()
    const server = ctx.servers.get("sidecar")
    try {
      await server?.data.project.sync()
    } catch {
      /* project sync is best effort */
    }
    for (const project of server?.data.project.list() ?? []) directories.add(project.canonical)
    for (const session of ctx.sessions.list()) {
      const dir = session.location?.directory
      if (dir) directories.add(dir)
    }
    directories.add(props.session.directory)
    if (current) directories.add(current)
    for (const dir of ctx.stores.customProjects.value.directories) directories.add(dir)
    return [...directories].filter(Boolean)
  }

  const loadProjects = async (current: string) => {
    let list: ProjectView[] = projects()
    try {
      const directories = await collectDirectories(current)
      list = (await api.projects({ directories })).projects
    } catch {
      // Keep the last usable list (and the selected directory) rather than dropping the dropdown.
    }
    return [...withScopeProject(list, current)].sort((a, b) => a.name.localeCompare(b.name))
  }

  const load = async (dir: string) => {
    const current = ++sequence
    try {
      const list = await loadProjects(dir)
      if (current !== sequence) return
      setProjects(list)
      if (dir) {
        const value = await api.board({ directory: dir })
        if (current !== sequence) return
        setBoard(value)
        setBoards(value.exists ? [value] : [])
        setProjects((previous) => withScopeProject(previous, dir, value))
      } else {
        const directories = list.filter((project) => project.exists).map((project) => project.directory)
        const value = await api.boards({ directories })
        if (current !== sequence) return
        setBoard(undefined)
        setBoards(value.boards)
      }
      setError("")
    } catch (cause) {
      if (current !== sequence) return
      setError(errorText(cause))
    } finally {
      if (current === sequence) setLoading(false)
    }
  }

  const applyScope = (dir: string) => {
    setScope(dir)
    // Never show cards from the previous project while the new board is loading.
    setBoard(undefined)
    setBoards([])
    setError("")
    setLoading(true)
    void load(dir)
  }

  const select = (dir: string) => {
    // Set the local scope first: the global store may apply asynchronously.
    applyScope(dir)
    ctx.stores.selected.update((draft) => {
      draft.directory = dir
    })
  }

  // The host may apply the global store update late, so keep the native select in sync with the local scope.
  let scopeSelect: HTMLSelectElement | undefined
  createEffect(() => {
    scope() // track the local scope
    projects() // track options as they arrive
    queueMicrotask(() => {
      if (!scopeSelect) return
      const dir = scope()
      if (!dir) {
        if (scopeSelect.value !== "") scopeSelect.value = ""
        return
      }
      const match = [...scopeSelect.options].find((option) => sameDirectory(option.value, dir))
      if (match && scopeSelect.value !== match.value) scopeSelect.selectedIndex = match.index
    })
  })

  const openCreate = (directory = "", title = "") => {
    ctx.dialogs.open((dialog) => (
      <CreateTask
        ctx={ctx}
        projects={projects()}
        defaultDirectory={
          directory ||
          scope() ||
          projects().find((project) => project.directory === props.session.directory)?.directory ||
          enabled()[0]?.directory ||
          props.session.directory
        }
        initialTitle={title}
        onClose={dialog.close}
        onCreated={() => void load(scope())}
      />
    ))
  }

  const openTask = (scoped: ScopedTask) => {
    ctx.dialogs.open((dialog) => (
      <TaskDetail
        ctx={ctx}
        directory={scoped.directory}
        project={scoped.project}
        id={scoped.task.id}
        onClose={dialog.close}
        onChange={() => void load(scope())}
      />
    ))
  }

  const move = async (scoped: ScopedTask, status: TaskView["status"]) => {
    if (status === "in_progress") {
      ctx.toast.show({ variant: "default", title: ctx.t("task.notReady") })
      return
    }
    try {
      await api.move({
        directory: scoped.directory,
        id: scoped.task.id,
        status,
        revision: scoped.task.revision,
      })
      ctx.toast.show({ variant: "success", title: ctx.t("task.moved") })
      await load(scope())
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
      await load(scope())
    }
  }

  const start = async (scoped: ScopedTask) => {
    try {
      await api.run({ directory: scoped.directory, id: scoped.task.id })
      ctx.toast.show({ variant: "success", title: ctx.t("status.in_progress") })
      await load(scope())
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
      await load(scope())
    }
  }

  const togglePause = async () => {
    const dir = scope()
    const value = board()
    if (!dir || !value?.exists) return
    try {
      await api.pause({ directory: dir, paused: !value.paused })
      await load(scope())
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  const triage = async () => {
    const dir = scope()
    if (!dir) return
    try {
      const result = await api.triage({ directory: dir })
      ctx.toast.show({
        variant: result.started ? "success" : "default",
        title: result.started ? ctx.t("toast.triage") : ctx.t("toast.triageBusy"),
      })
      await load(scope())
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  const enable = async (dir = directory()) => {
    if (!dir) return
    try {
      await api.enable({ directory: dir })
      ctx.toast.show({ variant: "success", title: ctx.t("toast.enabled") })
      await load(scope())
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  const addProject = async () => {
    try {
      let dir: string | undefined
      if (ctx.desktop) {
        dir = (await ctx.desktop.pick({ directory: true, title: ctx.t("board.addProject.title") }))[0]
      } else {
        dir = await ctx.dialogs.prompt({ title: ctx.t("board.addProject.title") })
      }
      if (!dir) return
      ctx.stores.customProjects.update((draft) => {
        if (!draft.directories.includes(dir!)) draft.directories.push(dir!)
      })
      await api.enable({ directory: dir })
      select(dir)
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  createEffect(
    on(
      () => ctx.stores.selected.value.directory,
      (dir) => {
        const next = dir || ""
        if (sameDirectory(next, scope())) return
        applyScope(next)
      },
    ),
  )

  const scoped = (): ScopedTask[] => {
    if (all()) {
      return boards().flatMap((value) =>
        value.tasks.map((task) => ({ task, directory: value.directory, project: value.name })),
      )
    }
    const value = board()
    if (!value?.exists) return []
    return value.tasks.map((task) => ({ task, directory: value.directory, project: value.name }))
  }

  const visible = (status?: string) => {
    const term = query().trim().toLowerCase()
    return scoped()
      .filter((item) => (status ? item.task.status === status : true))
      .filter((item) => {
        if (filter() === "needs") return item.task.status === "needs_review"
        if (filter() === "running") return item.task.status === "in_progress"
        return true
      })
      .filter((item) => {
        if (!term) return true
        return [item.task.id, item.task.title, item.task.body, item.project, item.task.labels.join(" ")]
          .join(" ")
          .toLowerCase()
          .includes(term)
      })
      .sort((a, b) => {
        if (a.task.status === "done" && b.task.status === "done") {
          return b.task.updated.localeCompare(a.task.updated)
        }
        return a.task.priority - b.task.priority || a.task.created.localeCompare(b.task.created)
      })
  }

  const counts = () => {
    const current = { inbox: 0, ready: 0, in_progress: 0, needs_review: 0, blocked: 0, done: 0, cancelled: 0 }
    const source = all() ? boards().map((value) => value.counts) : board()?.exists ? [board()!.counts] : []
    for (const value of source) {
      current.inbox += value.inbox
      current.ready += value.ready
      current.in_progress += value.in_progress
      current.needs_review += value.needs_review
      current.blocked += value.blocked
      current.done += value.done
      current.cancelled += value.cancelled
    }
    return current
  }

  const drop = (event: DragEvent, status: string) => {
    event.preventDefault()
    const raw =
      event.dataTransfer?.getData("application/x-openkaban") || event.dataTransfer?.getData("text/plain") || ""
    if (!raw) return
    let item: ScopedTask | undefined
    try {
      const parsed = JSON.parse(raw) as { directory?: string; id?: string }
      item = scoped().find(
        (value) =>
          value.task.id === parsed.id &&
          (!parsed.directory || value.directory.toLowerCase() === parsed.directory.toLowerCase()),
      )
    } catch {
      item = scoped().find((value) => value.task.id === raw)
    }
    if (!item || item.task.status === status) return
    if (!canMoveTo(item.task.status, status as TaskView["status"])) {
      ctx.toast.show({ variant: "default", title: ctx.t("task.moveNotAllowed") })
      return
    }
    void move(item, status as TaskView["status"])
  }

  const dragData = (item: ScopedTask) => JSON.stringify({ directory: item.directory, id: item.task.id })

  createEffect(() => {
    const compose = ctx.stores.compose.value
    if (compose.request <= compose.consumed) return
    ctx.stores.compose.update((draft) => {
      draft.consumed = draft.request
    })
    openCreate(compose.directory, compose.title)
  })

  onMount(() => {
    void load(scope())
    const timer = setInterval(() => void load(scope()), 10_000)
    let off: () => void = () => {}
    try {
      off = api.events.on("changed", (event) => {
        const dir = event.data.directory?.toLowerCase()
        if (!dir || all() || sameDirectory(dir, scope())) void load(scope())
      })
    } catch {
      /* polling covers an older host without RPC events */
    }
    onCleanup(() => {
      clearInterval(timer)
      off()
    })
  })

  return (
    <div class="ok-shell">
      <div class="ok-topbar">
        <div class="ok-brand">
          <span class="ok-brand-mark">K</span>
          <span class="ok-brand-name">{ctx.t("title")}</span>
          <Show when={counts().needs_review > 0}>
            <span class="ok-badge">{counts().needs_review} {ctx.t("board.needs")}</span>
          </Show>
          <Show when={counts().in_progress > 0}>
            <span class="ok-badge blue">{counts().in_progress} {ctx.t("board.workers")}</span>
          </Show>
          <Show when={board()?.paused}>
            <span class="ok-badge muted">{ctx.t("board.paused")}</span>
          </Show>
        </div>
        <div class="ok-actions">
          <button class="ok-button primary" onClick={() => openCreate()}>+ {ctx.t("board.newTask")}</button>
          <button class="ok-icon-button" title={ctx.t("board.refresh")} onClick={() => void load(scope())}>↻</button>
        </div>
      </div>

      <div class="ok-scopebar">
        <select
          ref={scopeSelect}
          class="ok-select ok-scope"
          value={scope()}
          onChange={(event) => select(event.currentTarget.value)}
        >
          <option value="" selected={!scope()}>{ctx.t("board.all")}</option>
          <For each={scopeOptions()}>
            {(project) => (
              <option value={project.directory} selected={sameDirectory(project.directory, scope())}>
                {project.name}
                {project.exists ? "" : " (" + ctx.t("board.projectMissing") + ")"}
              </option>
            )}
          </For>
        </select>
        <button class="ok-button" onClick={() => void addProject()}>+ {ctx.t("board.addProject")}</button>
        <Show when={scope() && board()?.exists}>
          <button class="ok-button" onClick={() => void triage()}>{ctx.t("board.plan")}</button>
          <button class="ok-button" onClick={() => void togglePause()}>
            {board()?.paused ? ctx.t("board.resume") : ctx.t("board.pause")}
          </button>
        </Show>
      </div>

      <Show when={rail().length > 0}>
        <div class="ok-projectrail">
          <button class={"ok-projectchip" + (all() ? " active" : "")} onClick={() => select("")}>
            <span class="ok-project-dot" style={{ background: "currentColor" }} />
            {ctx.t("board.all")}
            <span class="ok-project-count">{enabled().length}</span>
          </button>
          <For each={rail()}>
            {(project) => (
              <button
                class={"ok-projectchip" + (sameDirectory(project.directory, scope()) ? " active" : "")}
                onClick={() => select(project.directory)}
                title={project.directory}
              >
                <span class="ok-project-dot" style={{ background: `hsl(${hue(project.name)} 70% 55%)` }} />
                {project.name}
                <Show when={project.needsReview > 0}>
                  <span class="ok-project-count warn">{project.needsReview}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>

      <div class="ok-toolbar">
        <input
          class="ok-input ok-search"
          placeholder={ctx.t("board.search")}
          value={query()}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <div class="ok-filter">
          <button class={"ok-filter-chip" + (filter() === "all" ? " active" : "")} onClick={() => setFilter("all")}>
            {ctx.t("board.filter.all")}
          </button>
          <button class={"ok-filter-chip" + (filter() === "needs" ? " active" : "")} onClick={() => setFilter("needs")}>
            {ctx.t("board.filter.needs")} <Show when={counts().needs_review > 0}>{counts().needs_review}</Show>
          </button>
          <button
            class={"ok-filter-chip" + (filter() === "running" ? " active" : "")}
            onClick={() => setFilter("running")}
          >
            {ctx.t("board.filter.running")} <Show when={counts().in_progress > 0}>{counts().in_progress}</Show>
          </button>
        </div>
        <div class="ok-stats">
          <span><b>{scoped().length}</b> {ctx.t("board.tasks")}</span>
          <span><b>{counts().ready}</b> {ctx.t("status.ready").toLowerCase()}</span>
          <span><b>{counts().done}</b> {ctx.t("status.done").toLowerCase()}</span>
        </div>
      </div>

      <Show when={error()}>
        <div class="ok-error">{ctx.t("board.error")} {error()}</div>
      </Show>

      <Show when={!loading() && all() && enabled().length === 0}>
        <div class="ok-empty">
          <div class="ok-empty-title">{ctx.t("board.all")}</div>
          <div class="ok-muted">Enable a project to give it a shared board, or add a folder that is not in OpenCode yet.</div>
          <div class="ok-row">
            <button class="ok-button primary" onClick={() => void addProject()}>+ {ctx.t("board.addProject")}</button>
            <For each={projects().filter((project) => !project.exists).slice(0, 4)}>
              {(project) => (
                <button class="ok-button" onClick={() => void enable(project.directory)}>
                  {ctx.t("board.enableShort")} {project.name}
                </button>
              )}
            </For>
          </div>
        </div>
      </Show>

      <Show when={!loading() && scope() && board() && !board()!.exists}>
        <div class="ok-empty">
          <div class="ok-empty-title">{projectName(scope())}</div>
          <div class="ok-muted">{ctx.t("board.notEnabled")}</div>
          <button class="ok-button primary" onClick={() => void enable(scope())}>
            {ctx.t("board.enable")}
          </button>
        </div>
      </Show>

      <Show when={!loading() && (all() ? enabled().length > 0 : !!board()?.exists)}>
        <div class="ok-columns">
          <For each={COLUMNS}>
            {(column) => (
              <section
                class={"ok-column" + (column.status === "needs_review" ? " review" : "")}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => drop(event, column.status)}
              >
                <div class="ok-column-head">
                  <span class={"ok-column-dot " + column.status} />
                  <span>{ctx.t(column.labelKey)}</span>
                  <span class="ok-count">{visible(column.status).length}</span>
                </div>
                <For each={visible(column.status)}>
                  {(item) => (
                    <article
                      class={
                        "ok-card" +
                        (item.task.status === "needs_review" ? " review" : "") +
                        (item.task.status === "in_progress" ? " running" : "") +
                        (item.task.status === "done" ? " done" : "")
                      }
                      draggable={item.task.status !== "in_progress"}
                      onDragStart={(event) => {
                        event.dataTransfer?.setData("application/x-openkaban", dragData(item))
                        event.dataTransfer?.setData("text/plain", dragData(item))
                      }}
                      onClick={() => openTask(item)}
                    >
                      <div class="ok-card-top">
                        <span class="ok-id">{item.task.id}</span>
                        <span class={priorityClass(item.task.priority)} title={priorityLabel(item.task.priority)}>
                          P{item.task.priority}
                        </span>
                        <Show when={all()}>
                          <span class="ok-project-tag" title={item.directory}>
                            <span
                              class="ok-project-dot"
                              style={{ background: `hsl(${hue(item.project)} 70% 55%)` }}
                            />
                            {item.project}
                          </span>
                        </Show>
                        <Show when={item.task.status === "in_progress"}>
                          <span class="ok-spinner" title={ctx.t("status.in_progress")} />
                        </Show>
                      </div>
                      <div class="ok-card-title">{item.task.title}</div>
                      <Show when={item.task.status === "needs_review" && item.task.review}>
                        <div class="ok-question">
                          {item.task.review?.kind === "signoff" ? ctx.t("task.review.signoff") : item.task.review?.question}
                        </div>
                      </Show>
                      <Show when={item.task.status === "done" && item.task.result}>
                        <div class="ok-result">{item.task.result?.slice(0, 140)}</div>
                      </Show>
                      <div class="ok-meta">
                        <Show when={item.task.labels.length > 0}>
                          <For each={item.task.labels.slice(0, 3)}>
                            {(label) => <span class="ok-chip">{label}</span>}
                          </For>
                        </Show>
                        <Show when={item.task.attachments.length > 0}>
                          <span class="ok-chip">📎 {item.task.attachments.length}</span>
                        </Show>
                        <Show when={item.task.depends_on.length > 0}>
                          <span class="ok-chip">↳ {item.task.depends_on.length}</span>
                        </Show>
                        <Show when={item.task.assignee}>
                          <span class="ok-muted">{item.task.assignee}</span>
                        </Show>
                      </div>
                      <Show when={item.task.status === "ready"}>
                        <button
                          class="ok-card-action"
                          title={ctx.t("task.start")}
                          onClick={(event) => {
                            event.stopPropagation()
                            void start(item)
                          }}
                        >
                          ▶
                        </button>
                      </Show>
                    </article>
                  )}
                </For>
                <Show when={visible(column.status).length === 0}>
                  <div class="ok-column-empty">{ctx.t("board.noTasks")}</div>
                </Show>
              </section>
            )}
          </For>
        </div>
      </Show>

      <Show when={loading() && scoped().length === 0}>
        <div class="ok-center">
          <ctx.ui.Loader size="normal" />
        </div>
      </Show>
    </div>
  )
}

function CreateTask(props: {
  ctx: Ctx
  projects: ProjectView[]
  defaultDirectory: string
  initialTitle: string
  onClose: () => void
  onCreated: () => void
}) {
  const ctx = props.ctx
  const api = boardClient(ctx)
  const [directory, setDirectory] = createSignal(props.defaultDirectory)
  const [title, setTitle] = createSignal(props.initialTitle)
  const [body, setBody] = createSignal("")
  const [priority, setPriority] = createSignal(2)
  const [kind, setKind] = createSignal<"task" | "goal">("task")
  const [risk, setRisk] = createSignal<"normal" | "high">("normal")
  const [assignee, setAssignee] = createSignal("")
  const [labels, setLabels] = createSignal("")
  const [touches, setTouches] = createSignal("")
  const [depends, setDepends] = createSignal("")
  const [files, setFiles] = createSignal<string[]>([])
  const [busy, setBusy] = createSignal(false)

  const projectOptions = () => {
    const list = [...props.projects]
    if (directory() && !list.some((project) => project.directory === directory())) {
      list.unshift({ directory: directory(), name: dirName(directory()), exists: true, paused: false, counts: {} as never, needsReview: 0 })
    }
    return list
  }

  const addFiles = async () => {
    if (!ctx.desktop) {
      ctx.toast.show({ variant: "default", title: ctx.t("create.files.unsupported") })
      return
    }
    try {
      const picked = await ctx.desktop.pick({ multiple: true, title: ctx.t("create.files.pick") })
      setFiles([...new Set([...files(), ...picked])])
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  const dropped = (event: DragEvent) => {
    event.preventDefault()
    const paths = [...(event.dataTransfer?.files ?? [])]
      .map((file) => (file as File & { path?: string }).path)
      .filter((value): value is string => !!value)
    if (!paths.length) {
      ctx.toast.show({ variant: "default", title: ctx.t("create.files.unsupported") })
      return
    }
    setFiles([...new Set([...files(), ...paths])])
  }

  const submit = async () => {
    const value = title().trim()
    if (!value || busy()) return
    const dir = directory()
    if (!dir) return
    setBusy(true)
    try {
      const project = props.projects.find((item) => item.directory === dir)
      if (project && !project.exists) await api.enable({ directory: dir })
      const result = await api.create(
        compact({
          directory: dir,
          title: value,
          body: body().trim() || undefined,
          priority: priority() as 0 | 1 | 2 | 3,
          kind: kind(),
          risk: risk(),
          assignee: assignee().trim() || undefined,
          labels: splitList(labels()),
          touches: splitList(touches()),
          depends_on: splitList(depends()).map((id) => id.toUpperCase()),
          attachments: files().map((path) => ({ path })),
        }),
      )
      ctx.stores.customProjects.update((draft) => {
        if (!draft.directories.includes(dir)) draft.directories.push(dir)
      })
      ctx.toast.show({
        variant: "success",
        title: ctx.t("create.added"),
        description: result.id + " · " + dirName(dir),
      })
      props.onCreated()
      props.onClose()
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <ctx.ui.Dialog
      title={ctx.t("create.title")}
      description={ctx.t("create.description")}
      size="x-large"
      footer={
        <>
          <ctx.ui.Button variant="neutral" onClick={props.onClose}>
            {ctx.t("create.cancel")}
          </ctx.ui.Button>
          <ctx.ui.Button variant="contrast" onClick={() => void submit()} disabled={busy() || !title().trim()}>
            {ctx.t("create.submit")}
          </ctx.ui.Button>
        </>
      }
    >
      <div class="ok-create">
        <div class="ok-field">
          <label class="ok-label">{ctx.t("create.titleField")}</label>
          <input
            class="ok-input"
            autofocus
            placeholder={ctx.t("create.titlePlaceholder")}
            value={title()}
            onInput={(event) => setTitle(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) void submit()
            }}
          />
        </div>

        <div class="ok-grid-2">
          <div class="ok-field">
            <label class="ok-label">{ctx.t("create.project")}</label>
            <select class="ok-select" value={directory()} onChange={(event) => setDirectory(event.currentTarget.value)}>
              <For each={projectOptions()}>
                {(project) => (
                  <option value={project.directory}>
                    {project.name}
                    {project.exists ? "" : " (" + ctx.t("board.projectMissing") + ")"}
                  </option>
                )}
              </For>
            </select>
          </div>
          <div class="ok-field">
            <label class="ok-label">{ctx.t("create.priority")}</label>
            <select class="ok-select" value={String(priority())} onChange={(event) => setPriority(Number(event.currentTarget.value))}>
              <option value="0">P0 · {priorityLabel(0)}</option>
              <option value="1">P1 · {priorityLabel(1)}</option>
              <option value="2">P2 · {priorityLabel(2)}</option>
              <option value="3">P3 · {priorityLabel(3)}</option>
            </select>
          </div>
        </div>

        <div class="ok-field">
          <label class="ok-label">{ctx.t("create.bodyField")}</label>
          <textarea
            class="ok-input ok-textarea"
            rows={7}
            placeholder={ctx.t("create.bodyPlaceholder")}
            value={body()}
            onInput={(event) => setBody(event.currentTarget.value)}
          />
        </div>

        <details class="ok-advanced">
          <summary>{ctx.t("create.advanced")}</summary>
          <div class="ok-grid-2">
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.kind")}</label>
              <select class="ok-select" value={kind()} onChange={(event) => setKind(event.currentTarget.value as "task" | "goal")}>
                <option value="task">{ctx.t("create.kind.task")}</option>
                <option value="goal">{ctx.t("create.kind.goal")}</option>
              </select>
            </div>
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.risk")}</label>
              <select class="ok-select" value={risk()} onChange={(event) => setRisk(event.currentTarget.value as "normal" | "high")}>
                <option value="normal">{ctx.t("create.risk.normal")}</option>
                <option value="high">{ctx.t("create.risk.high")}</option>
              </select>
            </div>
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.assignee")} <span class="ok-optional">{ctx.t("create.optional")}</span></label>
              <input
                class="ok-input"
                placeholder={ctx.t("create.assigneePlaceholder")}
                value={assignee()}
                onInput={(event) => setAssignee(event.currentTarget.value)}
              />
            </div>
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.labels")} <span class="ok-optional">{ctx.t("create.optional")}</span></label>
              <input
                class="ok-input"
                placeholder={ctx.t("create.labels.placeholder")}
                value={labels()}
                onInput={(event) => setLabels(event.currentTarget.value)}
              />
            </div>
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.touches")} <span class="ok-optional">{ctx.t("create.optional")}</span></label>
              <input
                class="ok-input"
                placeholder={ctx.t("create.touches.placeholder")}
                value={touches()}
                onInput={(event) => setTouches(event.currentTarget.value)}
              />
            </div>
            <div class="ok-field">
              <label class="ok-label">{ctx.t("create.depends")} <span class="ok-optional">{ctx.t("create.optional")}</span></label>
              <input
                class="ok-input"
                placeholder={ctx.t("create.depends.placeholder")}
                value={depends()}
                onInput={(event) => setDepends(event.currentTarget.value)}
              />
            </div>
          </div>
        </details>

        <div class="ok-field">
          <label class="ok-label">{ctx.t("create.files")}</label>
          <div class="ok-dropzone" onDragOver={(event) => event.preventDefault()} onDrop={dropped}>
            <div class="ok-muted">{ctx.t("create.files.drop")}</div>
            <button class="ok-button" onClick={() => void addFiles()}>+ {ctx.t("create.files.add")}</button>
          </div>
          <Show when={files().length > 0}>
            <div class="ok-files">
              <For each={files()}>
                {(file) => (
                  <span class="ok-filechip" title={file}>
                    {dirName(file)}
                    <button
                      class="ok-file-remove"
                      title={ctx.t("task.files.remove")}
                      onClick={() => setFiles(files().filter((value) => value !== file))}
                    >
                      ×
                    </button>
                  </span>
                )}
              </For>
            </div>
          </Show>
          <div class="ok-hint">{ctx.t("create.files.hint")}</div>
        </div>
      </div>
    </ctx.ui.Dialog>
  )
}

function TaskDetail(props: {
  ctx: Ctx
  directory: string
  project: string
  id: string
  onClose: () => void
  onChange: () => void
}) {
  const ctx = props.ctx
  const api = boardClient(ctx)
  const [task, setTask] = createSignal<TaskView>()
  const [answer, setAnswer] = createSignal("")
  const [note, setNote] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [title, setTitle] = createSignal("")
  const [body, setBody] = createSignal("")
  const [priority, setPriority] = createSignal(2)
  const [kind, setKind] = createSignal<"task" | "goal">("task")
  const [risk, setRisk] = createSignal<"normal" | "high">("normal")
  const [assignee, setAssignee] = createSignal("")
  const [labels, setLabels] = createSignal("")
  const [touches, setTouches] = createSignal("")
  const [depends, setDepends] = createSignal("")

  const hydrate = (value: TaskView) => {
    setTask(value)
    setTitle(value.title)
    setBody(value.body)
    setPriority(value.priority)
    setKind(value.kind)
    setRisk(value.risk)
    setAssignee(value.assignee ?? "")
    setLabels(value.labels.join(", "))
    setTouches(value.touches.join(", "))
    setDepends(value.depends_on.join(", "))
  }

  const refresh = async () => {
    try {
      const result = await api.task({ directory: props.directory, id: props.id })
      hydrate(result.task)
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    }
  }

  onMount(() => void refresh())

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true)
    try {
      await work()
      await refresh()
      props.onChange()
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    const current = task()
    if (!current) return
    const patch: Record<string, unknown> = {}
    if (title().trim() && title().trim() !== current.title) patch.title = title().trim()
    if (body() !== current.body) patch.body = body()
    if (priority() !== current.priority) patch.priority = priority()
    if (kind() !== current.kind) patch.kind = kind()
    if (risk() !== current.risk) patch.risk = risk()
    if (assignee().trim() !== (current.assignee ?? "")) patch.assignee = assignee().trim()
    if (splitList(labels()).join(",") !== current.labels.join(",")) patch.labels = splitList(labels())
    if (splitList(touches()).join(",") !== current.touches.join(",")) patch.touches = splitList(touches())
    if (splitList(depends()).join(",") !== current.depends_on.join(",")) {
      patch.depends_on = splitList(depends()).map((id) => id.toUpperCase())
    }
    if (Object.keys(patch).length === 0) return
    setBusy(true)
    try {
      await api.update({ directory: props.directory, id: props.id, revision: current.revision, patch })
      ctx.toast.show({ variant: "success", title: ctx.t("task.saved") })
      await refresh()
      props.onChange()
    } catch (cause) {
      const message = errorText(cause)
      ctx.toast.show({
        variant: "error",
        title: ctx.t("toast.error"),
        description: /changed|revision/i.test(message) ? ctx.t("task.revisionConflict") : message,
      })
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const sendAnswer = (value: string) => {
    const text = value.trim()
    if (!text) return
    const current = task()
    setAnswer("")
    void act(async () => {
      await api.answer({
        directory: props.directory,
        id: props.id,
        answer: text,
        revision: current?.revision,
      })
      ctx.toast.show({ variant: "success", title: ctx.t("task.applied") })
    })
  }

  const canMove = (status: TaskView["status"]) => {
    const current = task()
    return !!current && canMoveTo(current.status, status)
  }

  const move = (status: TaskView["status"]) => {
    const current = task()
    if (!current || !canMoveTo(current.status, status)) return
    void act(async () => {
      await api.move({
        directory: props.directory,
        id: props.id,
        status,
        revision: current.revision,
      })
      ctx.toast.show({ variant: "success", title: ctx.t("task.moved") })
    })
  }

  const requestChanges = async () => {
    const text = await ctx.dialogs.prompt({
      title: ctx.t("task.requestChanges"),
      description: ctx.t("task.answer.placeholder"),
    })
    if (text) sendAnswer(text)
  }

  const attachFiles = async (paths: readonly string[]) => {
    // Attach returns the new revision, so multi-file drops do not race their own writes.
    let revision = task()?.revision
    for (const path of paths) {
      const result = await api.attach({ directory: props.directory, id: props.id, path, revision })
      revision = result.revision
    }
    await refresh()
    props.onChange()
  }

  const addFiles = async () => {
    if (!ctx.desktop) {
      ctx.toast.show({ variant: "default", title: ctx.t("create.files.unsupported") })
      return
    }
    try {
      const picked = await ctx.desktop.pick({ multiple: true, title: ctx.t("create.files.pick") })
      if (!picked.length) return
      setBusy(true)
      await attachFiles(picked)
      ctx.toast.show({ variant: "success", title: ctx.t("task.saved") })
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const dropped = async (event: DragEvent) => {
    event.preventDefault()
    const paths = [...(event.dataTransfer?.files ?? [])]
      .map((file) => (file as File & { path?: string }).path)
      .filter((value): value is string => !!value)
    if (!paths.length) {
      ctx.toast.show({ variant: "default", title: ctx.t("create.files.unsupported") })
      return
    }
    setBusy(true)
    try {
      await attachFiles(paths)
    } catch (cause) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const removeFile = (path: string) => {
    const current = task()
    if (!current) return
    void act(async () => {
      await api.detach({ directory: props.directory, id: props.id, path, revision: current.revision })
    })
  }

  const reveal = (path: string) => {
    void ctx.desktop?.reveal(path)
  }

  return (
    <ctx.ui.Dialog
      title={props.id}
      description={task()?.title}
      size="x-large"
      footer={
        <>
          <ctx.ui.Button variant="neutral" onClick={props.onClose}>
            {ctx.t("task.close")}
          </ctx.ui.Button>
          <ctx.ui.Button variant="contrast" onClick={() => void save()} disabled={busy()}>
            {ctx.t("task.save")}
          </ctx.ui.Button>
        </>
      }
    >
      <Show when={task()} fallback={<ctx.ui.Loader size="normal" />}>
        {(value) => (
          <div class="ok-detail">
            <div class="ok-detail-head">
              <span class={"ok-chip status-" + value().status}>{ctx.t("status." + value().status)}</span>
              <span class={priorityClass(value().priority)}>P{value().priority}</span>
              <span class="ok-chip">{props.project}</span>
              <Show when={value().assignee}>
                <span class="ok-chip">{value().assignee}</span>
              </Show>
              <Show when={value().risk === "high"}>
                <span class="ok-chip danger">high risk</span>
              </Show>
              <For each={value().labels}>{(label) => <span class="ok-chip">{label}</span>}</For>
              <span class="ok-muted">rev {value().revision}</span>
            </div>

            <Show when={value().result && (value().status === "done" || value().review?.kind === "signoff")}>
              <div class="ok-detail-section">
                <div class="ok-detail-label">{ctx.t("task.result")}</div>
                <ctx.ui.Markdown text={value().result ?? ""} />
              </div>
            </Show>

            <Show when={value().status === "needs_review" && value().review}>
              <div class="ok-review">
                <div class="ok-detail-label">
                  {value().review?.kind === "signoff"
                    ? ctx.t("task.review.signoff")
                    : value().review?.kind === "failure"
                      ? ctx.t("task.review.failure")
                      : value().review?.kind === "approval"
                        ? ctx.t("task.review.approval")
                        : ctx.t("task.needsReview")}
                </div>
                <div>{value().review?.question}</div>
                <Show when={value().review?.kind === "signoff"}>
                  <div class="ok-review-options">
                    <button class="ok-button primary" disabled={busy()} onClick={() => sendAnswer("Approve")}>
                      {ctx.t("task.approve")}
                    </button>
                    <button class="ok-button" disabled={busy()} onClick={() => void requestChanges()}>
                      {ctx.t("task.requestChanges")}
                    </button>
                  </div>
                </Show>
                <Show when={value().review && value().review?.kind !== "signoff"}>
                  <div class="ok-review-options">
                    <For each={value().review?.options ?? []}>
                      {(option) => (
                        <button class="ok-button" disabled={busy()} onClick={() => sendAnswer(option)}>
                          {option}
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
                <div class="ok-row">
                  <input
                    class="ok-input"
                    placeholder={ctx.t("task.answer.placeholder")}
                    value={answer()}
                    onInput={(event) => setAnswer(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") sendAnswer(answer())
                    }}
                  />
                  <button class="ok-button primary" disabled={busy()} onClick={() => sendAnswer(answer())}>
                    {ctx.t("task.answer")}
                  </button>
                </div>
                <Show when={value().review?.default}>
                  <button class="ok-button" disabled={busy()} onClick={() => sendAnswer(value().review?.default ?? "")}>
                    {ctx.t("task.useDefault")}: {value().review?.default}
                  </button>
                </Show>
              </div>
            </Show>

            <div class="ok-detail-grid">
              <div class="ok-field">
                <label class="ok-label">{ctx.t("create.titleField")}</label>
                <input class="ok-input" value={title()} onInput={(event) => setTitle(event.currentTarget.value)} />
              </div>
              <div class="ok-field">
                <label class="ok-label">{ctx.t("task.status")}</label>
                <span class={"ok-chip status-" + value().status}>{ctx.t("status." + value().status)}</span>
              </div>
            </div>

            <div class="ok-field">
              <label class="ok-label">{ctx.t("task.description")}</label>
              <textarea
                class="ok-input ok-textarea"
                rows={10}
                value={body()}
                onInput={(event) => setBody(event.currentTarget.value)}
              />
            </div>

            <details class="ok-advanced" open>
              <summary>{ctx.t("task.details")}</summary>
              <div class="ok-grid-2">
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.priority")}</label>
                  <select class="ok-select" value={String(priority())} onChange={(event) => setPriority(Number(event.currentTarget.value))}>
                    <option value="0">P0 · {priorityLabel(0)}</option>
                    <option value="1">P1 · {priorityLabel(1)}</option>
                    <option value="2">P2 · {priorityLabel(2)}</option>
                    <option value="3">P3 · {priorityLabel(3)}</option>
                  </select>
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.kind")}</label>
                  <select class="ok-select" value={kind()} onChange={(event) => setKind(event.currentTarget.value as "task" | "goal")}>
                    <option value="task">{ctx.t("create.kind.task")}</option>
                    <option value="goal">{ctx.t("create.kind.goal")}</option>
                  </select>
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.risk")}</label>
                  <select class="ok-select" value={risk()} onChange={(event) => setRisk(event.currentTarget.value as "normal" | "high")}>
                    <option value="normal">{ctx.t("create.risk.normal")}</option>
                    <option value="high">{ctx.t("create.risk.high")}</option>
                  </select>
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.assignee")}</label>
                  <input class="ok-input" value={assignee()} onInput={(event) => setAssignee(event.currentTarget.value)} />
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.labels")}</label>
                  <input class="ok-input" value={labels()} onInput={(event) => setLabels(event.currentTarget.value)} />
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.touches")}</label>
                  <input class="ok-input" value={touches()} onInput={(event) => setTouches(event.currentTarget.value)} />
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.depends")}</label>
                  <input class="ok-input" value={depends()} onInput={(event) => setDepends(event.currentTarget.value)} />
                </div>
                <div class="ok-field">
                  <label class="ok-label">{ctx.t("task.path")}</label>
                  <button class="ok-path" title={value().file} onClick={() => reveal(value().file)}>
                    {value().file.replace(/^.*[\\/]/, "")}
                  </button>
                </div>
              </div>
            </details>

            <div class="ok-detail-section">
              <div class="ok-detail-label">{ctx.t("task.attachments")}</div>
              <div class="ok-dropzone compact" onDragOver={(event) => event.preventDefault()} onDrop={(event) => void dropped(event)}>
                <Show when={value().attachments.length > 0} fallback={<div class="ok-muted">{ctx.t("task.files.empty")}</div>}>
                  <div class="ok-files">
                    <For each={value().attachments}>
                      {(file) => (
                        <span class="ok-filechip" title={file.path}>
                          {file.mime?.startsWith("image/") ? "🖼" : "📄"} {file.name}
                          <button class="ok-file-remove" title={ctx.t("task.files.open")} onClick={() => reveal(projectPath(props.directory, file.path))}>
                            ↗
                          </button>
                          <button class="ok-file-remove" title={ctx.t("task.files.remove")} disabled={busy()} onClick={() => removeFile(file.path)}>
                            ×
                          </button>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
              <div class="ok-row">
                <button class="ok-button" onClick={() => void addFiles()} disabled={busy()}>+ {ctx.t("task.files.add")}</button>
                <span class="ok-hint">{ctx.t("create.files.hint")}</span>
              </div>
            </div>

            <Show when={value().status === "blocked" && value().blocked_reason}>
              <div class="ok-error">{value().blocked_reason}</div>
            </Show>

            <div class="ok-row wrap">
              <Show when={value().status === "inbox" && canMove("ready")}>
                <button class="ok-button primary" disabled={busy()} onClick={() => move("ready")}>{ctx.t("status.ready")}</button>
              </Show>
              <Show when={value().status === "ready"}>
                <button
                  class="ok-button primary"
                  disabled={busy()}
                  onClick={() =>
                    void act(async () => {
                      await api.run({ directory: props.directory, id: props.id })
                      ctx.toast.show({ variant: "success", title: ctx.t("status.in_progress") })
                    })
                  }
                >
                  {ctx.t("task.start")}
                </button>
              </Show>
              <Show when={(value().status === "blocked" || value().status === "cancelled") && canMove("ready")}>
                <button class="ok-button" disabled={busy()} onClick={() => move("ready")}>{ctx.t("status.ready")}</button>
              </Show>
              <Show when={value().status === "done" && canMove("ready")}>
                <button class="ok-button" disabled={busy()} onClick={() => move("ready")}>{ctx.t("task.reopen")}</button>
              </Show>
              <Show when={canMove("done")}>
                <button class="ok-button" disabled={busy()} onClick={() => move("done")}>{ctx.t("status.done")}</button>
              </Show>
              <Show when={canMove("cancelled")}>
                <button class="ok-button" disabled={busy()} onClick={() => move("cancelled")}>{ctx.t("task.cancel")}</button>
              </Show>
            </div>

            <div class="ok-detail-section">
              <div class="ok-detail-label">{ctx.t("task.activity")}</div>
              <div class="ok-row">
                <input
                  class="ok-input"
                  placeholder={ctx.t("task.note")}
                  value={note()}
                  onInput={(event) => setNote(event.currentTarget.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && note().trim()) {
                      const text = note().trim()
                      setNote("")
                      void act(async () => {
                        await api.comment({ directory: props.directory, id: props.id, text })
                      })
                    }
                  }}
                />
                <button
                  class="ok-button"
                  disabled={busy()}
                  onClick={() => {
                    const text = note().trim()
                    if (!text) return
                    setNote("")
                    void act(async () => {
                      await api.comment({ directory: props.directory, id: props.id, text })
                    })
                  }}
                >
                  {ctx.t("task.note.add")}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </ctx.ui.Dialog>
  )
}
