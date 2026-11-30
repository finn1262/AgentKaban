import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js"
import { usePlugin, type MountedSession, type SetupContext } from "@opencode/plugin/gui"
import type { definition } from "./definition"
import type { BoardView, ProjectView, TaskView } from "../rpc"
import { boardClient, dirName, errorText } from "./client"

type Ctx = SetupContext<typeof definition>

const COLUMNS = [
  { status: "needs_review", labelKey: "status.needs_review" },
  { status: "inbox", labelKey: "status.inbox" },
  { status: "ready", labelKey: "status.ready" },
  { status: "in_progress", labelKey: "status.in_progress" },
  { status: "blocked", labelKey: "status.blocked" },
  { status: "done", labelKey: "status.done" },
] as const

const priorityClass = (priority: number) => "ok-priority p" + priority

export function Board(props: { session: MountedSession }) {
  const ctx = usePlugin<typeof definition>()
  const api = boardClient(ctx)
  const [board, setBoard] = createSignal<BoardView>()
  const [projects, setProjects] = createSignal<ProjectView[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal("")
  const [title, setTitle] = createSignal("")
  let sequence = 0

  const directory = () => ctx.stores.selected.value.directory || props.session.directory

  const loadProjects = async () => {
    const directories = new Set<string>()
    const server = ctx.servers.get("sidecar")
    try {
      await server?.data.project.sync()
    } catch {
      /* project sync is best effort */
    }
    for (const project of server?.data.project.list() ?? []) directories.add(project.canonical)
    directories.add(props.session.directory)
    directories.add(directory())
    try {
      const result = await api.projects({ directories: [...directories] })
      setProjects(result.projects.sort((a, b) => a.name.localeCompare(b.name)))
    } catch {
      /* keep the selector usable with the current project */
    }
  }

  const load = async () => {
    const dir = directory()
    if (!dir) return
    const current = ++sequence
    try {
      const value = await api.board({ directory: dir })
      if (current !== sequence) return
      setBoard(value)
      setError("")
    } catch (cause) {
      if (current !== sequence) return
      setError(errorText(cause))
    } finally {
      if (current === sequence) setLoading(false)
    }
  }

  onMount(() => {
    void loadProjects()
    const timer = setInterval(() => void load(), 8_000)
    onCleanup(() => clearInterval(timer))
  })

  createEffect(() => {
    const dir = directory()
    setLoading(true)
    void load()
    let off: () => void = () => {}
    try {
      off = api.events.on("changed", (event) => {
        if (event.data.directory.toLowerCase() === dir.toLowerCase()) void load()
      })
    } catch {
      /* polling covers an older host without RPC events */
    }
    onCleanup(off)
  })

  const fail = (cause: unknown) => {
    ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(cause) })
    void load()
  }

  const addTask = async () => {
    const value = title().trim()
    if (!value) return
    setTitle("")
    try {
      await api.create({ directory: directory(), title: value })
      ctx.toast.show({ variant: "success", title: ctx.t("toast.added") })
      await load()
    } catch (cause) {
      fail(cause)
    }
  }

  const move = async (task: TaskView, status: string) => {
    try {
      await api.move({ directory: directory(), id: task.id, status: status as TaskView["status"] })
      ctx.toast.show({ variant: "success", title: ctx.t("task.moved") })
      await load()
    } catch (cause) {
      fail(cause)
    }
  }

  const togglePause = async () => {
    const value = board()
    if (!value) return
    try {
      await api.pause({ directory: value.directory, paused: !value.paused })
      await load()
    } catch (cause) {
      fail(cause)
    }
  }

  const triage = async () => {
    try {
      const result = await api.triage({ directory: directory() })
      ctx.toast.show({
        variant: result.started ? "success" : "default",
        title: result.started ? ctx.t("toast.triage") : ctx.t("toast.triageBusy"),
      })
      await load()
    } catch (cause) {
      fail(cause)
    }
  }

  const enable = async () => {
    try {
      await api.enable({ directory: directory() })
      ctx.toast.show({ variant: "success", title: ctx.t("toast.enabled") })
      await Promise.all([loadProjects(), load()])
    } catch (cause) {
      fail(cause)
    }
  }

  const openTask = (task: TaskView) => {
    ctx.dialogs.open((dialog) => (
      <TaskDetail
        ctx={ctx}
        directory={directory()}
        id={task.id}
        onClose={dialog.close}
        onChange={() => void load()}
      />
    ))
  }

  const tasks = (status: string) => {
    const value = board()
    if (!value) return []
    return value.tasks
      .filter((task) => task.status === status)
      .sort((a, b) => a.priority - b.priority || a.created.localeCompare(b.created))
  }

  const drop = (event: DragEvent, status: string) => {
    event.preventDefault()
    const id = event.dataTransfer?.getData("text/plain")
    if (!id) return
    const task = board()?.tasks.find((value) => value.id === id)
    if (!task || task.status === status) return
    void move(task, status)
  }

  return (
    <div class="ok-shell">
      <div class="ok-header">
        <div class="ok-title">
          {ctx.t("title")}
          <Show when={(board()?.counts.needs_review ?? 0) > 0}>
            <span class="ok-badge">{board()?.counts.needs_review} {ctx.t("board.needs")}</span>
          </Show>
          <Show when={board()?.paused}>
            <span class="ok-badge muted">{ctx.t("board.paused")}</span>
          </Show>
        </div>
        <select
          class="ok-select"
          value={directory()}
          onChange={(event) => {
            const value = event.currentTarget.value
            ctx.stores.selected.update((draft) => {
              draft.directory = value
            })
          }}
        >
          <For each={projects()}>
            {(project) => (
              <option value={project.directory}>
                {project.name}{project.exists ? "" : " (not enabled)"}
              </option>
            )}
          </For>
        </select>
        <button class="ok-button" onClick={() => void load()} title={ctx.t("board.refresh")}>↻</button>
      </div>

      <Show when={board()}>
        {(value) => (
          <Show
            when={value().exists}
            fallback={
              <div class="ok-enable">
                <div>{ctx.t("board.notEnabled")}</div>
                <button class="ok-button primary" onClick={() => void enable()}>
                  {ctx.t("board.enable")}
                </button>
              </div>
            }
          >
            <div class="ok-stats">
              <span>{value().counts.ready} {ctx.t("status.ready").toLowerCase()}</span>
              <span>{value().counts.in_progress} {ctx.t("board.workers")}</span>
              <span>{value().counts.done} {ctx.t("status.done").toLowerCase()}</span>
              <Show when={(value().errors?.length ?? 0) > 0}>
                <span class="ok-error">{value().errors.length} invalid file(s)</span>
              </Show>
            </div>

            <div class="ok-header">
              <button class="ok-button" onClick={() => void triage()}>{ctx.t("board.plan")}</button>
              <button class="ok-button" onClick={() => void togglePause()}>
                {value().paused ? ctx.t("board.resume") : ctx.t("board.pause")}
              </button>
              <Show when={value().config.autonomy === "strict"}>
                <span class="ok-muted">Strict: approve each task in Inbox by dragging it to Ready.</span>
              </Show>
            </div>

            <div class="ok-quickadd">
              <input
                class="ok-input"
                placeholder={ctx.t("board.quickadd")}
                value={title()}
                onInput={(event) => setTitle(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void addTask()
                }}
              />
              <button class="ok-button primary" onClick={() => void addTask()}>{ctx.t("board.add")}</button>
            </div>

            <Show when={error()}>
              <div class="ok-error">{ctx.t("board.error")} {error()}</div>
            </Show>

            <div class="ok-columns">
              <For each={COLUMNS}>
                {(column) => (
                  <section
                    class={"ok-column" + (column.status === "needs_review" ? " review" : "")}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => drop(event, column.status)}
                  >
                    <div class="ok-column-head">
                      <span>{ctx.t(column.labelKey)}</span>
                      <span class="ok-count">{tasks(column.status).length}</span>
                    </div>
                    <For each={tasks(column.status)}>
                      {(task) => (
                        <article
                          class={
                            "ok-card" +
                            (task.status === "needs_review" ? " review" : "") +
                            (task.status === "in_progress" ? " running" : "")
                          }
                          draggable={task.status !== "in_progress"}
                          onDragStart={(event) => event.dataTransfer?.setData("text/plain", task.id)}
                          onClick={() => openTask(task)}
                        >
                          <div class="ok-card-top">
                            <span class="ok-id">{task.id}</span>
                            <span class={priorityClass(task.priority)}>P{task.priority}</span>
                            <Show when={task.status === "in_progress"}>
                              <span class="ok-spinner" title={ctx.t("status.in_progress")} />
                            </Show>
                            <Show when={task.assignee}>
                              <span class="ok-muted">{task.assignee}</span>
                            </Show>
                          </div>
                          <div class="ok-card-title">{task.title}</div>
                          <Show when={task.status === "needs_review" && task.review}>
                            <div class="ok-question">
                              {task.review?.kind === "signoff" ? ctx.t("task.review.signoff") : task.review?.question}
                            </div>
                          </Show>
                          <Show when={task.status === "done" && task.result}>
                            <div class="ok-muted">{task.result?.slice(0, 120)}</div>
                          </Show>
                          <div class="ok-meta">
                            <Show when={task.labels.length > 0}>
                              <For each={task.labels.slice(0, 3)}>
                                {(label) => <span class="ok-chip">{label}</span>}
                              </For>
                            </Show>
                            <Show when={task.depends_on.length > 0}>
                              <span class="ok-chip">↳ {task.depends_on.length}</span>
                            </Show>
                            <Show when={task.touches.length > 0}>
                              <span class="ok-chip">{task.touches[0]}</span>
                            </Show>
                          </div>
                        </article>
                      )}
                    </For>
                    <Show when={tasks(column.status).length === 0}>
                      <div class="ok-muted">{ctx.t("board.empty")}</div>
                    </Show>
                  </section>
                )}
              </For>
            </div>
          </Show>
        )}
      </Show>

      <Show when={!board() && loading()}>
        <div style={{ display: "flex", "justify-content": "center", padding: "24px" }}>
          <ctx.ui.Loader size="normal" />
        </div>
      </Show>
      <Show when={!board() && !loading() && error()}>
        <div class="ok-error">{ctx.t("board.error")} {error()}</div>
      </Show>
    </div>
  )
}

