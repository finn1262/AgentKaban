import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { definition } from "./definition"
import type { BoardConfig, Task } from "../core/types"
import type { AgentView, BoardSummaryView, EventView, LockView } from "../rpc"
import {
  formatClock,
  formatCost,
  formatDuration,
  formatRelative,
  formatTokens,
  formatUntil,
  shortID,
} from "./client"

export interface TaskDrawerProps {
  readonly task: Task
  readonly board: BoardSummaryView
  readonly config: BoardConfig
  /** Agent catalog from `BoardDetailView.agents`; used to show the assigned agent's details. */
  readonly agents: readonly AgentView[]
  readonly locks: readonly LockView[]
  readonly events: readonly EventView[]
  readonly readOnlyReason?: string
  readonly busy?: boolean
  readonly busyAction?: string
  readonly error?: string
  readonly onClose: () => void
  readonly onReply: (text: string) => void
  readonly onRetry: () => void
  readonly onCancel: () => void
}

const priorityLabel = (priority: number): string => "P" + priority

const terminal = (status: Task["status"]): boolean =>
  status === "done" || status === "failed" || status === "cancelled"

/** `providerID/id` plus `:variant` for a catalog agent's model, or "" when unset. */
const agentModelLabel = (agent: AgentView): string => {
  const model = agent.model
  if (!model) return ""
  return model.providerID + "/" + model.id + (model.variant ? ":" + model.variant : "")
}

/** Rounded 0-100 percent, or undefined when not known. */
const progressPercentLabel = (percent: number | undefined): string | undefined => {
  if (percent === undefined || percent === null || !Number.isFinite(percent)) return undefined
  return Math.max(0, Math.min(100, Math.round(percent))) + "%"
}

