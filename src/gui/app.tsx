import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount } from "solid-js"
import type { JSX } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { BoardDetailView, BoardSummaryView, EventView } from "../rpc"
import type { Preset } from "../core/types"
import type { definition } from "./definition"
import {
  boardDotStatus,
  boardName,
  budgetPercentage,
  createKabanClient,
  dirName,
  errorText,
  formatCost,
  formatTokens,
  isCorruptBoard,
  mergeBoards,
  mergeDirectories,
  mergeEvents,
  newIdempotencyKey,
  shortID,
  subscribeChanged,
} from "./client"
import { Graph } from "./graph"
import { EventsStream } from "./events"
import { TaskDrawer } from "./task"

export interface AppProps {
  readonly session: {
    readonly id: string
    readonly directory: string
  }
}

const PRESETS: readonly Preset[] = ["strict", "balanced", "autonomous"]

export function App(props: AppProps) {
  const ctx = usePlugin<typeof definition>()
  const api = createKabanClient(ctx)

  const [boards, setBoards] = createSignal<BoardSummaryView[]>([])
  const [boardID, setBoardID] = createSignal("")
  const [detail, setDetail] = createSignal<BoardDetailView>()
  const [events, setEvents] = createSignal<EventView[]>([])
  const [nextCursor, setNextCursor] = createSignal<number>()
  const [selectedTaskID, setSelectedTaskID] = createSignal<string>()
  const [focusTaskID, setFocusTaskID] = createSignal<string>()
  const [loading, setLoading] = createSignal(true)
  const [refreshing, setRefreshing] = createSignal(false)
  const [historyLoading, setHistoryLoading] = createSignal(false)
  const [hostReady, setHostReady] = createSignal(false)
  const [error, setError] = createSignal("")
  const [actionError, setActionError] = createSignal("")
  const [historyError, setHistoryError] = createSignal("")
  const [drawerError, setDrawerError] = createSignal("")
  const [busyAction, setBusyAction] = createSignal("")
  const [presetDraft, setPresetDraft] = createSignal<Preset>()

  const headerBoard = createMemo(() => detail()?.board ?? boards().find((board) => board.id === boardID()))
  const selectedTask = createMemo(() => {
    const id = selectedTaskID()
    return id ? detail()?.tasks.find((task) => task.id === id) : undefined
  })
  const selectedLocks = createMemo(() => {
    const id = selectedTaskID()
    return id ? (detail()?.locks ?? []).filter((lock) => lock.taskID === id) : []
  })
  const taskEvents = createMemo(() => {
    const id = selectedTaskID()
    return id ? events().filter((event) => event.task === id) : []
  })
  const pausedReason = createMemo(() => headerBoard()?.pausedReason ?? "")
  const corrupt = createMemo(() => {
    const board = headerBoard()
    return board ? isCorruptBoard(board) : false
  })
  const readOnlyReason = createMemo(() => {
    const board = headerBoard()
    if (!board) return "No board selected."
    if (board.status === "paused") return corrupt() ? "This board is corrupt and paused." : pausedReason() || "This board is paused."
    if (board.status === "archived") return "This board is archived."
    if (board.readOnly) {
      return board.ownerPid
        ? "This board is open in another AgentKaban window (process " + board.ownerPid + ")."
        : "This board is read-only."
    }
    return ""
  })
  const budgetPercent = createMemo(() => {
    const budget = headerBoard()?.budget
    const config = detail()?.config
    if (!budget || !config) return undefined
    if (config.budget_tokens > 0) return budgetPercentage(budget.tokens, config.budget_tokens)
    if (config.budget_usd > 0) return budgetPercentage(budget.cost_usd, config.budget_usd)
    return undefined
  })
  createEffect(() => {
    const preset = headerBoard()?.preset
    if (preset) setPresetDraft(preset)
  })
  const budgetStyle = (): JSX.CSSProperties => {
    const percent = budgetPercent()
    return percent === undefined ? {} : ({ "--akb-budget": percent + "%" } as JSX.CSSProperties)
  }
  const canRefresh = () => !busyAction() && !refreshing()
  const hasMore = () => nextCursor() !== undefined

  let allToken = 0
  let boardToken = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryAttempt = 0
  let changeTimer: ReturnType<typeof setTimeout> | undefined
  let unsubscribe = () => {}
  const changedBoards = new Set<string>()

  const hostDirectories = (): string[] => {
    const projects: (string | undefined)[] = []
    try {
      for (const project of ctx.servers.get("sidecar")?.data.project.list() ?? []) projects.push(project.canonical)
    } catch {
      /* the sidecar may still be starting */
    }
    const sessions: (string | undefined)[] = []
    for (const session of ctx.sessions.list()) sessions.push(session.location?.directory)
    return mergeDirectories(projects, sessions, [props.session.directory], [detail()?.board.directory])
  }

  const loadBoards = async (): Promise<BoardSummaryView[]> => {
    const directories = hostDirectories()
    if (directories.length === 0) {
      const all = await api.boards({})
      return mergeBoards(all.boards)
    }
    const settled = await Promise.allSettled(directories.map((directory) => api.boards({ directory })))
    const lists: BoardSummaryView[][] = []
    let failure: unknown
    for (const result of settled) {
      if (result.status === "fulfilled") lists.push(result.value.boards)
      else if (failure === undefined) failure = result.reason
    }
    if (lists.length === 0) throw failure instanceof Error ? failure : new Error(errorText(failure ?? "AgentKaban is unavailable"))
    const merged = mergeBoards(...lists)
    const stored = ctx.stores.selected.value.boardID
    if (stored && !merged.some((board) => board.id === stored)) {
      try {
        const value = await api.board({ boardID: stored })
        return mergeBoards([value.board], merged)
      } catch {
        /* a stale selection should not hide the boards that do load */
      }
    }
    return merged
  }

  const chooseBoard = (list: readonly BoardSummaryView[]): string => {
    const stored = ctx.stores.selected.value.boardID
    const candidates = [boardID(), props.session.id, stored, list[0]?.id]
    for (const candidate of candidates) {
      if (candidate && list.some((board) => board.id === candidate)) return candidate
    }
    return ""
  }

  const rememberSelection = (id: string) => {
    if (!id || ctx.stores.selected.value.boardID === id) return
    ctx.stores.selected.update((draft) => {
      draft.boardID = id
    })
  }

  const loadBoard = async (id: string, initial: boolean): Promise<boolean> => {
    const token = ++boardToken
    if (initial) setLoading(true)
    try {
      const cursor = initial ? 1 : (nextCursor() ?? 1)
      const [next, page] = await Promise.all([
        api.board({ boardID: id }),
        api.events({ boardID: id, cursor, limit: 100 }).catch(() => undefined),
      ])
      if (token !== boardToken) return false
      setDetail(next)
      setBoards((previous) => mergeBoards([next.board], previous))
      setHostReady(true)
      setError("")
      retryAttempt = 0
      if (initial) {
        setEvents(mergeEvents(page && page.events.length > 0 ? page.events : next.events))
      } else {
        // Continue from the stored cursor, or restart at 1 when the first page had no next.
        // Updating the cursor keeps the middle range reachable through Load older.
        setEvents((previous) => mergeEvents(page?.events, next.events, previous))
      }
      // Always advance the cursor: an incremental reload must not hide the range between
      // the initial page and the board-view tail.
      if (page) setNextCursor(page.next)
      return true
    } catch (cause) {
      if (token === boardToken) {
        setError(errorText(cause))
        if (!hostReady()) scheduleRetry()
      }
      return false
    } finally {
      if (token === boardToken) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }

  const loadAll = async (initial: boolean) => {
    const token = ++allToken
    if (initial || !hostReady()) setLoading(true)
    setRefreshing(true)
    try {
      const list = await loadBoards()
      if (token !== allToken) return
      setBoards(list)
      setHostReady(true)
      retryAttempt = 0
      const id = chooseBoard(list)
      setBoardID(id)
      if (!id) {
        boardToken += 1
        setDetail(undefined)
        setEvents([])
        setNextCursor(undefined)
        setSelectedTaskID(undefined)
        setError("")
        setLoading(false)
        setRefreshing(false)
        return
      }
      rememberSelection(id)
      const switching = detail()?.board.id !== id
      if (switching) {
        setDetail(undefined)
        setEvents([])
        setNextCursor(undefined)
        setSelectedTaskID(undefined)
      }
      await loadBoard(id, initial || switching)
    } catch (cause) {
      if (token !== allToken) return
      setError(errorText(cause))
      if (!hostReady()) scheduleRetry()
    } finally {
      if (token === allToken) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }

  const scheduleRetry = (delay?: number) => {
    if (retryTimer || retryAttempt >= 8) return
    const wait = delay ?? Math.min(5_000, 1_000 * Math.pow(2, retryAttempt))
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void loadAll(true)
    }, wait)
  }

  const refresh = () => {
    if (!canRefresh()) return
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    retryAttempt = 0
    void loadAll(false)
  }

  const selectBoard = (id: string) => {
    if (!id || (id === boardID() && detail())) return
    allToken += 1
    retryAttempt = 0
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    setBoardID(id)
    setRefreshing(false)
    rememberSelection(id)
    setSelectedTaskID(undefined)
    setFocusTaskID(undefined)
    setDetail(undefined)
    setEvents([])
    setNextCursor(undefined)
    setActionError("")
    setDrawerError("")
    setLoading(true)
    setError("")
    void loadBoard(id, true)
  }

  const loadOlder = async () => {
    const id = boardID()
    const cursor = nextCursor()
    if (!id || cursor === undefined || historyLoading()) return
    setHistoryLoading(true)
    setHistoryError("")
    try {
      const page = await api.events({ boardID: id, cursor, limit: 100 })
      setEvents((previous) => mergeEvents(page.events, previous))
      setNextCursor(page.next)
    } catch (cause) {
      setHistoryError(errorText(cause))
    } finally {
      setHistoryLoading(false)
    }
  }

  /**
   * Refresh only what the changed board needs. The selected board is reloaded in place
   * (detail plus one event page); summaries for other changed boards are refreshed from
   * their own directory. Host discovery stays on the initial load and manual refresh.
   */
  const refreshChanged = async () => {
    const ids = [...changedBoards]
    changedBoards.clear()
    if (ids.length === 0) return
    const selected = boardID()
    const selectedChanged = ids.includes(selected)
    if (selectedChanged) await loadBoard(selected, false)

    const known = boards()
    const directories = new Set<string>()
    const unknown: string[] = []
    for (const id of ids) {
      if (id === selected) continue
      const board = known.find((value) => value.id === id)
      if (board) directories.add(board.directory)
      else unknown.push(id)
    }
    await Promise.allSettled([
      ...[...directories].map(async (directory) => {
        try {
          const page = await api.boards({ directory })
          setBoards((previous) => mergeBoards(page.boards, previous))
        } catch {
          /* keep the last good summary when one directory is unavailable */
        }
      }),
      ...unknown.map(async (id) => {
        try {
          const value = await api.board({ boardID: id })
          setBoards((previous) => mergeBoards([value.board], previous))
        } catch {
          /* a board this window cannot see should not break the stream */
        }
      }),
    ])
  }

  const onChanged = (change: { boardID: string; kind: string }) => {
    if (!change?.boardID) return
    if (!hostReady()) {
      retryAttempt = 0
      scheduleRetry(250)
      return
    }
    changedBoards.add(change.boardID)
    if (changeTimer) clearTimeout(changeTimer)
    changeTimer = setTimeout(() => {
      changeTimer = undefined
      void refreshChanged()
    }, 140)
  }

  onMount(() => {
    void loadAll(true)
    unsubscribe = subscribeChanged(api, onChanged)
  })

  onCleanup(() => {
    unsubscribe()
    changedBoards.clear()
    if (changeTimer) clearTimeout(changeTimer)
    if (retryTimer) clearTimeout(retryTimer)
  })

  let lastSessionKey = props.session.id + "\n" + props.session.directory
  createEffect(() => {
    const key = props.session.id + "\n" + props.session.directory
    if (key === lastSessionKey) return
    lastSessionKey = key
    if (changeTimer) clearTimeout(changeTimer)
    changeTimer = undefined
    changedBoards.clear()
    setBoardID("")
    setDetail(undefined)
    setEvents([])
    setNextCursor(undefined)
    setSelectedTaskID(undefined)
    setFocusTaskID(undefined)
    setError("")
    setActionError("")
    setDrawerError("")
    void loadAll(true)
  })

  createEffect(
    on(
      () => ctx.stores.selected.value.boardID,
      (id) => {
        if (id && id !== boardID()) selectBoard(id)
      },
      { defer: true },
    ),
  )

  createEffect(() => {
    const id = selectedTaskID()
    const value = detail()
    if (id && value && !value.tasks.some((task) => task.id === id)) setSelectedTaskID(undefined)
  })

  const openTask = (id: string) => {
    setSelectedTaskID(id)
    setFocusTaskID(undefined)
    setDrawerError("")
    setActionError("")
  }

  const closeTask = () => {
    const id = selectedTaskID()
    setSelectedTaskID(undefined)
    setDrawerError("")
    if (id) setFocusTaskID(id)
  }

  const runBoardAction = async (name: string, action: () => Promise<unknown>, success?: string) => {
    if (busyAction()) return
    setBusyAction(name)
    setActionError("")
    try {
      await action()
      await loadAll(false)
      if (success) ctx.toast.show({ variant: "success", title: success })
    } catch (cause) {
      setActionError(errorText(cause))
    } finally {
      setBusyAction("")
    }
  }

  const halt = () => {
    const id = boardID()
    if (!id) return
    void runBoardAction("halt", () => api.halt({ boardID: id }), ctx.t("toast.halted"))
  }

  const resume = () => {
    const id = boardID()
    if (!id) return
    void runBoardAction("resume", () => api.resume({ boardID: id }), ctx.t("toast.resumed"))
  }

  const changePreset = async (preset: Preset) => {
    const id = boardID()
    if (!id || headerBoard()?.preset === preset) return
    setPresetDraft(preset)
    await runBoardAction("preset", () => api.setPreset({ boardID: id, preset }), ctx.t("toast.saved"))
    if (headerBoard()?.preset !== preset) setPresetDraft(headerBoard()?.preset)
  }

  const runTaskAction = async (name: string, action: () => Promise<unknown>) => {
    if (busyAction()) return
    setBusyAction(name)
    setDrawerError("")
    setActionError("")
    try {
      await action()
      await loadAll(false)
    } catch (cause) {
      setDrawerError(errorText(cause))
    } finally {
      setBusyAction("")
    }
  }

  const reply = (text: string) => {
    const id = boardID()
    const task = selectedTask()
    if (!id || !task) return
    void runTaskAction("answer", () =>
      api.answer({
        boardID: id,
        taskID: task.id,
        answer: text,
        idempotency_key: newIdempotencyKey("answer"),
      }),
    )
  }

  const retry = () => {
    const id = boardID()
    const task = selectedTask()
    if (!id || !task) return
    void runTaskAction("retry", () =>
      api.retry({
        boardID: id,
        taskID: task.id,
        note: "",
        idempotency_key: newIdempotencyKey("retry"),
      }),
    )
  }

  const cancel = () => {
    const id = boardID()
    const task = selectedTask()
    if (!id || !task) return
    void runTaskAction("cancel", () =>
      api.cancel({
        boardID: id,
        taskID: task.id,
        cascade: false,
        idempotency_key: newIdempotencyKey("cancel"),
      }),
    )
  }

  const subtitle = () => {
    const board = headerBoard()
    if (!board) return dirName(props.session.directory) || "Select a board"
    return (
      boardName(board) +
      " / " +
      shortID(board.id) +
      (board.status === "paused" ? " · paused" + (pausedReason() ? " · " + pausedReason() : "") : "")
    )
  }

  return (
    <div class="akb-root" role="region" aria-label={ctx.t("title")}>
      <header class="akb-header" inert={selectedTask() ? true : undefined}>
        <div class="akb-brand">
          <span class="akb-title">{ctx.t("title")}</span>
          <span
            class="akb-subtitle"
            title={
              headerBoard()?.directory
                ? headerBoard()!.directory + (pausedReason() ? " — " + pausedReason() : "")
                : undefined
            }
          >
            {subtitle()}
          </span>
        </div>

        <div class="akb-chips">
          <Show when={headerBoard()}>
            {(board) => (
              <>
                <span class="akb-chip">{board().status}</span>
                <span class="akb-chip akb-chip--waiting">{board().waitingLead + " waiting"}</span>
                <span class="akb-chip akb-chip--running">{board().running + " running"}</span>
                <span
                  class="akb-chip akb-chip--budget"
                  style={budgetStyle()}
                  title={
                    formatCost(board().budget.cost_usd) +
                    " · " +
                    formatTokens(board().budget.tokens) +
                    (detail()?.config.budget_tokens
                      ? " / " + formatTokens(detail()!.config.budget_tokens) + " tokens"
                      : " tokens")
                  }
                >
                  {formatTokens(board().budget.tokens) + " tok"}
                </span>
              </>
            )}
          </Show>
        </div>

        <div class="akb-actions">
          <Show when={headerBoard()?.status === "active"}>
            <select
              class="akb-btn akb-btn--ghost"
              aria-label={ctx.t("board.preset")}
              title={ctx.t("board.preset")}
              value={presetDraft() ?? "balanced"}
              disabled={!!busyAction()}
              onChange={(event) => void changePreset(event.currentTarget.value as Preset)}
            >
              <For each={PRESETS}>{(preset) => <option value={preset}>{preset}</option>}</For>
            </select>
            <button
              class="akb-btn akb-btn--danger"
              type="button"
              disabled={!!busyAction() || refreshing()}
              onClick={halt}
            >
              {ctx.t("board.halt")}
            </button>
          </Show>
          <Show when={headerBoard()?.status === "paused"}>
            <button
              class="akb-btn akb-btn--primary"
              type="button"
              disabled={!!busyAction() || refreshing()}
              onClick={resume}
            >
              {ctx.t("board.resume")}
            </button>
          </Show>
          <button
            class="akb-btn akb-btn--ghost"
            type="button"
            data-icon
            aria-label={ctx.t("board.refresh")}
            title={ctx.t("board.refresh")}
            disabled={!canRefresh()}
            aria-busy={refreshing()}
            onClick={refresh}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true">
              <path d="M20 11a8 8 0 1 0-2.34 5.66" stroke-linecap="round" />
              <path d="M20 5v6h-6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>
      </header>

      <div class="akb-body" inert={selectedTask() ? true : undefined}>
        <nav class="akb-rail" aria-label="Boards">
          <div class="akb-rail-title">{ctx.t("board.list")}</div>
          <For each={boards()}>
            {(board) => (
              <button
                class={"akb-board-item" + (board.id === boardID() ? " akb-board-item--active" : "")}
                type="button"
                aria-current={board.id === boardID() ? "true" : undefined}
                title={board.directory}
                style={board.status === "archived" ? { opacity: 0.55 } : undefined}
                onClick={() => selectBoard(board.id)}
              >
                <span class="akb-board-name">{boardName(board)}</span>
                <span class="akb-board-meta">
                  {board.status === "paused"
                    ? "paused"
                    : board.running + " run · " + board.waitingLead + " wait · " + board.done + " done"}
                </span>
                <span class="akb-dot" data-status={boardDotStatus(board)} aria-hidden="true" />
              </button>
            )}
          </For>
          <Show when={hostReady() && boards().length === 0}>
            <div class="akb-empty">{ctx.t("board.noBoards")}</div>
          </Show>
        </nav>

        <main class="akb-main" aria-label="Delegation graph">
          <Show when={actionError()}>
            <div class="akb-error" role="alert" style={{ margin: "8px 9px 0" }}>
              {actionError()}
              <button class="akb-btn akb-btn--ghost" type="button" onClick={() => setActionError("")}>
                Dismiss
              </button>
            </div>
          </Show>

          <Show when={error()}>
            <div class="akb-error" role="alert" style={{ margin: "8px 9px 0" }}>
              {error()}
              <button class="akb-btn akb-btn--ghost" type="button" onClick={refresh}>
                {ctx.t("board.refresh")}
              </button>
            </div>
          </Show>

          <Show when={headerBoard()?.status === "paused"}>
            <div class={corrupt() ? "akb-error" : "akb-empty"} style={{ margin: "8px 9px 0" }} role="status">
              {corrupt() ? "Board corrupt and paused" : "Board paused"}
              {pausedReason() ? " — " + pausedReason() : ""}.{" "}
              {corrupt()
                ? "State is read-only until the log or snapshot is repaired."
                : "Only resume and inspection actions are available."}
            </div>
          </Show>

          <Show
            when={detail()}
            fallback={
              <Show
                when={!hostReady() || loading()}
                fallback={
                  <Show
                    when={error()}
                    fallback={
                      <Show
                        when={boards().length === 0}
                        fallback={<div class="akb-empty" style={{ margin: "16px" }}>{ctx.t("board.select")}</div>}
                      >
                        <div class="akb-empty" style={{ margin: "16px" }}>{ctx.t("board.noBoards")}</div>
                      </Show>
                    }
                  >
                    <div class="akb-empty" style={{ margin: "16px" }}>Board unavailable. Use refresh to retry.</div>
                  </Show>
                }
              >
                <div class="akb-loading">
                  {hostReady() ? "Loading board…" : "Waiting for AgentKaban host…"}
                </div>
              </Show>
            }
          >
            {(board) => (
              <Graph
                boardID={board().board.id}
                tasks={board().tasks}
                criticalPath={board().critical_path}
                selectedTaskID={selectedTaskID()}
                focusTaskID={focusTaskID()}
                onSelect={openTask}
              />
            )}
          </Show>
        </main>

        <EventsStream
          boardID={boardID()}
          events={events()}
          hasMore={hasMore()}
          loading={historyLoading()}
          error={historyError()}
          onLoadOlder={loadOlder}
        />
      </div>

      <Show when={selectedTask()}>
        {(task) => (
          <TaskDrawer
            task={task()}
            board={detail()!.board}
            config={detail()!.config}
            agents={detail()!.agents ?? []}
            locks={selectedLocks()}
            events={taskEvents()}
            readOnlyReason={readOnlyReason()}
            busy={!!busyAction()}
            busyAction={busyAction()}
            error={drawerError()}
            onClose={closeTask}
            onReply={reply}
            onRetry={retry}
            onCancel={cancel}
          />
        )}
      </Show>
    </div>
  )
}
