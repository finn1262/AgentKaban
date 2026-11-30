import { Show, createEffect, createSignal } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { definition } from "./definition"
import type { BoardConfig } from "../core/types"
import { boardClient, errorText, selectedDirectory } from "./client"

export function Settings() {
  const ctx = usePlugin<typeof definition>()
  const api = boardClient(ctx)
  const [config, setConfig] = createSignal<BoardConfig>()
  const [enabled, setEnabled] = createSignal<boolean | undefined>()
  const [saving, setSaving] = createSignal(false)

  const directory = () => selectedDirectory(ctx)

  let sequence = 0

  const load = async () => {
    const dir = directory()
    const current = ++sequence
    // Drop the previous project's config before the new board arrives.
    setConfig(undefined)
    setEnabled(undefined)
    if (!dir) return
    try {
      const board = await api.board({ directory: dir })
      if (current !== sequence) return
      setEnabled(board.exists)
      // api.board returns a default config even when the board does not exist; never show it as enabled.
      setConfig(board.exists ? board.config : undefined)
    } catch (error) {
      if (current !== sequence) return
      setConfig(undefined)
      setEnabled(false)
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(error) })
    }
  }

  createEffect(() => {
    directory()
    void load()
  })

  const save = async (patch: Partial<BoardConfig>) => {
    const dir = directory()
    if (!dir || enabled() !== true || !config()) return
    setSaving(true)
    try {
      const result = await api.updateConfig({ directory: dir, patch })
      if (directory() === dir && enabled() === true) setConfig(result.config)
      ctx.toast.show({ variant: "success", title: ctx.t("settings.saved") })
    } catch (error) {
      ctx.toast.show({ variant: "error", title: ctx.t("toast.error"), description: errorText(error) })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div class="ok-settings">
      <ctx.ui.SettingsLayout title={ctx.t("settings.title")} description={ctx.t("settings.description")}>
        <Show
          when={enabled() === true ? config() : undefined}
          fallback={
            <Show when={enabled() === false}>
              <ctx.ui.SettingsSection title={ctx.t("settings.project")}>
                <ctx.ui.SettingsRow title={ctx.t("settings.noBoard")}>
                  <span />
                </ctx.ui.SettingsRow>
              </ctx.ui.SettingsSection>
            </Show>
          }
        >
          {(value) => (
            <>
              <ctx.ui.SettingsSection title={ctx.t("settings.project")}>
                <ctx.ui.SettingsRow id="openkaban-autonomy" title={ctx.t("settings.project")} description="Switch projects from the board header.">
                  <span class="ok-muted">{directory()}</span>
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.autonomy")} description={ctx.t("settings.autonomy.description")}>
                  <ctx.ui.Select
                    label={ctx.t("settings.autonomy")}
                    value={value().autonomy}
                    options={[
                      { value: "strict", label: ctx.t("settings.autonomy.strict") },
                      { value: "balanced", label: ctx.t("settings.autonomy.balanced") },
                      { value: "autonomous", label: ctx.t("settings.autonomy.autonomous") },
                    ]}
                    onChange={(next) => void save({ autonomy: next })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow id="openkaban-paused" title={ctx.t("settings.paused")} description={ctx.t("settings.paused.description")}>
                  <ctx.ui.Switch
                    label={ctx.t("settings.paused")}
                    hideLabel
                    checked={value().paused}
                    onChange={(next) => void save({ paused: next })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.auto_triage")} description={ctx.t("settings.auto_triage.description")}>
                  <ctx.ui.Switch
                    label={ctx.t("settings.auto_triage")}
                    hideLabel
                    checked={value().auto_triage}
                    onChange={(next) => void save({ auto_triage: next })}
                  />
                </ctx.ui.SettingsRow>
              </ctx.ui.SettingsSection>

              <ctx.ui.SettingsSection title={ctx.t("settings.concurrent")}>
                <ctx.ui.SettingsRow id="openkaban-agents" title={ctx.t("settings.concurrent")} description="1 - 8">
                  <input
                    class="ok-input"
                    type="number"
                    min="1"
                    max="8"
                    value={value().max_concurrent}
                    onChange={(event) => void save({ max_concurrent: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.rate")} description="1 - 100">
                  <input
                    class="ok-input"
                    type="number"
                    min="1"
                    max="100"
                    value={value().max_tasks_per_hour}
                    onChange={(event) => void save({ max_tasks_per_hour: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.depth")} description="1 - 6">
                  <input
                    class="ok-input"
                    type="number"
                    min="1"
                    max="6"
                    value={value().max_depth}
                    onChange={(event) => void save({ max_depth: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.attempts")} description="1 - 6">
                  <input
                    class="ok-input"
                    type="number"
                    min="1"
                    max="6"
                    value={value().attempt_cap}
                    onChange={(event) => void save({ attempt_cap: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.budget")}>
                  <input
                    class="ok-input"
                    type="number"
                    min="0"
                    step="0.5"
                    value={value().daily_budget_usd}
                    onChange={(event) => void save({ daily_budget_usd: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.lease")} description="5 - 240">
                  <input
                    class="ok-input"
                    type="number"
                    min="5"
                    max="240"
                    value={value().lease_minutes}
                    onChange={(event) => void save({ lease_minutes: Number(event.currentTarget.value) })}
                  />
                </ctx.ui.SettingsRow>
              </ctx.ui.SettingsSection>

              <ctx.ui.SettingsSection title={ctx.t("settings.planner") + " / " + ctx.t("settings.worker")}>
                <ctx.ui.SettingsRow title={ctx.t("settings.planner")} description="Agent id used for triage">
                  <input
                    class="ok-input"
                    value={value().planner_agent}
                    onChange={(event) => void save({ planner_agent: event.currentTarget.value })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.worker")} description="Agent id used for tasks">
                  <input
                    class="ok-input"
                    value={value().worker_agent}
                    onChange={(event) => void save({ worker_agent: event.currentTarget.value })}
                  />
                </ctx.ui.SettingsRow>
                <ctx.ui.SettingsRow title={ctx.t("settings.reviewLabels")} description="Comma separated">
                  <input
                    class="ok-input"
                    value={value().review_required_labels.join(", ")}
                    onChange={(event) =>
                      void save({
                        review_required_labels: event.currentTarget.value
                          .split(",")
                          .map((label) => label.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                </ctx.ui.SettingsRow>
              </ctx.ui.SettingsSection>

              <Show when={saving()}>
                <div class="ok-muted">Saving…</div>
              </Show>
            </>
          )}
        </Show>

        <Show when={!directory()}>
          <ctx.ui.SettingsSection title={ctx.t("settings.project")}>
            <ctx.ui.SettingsRow title={ctx.t("settings.noProject")}>
              <span />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
        </Show>
      </ctx.ui.SettingsLayout>
    </div>
  )
}