export function TaskDrawer(props: TaskDrawerProps) {
  const ctx = usePlugin<typeof definition>()
  const [draft, setDraft] = createSignal("")
  const [mode, setMode] = createSignal<"answer" | "message">(props.task.question ? "answer" : "message")
  let drawer: HTMLElement | undefined
  let closeButton: HTMLButtonElement | undefined
  let textarea: HTMLTextAreaElement | undefined

  /** Catalog entry for the assigned agent id, when the host reports one. */
  const assignedAgent = () => (props.agents ?? []).find((agent) => agent.id === props.task.agent)

  const question = () => props.task.question
  const options = () => {
    const value = question()
    if (!value) return [] as string[]
    const list = [...(value.options ?? [])]
    if (value.recommended && !list.includes(value.recommended)) list.push(value.recommended)
    return list
  }

  const locked = () => !!props.readOnlyReason
  const canReply = () => !!question() && props.task.status === "waiting_lead" && !locked() && !props.busy
  const canRetry = () =>
    !locked() &&
    !props.busy &&
    (props.task.status === "failed" || props.task.status === "waiting_lead" || props.task.status === "cancelled") &&
    props.task.attempt < props.config.attempt_cap
  const canCancel = () => !locked() && !props.busy && !terminal(props.task.status)

  const verification = () => {
    if (props.task.result?.verification?.length) return props.task.result.verification
    return props.task.verification?.checks ?? []
  }

  const reply = () => {
    const text = draft().trim()
    if (!text || !canReply()) return
    props.onReply(text)
  }

  const focusables = (): HTMLElement[] => {
    if (!drawer) return []
    return [...drawer.querySelectorAll<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    )].filter((element) => element.offsetParent !== null || element === document.activeElement)
  }

  onMount(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"

    const preferred = canReply() && textarea ? textarea : closeButton
    preferred?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        props.onClose()
        return
      }
      if (event.key !== "Tab") return
      const list = focusables()
      if (list.length === 0) {
        event.preventDefault()
        drawer?.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement
      if (!drawer?.contains(active)) {
        event.preventDefault()
        first.focus()
        return
      }
      if (event.shiftKey && active === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }

    window.addEventListener("keydown", onKeyDown)
    onCleanup(() => {
      window.removeEventListener("keydown", onKeyDown)
      document.body.style.overflow = previousOverflow
    })
  })

  return (
    <aside
      class="akb-drawer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="akb-task-title"
      aria-describedby={props.error ? "akb-task-error" : undefined}
      ref={(element) => { drawer = element }}
      tabindex={-1}
    >
      <header class="akb-drawer-head">
        <div>
          <div id="akb-task-title" class="akb-title">
            {props.task.id} {props.task.title}
          </div>
          <div class="akb-subtitle">
            <span class="akb-badge" data-status={props.task.status}>
              {props.task.status}
            </span>
            <span>{" · " + props.task.agent + " · " + priorityLabel(props.task.priority)}</span>
          </div>
        </div>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          data-icon
          aria-label={ctx.t("task.close")}
          title={ctx.t("task.close")}
          onClick={props.onClose}
          ref={(element) => { closeButton = element }}
        >
          ×
        </button>
      </header>

      <div class="akb-drawer-body">
        <Show when={props.readOnlyReason}>
          <div class="akb-empty" role="status">
            {props.readOnlyReason} Monitoring only: answer, retry and cancel are disabled.
          </div>
        </Show>

        <Show when={props.error}>
          <div class="akb-error" id="akb-task-error" role="alert">
            {props.error}
          </div>
        </Show>

        <Show when={props.task.progress}>
          {(progress) => (
            <section class="akb-result" aria-label={ctx.t("board.progress")}>
              <div class="akb-label">{ctx.t("board.progress")}</div>
              <p class="akb-digest">{progress().summary}</p>
              <Show when={progress().step}>
                {(step) => (
                  <div class="akb-value">
                    <span class="akb-label">Step</span> {step()}
                  </div>
                )}
              </Show>
              <Show when={progressPercentLabel(progress().percent)}>
                {(percent) => (
                  <div class="akb-value">
                    <span class="akb-label">Percent</span> {percent()}
                  </div>
                )}
              </Show>
              <div class="akb-value">
                <time datetime={new Date(progress().updated_at).toISOString()}>
                  {"updated " + formatRelative(progress().updated_at, Date.now()) + " · " + formatClock(progress().updated_at)}
                </time>
              </div>
            </section>
          )}
        </Show>

        <div class="akb-field">
          <div class="akb-label">Status</div>
          <div class="akb-value">
            <span class="akb-badge" data-status={props.task.status}>
              {props.task.status}
            </span>
            <Show when={props.task.waiting_reason}>
              <span>{" · " + props.task.waiting_reason}</span>
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.agent")}</div>
          <div class="akb-value">
            <code>{props.task.agent || "default"}</code>
            <Show when={assignedAgent()}>
              {(agent) => (
                <>
                  <span>{" · " + agent().name}</span>
                  <span>{" · " + agent().mode}</span>
                  <Show when={agentModelLabel(agent())}>
                    {(model) => <span>{" · " + model()}</span>}
                  </Show>
                  <Show when={agent().description}>
                    {(description) => <div class="akb-value">{description()}</div>}
                  </Show>
                </>
              )}
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.attempt")}</div>
          <div class="akb-value">
            {props.task.attempt + " / " + props.config.attempt_cap}
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.isolation")}</div>
          <div class="akb-value">
            {props.task.isolation}
            <Show when={props.task.model_tier}>
              <span>{" · " + props.task.model_tier}</span>
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.lease")}</div>
          <div class="akb-value">
            <Show
              when={props.task.lease}
              fallback={<span>{props.task.status === "running" ? "No lease recorded." : "No active lease."}</span>}
            >
              {(lease) => (
                <>
                  <code>{shortID(lease().session)}</code>
                  <span>
                    {" · expires " +
                      formatUntil(lease().expires_at, Date.now()) +
                      " (" +
                      formatClock(lease().expires_at) +
                      ")"}
                  </span>
                  <Show when={lease().nudges > 0}>
                    <span>{" · nudges " + lease().nudges}</span>
                  </Show>
                </>
              )}
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.dependencies")}</div>
          <div class="akb-value">
            <Show when={props.task.depends_on.length > 0} fallback={<span>None</span>}>
              {props.task.depends_on.join(", ")}
            </Show>
          </div>
        </div>

        <Show when={props.task.touches.read.length + props.task.touches.write.length > 0 || props.locks.length > 0}>
          <div class="akb-field">
            <div class="akb-label">Locks</div>
            <div class="akb-value">
              <Show when={props.locks.length > 0} fallback={<span>No lock held.</span>}>
                <ul class="akb-list">
                  <For each={props.locks}>
                    {(lock) => (
                      <li>
                        <code>{shortID(lock.session)}</code>
                        {" read " + (lock.read.join(", ") || "—")}
                        {" · write " + (lock.write.join(", ") || "—")}
                        {" · " + lock.isolation}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          </div>
        </Show>

        <div class="akb-field">
          <div class="akb-label">Updated</div>
          <div class="akb-value">{formatRelative(props.task.updated_at, Date.now())}</div>
        </div>

        <Show when={props.task.description}>
          <div class="akb-field">
            <div class="akb-label">{ctx.t("board.description")}</div>
            <div class="akb-value">{props.task.description}</div>
          </div>
        </Show>

        <Show when={props.task.goal}>
          <div class="akb-field">
            <div class="akb-label">Goal</div>
            <div class="akb-value">{props.task.goal}</div>
          </div>
        </Show>

        <Show when={question()}>
          {(value) => (
            <>
              <section class="akb-question" aria-label="Worker question">
                <div class="akb-label">{ctx.t("task.question")}</div>
                <div>{value().text}</div>
                <Show when={value().recommended}>
                  <div class="akb-value">
                    <span class="akb-label">{ctx.t("task.recommended")}</span> <code>{value().recommended}</code>
                  </div>
                </Show>
              </section>

              <Show when={options().length > 0}>
                <div class="akb-options" role="group" aria-label="Suggested answers">
                  <For each={options()}>
                    {(option) => (
                      <button
                        class={
                          "akb-option" +
                          (option === value().recommended ? " akb-option--recommended" : "")
                        }
                        type="button"
                        aria-pressed={draft() === option}
                        disabled={!canReply()}
                        onClick={() => setDraft(option)}
                      >
                        {option}
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <label class="akb-label" for="akb-answer">
                {mode() === "answer" ? ctx.t("task.answer") : ctx.t("task.message")}
              </label>
              <textarea
                id="akb-answer"
                class="akb-textarea"
                ref={(element) => { textarea = element }}
                value={draft()}
                disabled={!canReply()}
                placeholder="Reply to the worker. Be specific; the answer is pushed to the worker session."
                aria-describedby={props.error ? "akb-task-error" : undefined}
                onInput={(event) => setDraft(event.currentTarget.value)}
              />
              <div class="akb-actions" style={{ "margin-left": "0" }}>
                <button
                  class="akb-btn akb-btn--primary"
                  type="button"
                  disabled={!canReply() || !draft().trim()}
                  onClick={reply}
                >
                  {mode() === "answer" ? ctx.t("task.answer") : ctx.t("task.message")}
                </button>
                <button
                  class="akb-btn akb-btn--ghost"
                  type="button"
                  aria-pressed={mode() === "message"}
                  disabled={!canReply()}
                  onClick={() => {
                    setMode("message")
                    textarea?.focus()
                  }}
                >
                  {ctx.t("task.message")}
                </button>
                <button
                  class="akb-btn akb-btn--ghost"
                  type="button"
                  aria-pressed={mode() === "answer"}
                  disabled={!canReply()}
                  onClick={() => {
                    setMode("answer")
                    textarea?.focus()
                  }}
                >
                  {ctx.t("task.answer")}
                </button>
              </div>
            </>
          )}
        </Show>

        <Show when={props.task.result}>
          {(result) => (
            <section class="akb-result" aria-label={ctx.t("board.result")}>
              <div class="akb-label">{ctx.t("task.digest")}</div>
              <p class="akb-digest">{result().digest}</p>

              <Show when={result().summary && result().summary !== result().digest}>
                <div class="akb-label">Summary</div>
                <p class="akb-digest">{result().summary}</p>
              </Show>

              <Show when={result().changes.length > 0}>
                <div class="akb-label">{ctx.t("task.changes")}</div>
                <ul class="akb-list">
                  <For each={result().changes}>
                    {(change) => (
                      <li>
                        <code>{change.op}</code> {change.path}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>

              <Show when={result().artifacts.length > 0}>
                <div class="akb-label">{ctx.t("task.artifacts")}</div>
                <ul class="akb-list">
                  <For each={result().artifacts}>{(artifact) => <li><code>{artifact}</code></li>}</For>
                </ul>
              </Show>

              <Show when={verification().length > 0}>
                <div class="akb-label">{ctx.t("board.verification")}</div>
                <ul class="akb-list">
                  <For each={verification()}>
                    {(check) => (
                      <li>
                        <span class="akb-badge" data-status={check.ok ? "done" : "failed"}>
                          {check.ok ? "pass" : "fail"}
                        </span>{" "}
                        <code>{check.check}</code>
                        <Show when={check.output_ref}>
                          <div class="akb-code">{check.output_ref}</div>
                        </Show>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>

              <Show when={result().assumptions.length > 0}>
                <div class="akb-label">{ctx.t("board.assumptions")}</div>
                <ul class="akb-list">
                  <For each={result().assumptions}>{(item) => <li>{item}</li>}</For>
                </ul>
              </Show>

              <Show when={result().followups.length > 0}>
                <div class="akb-label">{ctx.t("board.followups")}</div>
                <ul class="akb-list">
                  <For each={result().followups}>
                    {(item) => (
                      <li>
                        <strong>{item.title}</strong> — {item.why}
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>
          )}
        </Show>

        <Show when={!props.task.result}>
          <div class="akb-empty">{ctx.t("task.noResult")}</div>
        </Show>

        <Show when={!props.task.result?.verification?.length ? props.task.verification : undefined}>
          {(state) => (
            <section class="akb-result" aria-label={ctx.t("board.verification")}>
              <div class="akb-label">{ctx.t("board.verification")}</div>
              <div class="akb-value">
                attempt {state().attempted} · {state().passed ? "passed" : "not passed"} ·{" "}
                {formatRelative(state().last_run_at, Date.now())}
              </div>
              <Show when={state().checks.length > 0}>
                <ul class="akb-list">
                  <For each={state().checks}>
                    {(check) => (
                      <li>
                        <span class="akb-badge" data-status={check.ok ? "done" : "failed"}>
                          {check.ok ? "pass" : "fail"}
                        </span>{" "}
                        <code>{check.check}</code>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
              <Show when={state().reviewer}>
                {(reviewer) => (
                  <div class="akb-value">
                    reviewer <code>{reviewer().agent}</code>: {reviewer().verdict}
                    {reviewer().notes ? " — " + reviewer().notes : ""}
                  </div>
                )}
              </Show>
            </section>
          )}
        </Show>

        <Show when={props.events.length > 0}>
          <div>
            <div class="akb-label">Activity</div>
            <ul class="akb-list">
              <For each={props.events.slice(0, 8)}>
                {(event) => (
                  <li>
                    <time datetime={new Date(event.at).toISOString()}>{formatClock(event.at)}</time>{" "}
                    <strong>{event.type}</strong> {event.text}
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>

        <div class="akb-actions" style={{ "margin-left": "0", "flex-wrap": "wrap" }}>
          <button
            class="akb-btn akb-btn--ghost"
            type="button"
            disabled={!canRetry()}
            title={canRetry() ? "Retry this task" : "Retry is unavailable for this status or attempt"}
            onClick={props.onRetry}
          >
            {ctx.t("task.retry")}
          </button>
          <button
            class="akb-btn akb-btn--danger"
            type="button"
            disabled={!canCancel()}
            title={canCancel() ? "Cancel this task" : "Cancel is unavailable for terminal tasks"}
            onClick={props.onCancel}
          >
            {ctx.t("task.cancel")}
          </button>
          <button class="akb-btn akb-btn--ghost" type="button" onClick={props.onClose}>
            {ctx.t("task.close")}
          </button>
        </div>

        <Show when={!canRetry() && !locked() && !props.busy}>
          <div class="akb-value">
            {props.task.attempt >= props.config.attempt_cap
              ? "Retry is unavailable: this task reached the attempt cap."
              : "Retry is only available for failed, waiting or cancelled tasks."}
          </div>
        </Show>

        <Show when={props.busy}>
          <div class="akb-loading" role="status">
            {props.busyAction ? props.busyAction + "…" : "Applying change…"}
          </div>
        </Show>

        <div class="akb-field">
          <div class="akb-label">{ctx.t("board.budget")}</div>
          <div class="akb-value">
            {formatCost(props.board.budget.cost_usd)}
            {" · " + formatTokens(props.board.budget.tokens) + " tokens"}
            <Show when={props.config.budget_tokens > 0 || props.config.budget_usd > 0}>
              <span>
                {" · cap " +
                  (props.config.budget_tokens > 0 ? props.config.budget_tokens + " tok" : "") +
                  (props.config.budget_tokens > 0 && props.config.budget_usd > 0 ? " / " : "") +
                  (props.config.budget_usd > 0 ? formatCost(props.config.budget_usd) : "")}
              </span>
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">Started</div>
          <div class="akb-value">
            {props.task.started_at
              ? formatRelative(props.task.started_at, Date.now())
              : "Not started"}
            <Show when={props.task.ended_at}>
              <span>{" · ended " + formatRelative(props.task.ended_at!, Date.now())}</span>
            </Show>
          </div>
        </div>

        <div class="akb-field">
          <div class="akb-label">Duration</div>
          <div class="akb-value">
            {props.task.started_at
              ? formatDuration((props.task.ended_at ?? Date.now()) - props.task.started_at)
              : "—"}
          </div>
        </div>
      </div>
    </aside>
  )
}