function TaskDetail(props: {
  ctx: Ctx
  directory: string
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

  const refresh = async () => {
    try {
      const result = await api.task({ directory: props.directory, id: props.id })
      setTask(result.task)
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

  const sendAnswer = (value: string) => {
    const text = value.trim()
    if (!text) return
    setAnswer("")
    void act(async () => {
      await api.answer({ directory: props.directory, id: props.id, answer: text })
      ctx.toast.show({ variant: "success", title: ctx.t("task.applied") })
    })
  }

  const move = (status: string) => {
    void act(async () => {
      await api.move({ directory: props.directory, id: props.id, status: status as TaskView["status"] })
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

  return (
    <ctx.ui.Dialog
      title={props.id}
      description={task()?.title}
      size="large"
      footer={
        <ctx.ui.Button variant="contrast" onClick={props.onClose}>
          {ctx.t("task.close")}
        </ctx.ui.Button>
      }
    >
      <Show when={task()} fallback={<ctx.ui.Loader size="normal" />}>
        {(value) => (
          <div class="ok-detail">
            <div class="ok-detail-head">
              <span class={priorityClass(value().priority)}>P{value().priority}</span>
              <span class="ok-chip">{ctx.t("status." + value().status)}</span>
              <Show when={value().assignee}>
                <span class="ok-chip">{value().assignee}</span>
              </Show>
              <Show when={value().risk === "high"}>
                <span class="ok-chip">high risk</span>
              </Show>
              <For each={value().labels}>{(label) => <span class="ok-chip">{label}</span>}</For>
            </div>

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

            <div class="ok-detail-section">
              <div class="ok-detail-label">{ctx.t("task.body")}</div>
              <ctx.ui.Markdown text={value().body} />
            </div>

            <Show when={value().status === "blocked" && value().blocked_reason}>
              <div class="ok-error">{value().blocked_reason}</div>
            </Show>

            <div class="ok-row" style={{ "flex-wrap": "wrap" }}>
              <Show when={value().status === "inbox"}>
                <button class="ok-button primary" disabled={busy()} onClick={() => move("ready")}>
                  {ctx.t("status.ready")}
                </button>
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
              <Show when={value().status === "blocked"}>
                <button class="ok-button" disabled={busy()} onClick={() => move("ready")}>
                  {ctx.t("status.ready")}
                </button>
              </Show>
              <Show when={value().status === "done"}>
                <button class="ok-button" disabled={busy()} onClick={() => move("ready")}>
                  {ctx.t("task.reopen")}
                </button>
              </Show>
              <Show when={value().status !== "done" && value().status !== "cancelled"}>
                <button class="ok-button" disabled={busy()} onClick={() => move("cancelled")}>
                  {ctx.t("task.cancel")}
                </button>
              </Show>
            </div>

            <div class="ok-detail-section">
              <div class="ok-detail-label">{ctx.t("task.activity")}</div>
              <div class="ok-row">
                <input
                  class="ok-input"
                  placeholder={ctx.t("task.comment")}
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
                  {ctx.t("board.add")}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>
    </ctx.ui.Dialog>
  )
}
