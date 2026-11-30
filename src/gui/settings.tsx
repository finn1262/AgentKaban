import { Show, createSignal, onCleanup, onMount } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { BoardDetailView, BoardSummaryView } from "../rpc"
import type { Preset } from "../core/types"
import type { definition } from "./definition"
import {
  boardName,
  createKabanClient,
  errorText,
  formatCost,
  formatTokens,
  mergeBoards,
  mergeDirectories,
  subscribeChanged,
} from "./client"

const PRESETS: readonly Preset[] = ["strict", "balanced", "autonomous"]

export function Settings() {
  const ctx = usePlugin<typeof definition>()
  const api = createKabanClient(ctx)

  const [board, setBoard] = createSignal<BoardDetailView>()
  const [boardID, setBoardID] = createSignal("")
  const [loading, setLoading] = createSignal(true)
  const [saving, setSaving] = createSignal(false)
  const [saved, setSaved] = createSignal("")
  const [error, setError] = createSignal("")

  const directories = (): string[] => {
    const projects: (string | undefined)[] = []
    try {
      for (const project of ctx.servers.get("sidecar")?.data.project.list() ?? []) projects.push(project.canonical)
    } catch {
      /* the sidecar may still be starting */
    }
    const sessions: (string | undefined)[] = []
    for (const session of ctx.sessions.list()) sessions.push(session.location?.directory)
    return mergeDirectories(projects, sessions, [ctx.sessions.current()?.directory])
  }

  const resolveBoard = async (): Promise<BoardSummaryView | undefined> => {
    const stored = ctx.stores.selected.value.boardID
    if (stored) {
      const value = await api.board({ boardID: stored })
      return value.board
    }
    const list = directories()
    if (list.length === 0) {
      const all = await api.boards({})
      return mergeBoards(all.boards)[0]
    }
    const settled = await Promise.allSettled(list.map((directory) => api.boards({ directory })))
    const pages = settled
      .filter((result): result is PromiseFulfilledResult<{ boards: BoardSummaryView[] }> => result.status === "fulfilled")
      .map((result) => result.value.boards)
    if (pages.length === 0) {
      const first = settled.find((result): result is PromiseRejectedResult => result.status === "rejected")
      throw first?.reason ?? new Error("AgentKaban is unavailable")
    }
    return mergeBoards(...pages)[0]
  }

  const load = async (silent = false) => {
    if (!silent) setLoading(true)
    setError("")
    setSaved("")
    try {
      const summary = await resolveBoard()
      if (!summary) {
        setBoard(undefined)
        setBoardID("")
        return
      }
      const value = await api.board({ boardID: summary.id })
      setBoard(value)
      setBoardID(value.board.id)
    } catch (cause) {
      setError(errorText(cause))
      setBoard(undefined)
      setBoardID("")
    } finally {
      setLoading(false)
    }
  }

  const changePreset = async (preset: Preset) => {
    const id = boardID()
    if (!id || saving() || board()?.board.preset === preset) return
    setSaving(true)
    setError("")
    setSaved("")
    try {
      await api.setPreset({ boardID: id, preset })
      const value = await api.board({ boardID: id })
      setBoard(value)
      setSaved(ctx.t("settings.saved"))
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  onMount(() => {
    void load()
    let timer: ReturnType<typeof setTimeout> | undefined
    const off = subscribeChanged(api, (change) => {
      if (boardID() && change.boardID !== boardID()) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void load(true)
      }, 250)
    })
    onCleanup(() => {
      off()
      if (timer) clearTimeout(timer)
    })
  })

  return (
    <ctx.ui.SettingsLayout title={ctx.t("settings.title")} description={ctx.t("settings.description")}>
      <Show when={loading()}>
        <ctx.ui.SettingsSection title={ctx.t("settings.title")}>
          <ctx.ui.SettingsRow title="Loading board…">
            <span />
          </ctx.ui.SettingsRow>
        </ctx.ui.SettingsSection>
      </Show>

      <Show when={!loading() && !board()}>
        <ctx.ui.SettingsSection title={ctx.t("settings.title")}>
          <ctx.ui.SettingsRow
            title={ctx.t("board.noBoards")}
            description="Open a lead session and let the lead delegate work; this page tunes the selected board."
          >
            <span />
          </ctx.ui.SettingsRow>
          <Show when={error()}>
            <ctx.ui.SettingsRow title="Error">
              <span>{error()}</span>
            </ctx.ui.SettingsRow>
          </Show>
        </ctx.ui.SettingsSection>
      </Show>

      <Show when={board()}>
        {(value) => (
          <>
            <ctx.ui.SettingsSection title="Board">
              <ctx.ui.SettingsRow
                title={boardName(value().board)}
                description={
                  value().board.directory +
                  " · " +
                  (value().board.status === "active"
                    ? "active"
                    : value().board.status === "paused"
                      ? "paused" + (value().board.pausedReason ? ": " + value().board.pausedReason : "")
                      : "archived")
                }
              >
                <span>{value().board.id.slice(0, 8)}</span>
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                id="agentkaban-preset"
                title={ctx.t("settings.preset")}
                description={ctx.t("settings.presetDescription")}
              >
                <ctx.ui.Select
                  label={ctx.t("settings.preset")}
                  value={value().board.preset}
                  options={PRESETS.map((preset) => ({ value: preset, label: preset }))}
                  disabled={saving() || value().board.status !== "active"}
                  onChange={(preset) => void changePreset(preset as Preset)}
                />
              </ctx.ui.SettingsRow>
              <Show when={saved()}>
                <ctx.ui.SettingsRow title="Status">
                  <span>{saved()}</span>
                </ctx.ui.SettingsRow>
              </Show>
              <Show when={error()}>
                <ctx.ui.SettingsRow title="Error">
                  <span>{error()}</span>
                </ctx.ui.SettingsRow>
              </Show>
            </ctx.ui.SettingsSection>

            <ctx.ui.SettingsSection
              title="Scheduling and budget"
              footer="These values come from the board's config. The current RPC contract does not expose a config mutation, so debounce, concurrency and budget are read-only here. Change them in the board's config file and reload."
            >
              <ctx.ui.SettingsRow
                id="agentkaban-debounce"
                title={ctx.t("settings.debounce")}
                description="How long deferred worker notices are coalesced before they reach the lead."
              >
                <span>{value().config.debounce_ms + " ms"}</span>
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                id="agentkaban-concurrency"
                title={ctx.t("settings.concurrency")}
                description="Maximum tasks the scheduler may run at the same time."
              >
                <span>{value().config.max_concurrent}</span>
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                id="agentkaban-budget"
                title={ctx.t("board.budget")}
                description="Tokens and USD spent across this board, with the configured hard caps."
              >
                <span>
                  {formatTokens(value().board.budget.tokens) +
                    " tok · " +
                    formatCost(value().board.budget.cost_usd) +
                    " · cap " +
                    (value().config.budget_tokens > 0 ? formatTokens(value().config.budget_tokens) + " tok" : "none") +
                    " / " +
                    (value().config.budget_usd > 0 ? formatCost(value().config.budget_usd) : "none")}
                </span>
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                title="Attempts"
                description="Retry cap applied to each task before it waits for the lead."
              >
                <span>{value().config.attempt_cap}</span>
              </ctx.ui.SettingsRow>
              <ctx.ui.SettingsRow
                title="Lease"
                description="How long a worker lease lasts before the manager reconciles the task."
              >
                <span>{value().config.lease_ms + " ms"}</span>
              </ctx.ui.SettingsRow>
            </ctx.ui.SettingsSection>
          </>
        )}
      </Show>
    </ctx.ui.SettingsLayout>
  )
}
