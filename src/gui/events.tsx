import { For, Show, createEffect, createSignal, onMount } from "solid-js"
import { usePlugin } from "@opencode/plugin/gui"
import type { definition } from "./definition"
import type { EventView } from "../rpc"
import { MAX_EVENTS, formatClock, isImmediateEvent, sortEventsNewestFirst } from "./client"

export interface EventsStreamProps {
  readonly boardID: string
  readonly events: readonly EventView[]
  readonly hasMore: boolean
  readonly loading?: boolean
  readonly error?: string
  readonly onLoadOlder: () => void
}

export function EventsStream(props: EventsStreamProps) {
  const ctx = usePlugin<typeof definition>()
  const [live, setLive] = createSignal(false)
  let lastBoard = ""

  createEffect(() => {
    if (lastBoard === props.boardID) return
    lastBoard = props.boardID
    setLive(false)
    queueMicrotask(() => setLive(true))
  })

  // Paging in history must not announce every fetched row. Mute the live region while a
  // page loads, then re-enable it after the batch has rendered.
  createEffect(() => {
    if (props.loading) {
      setLive(false)
      return
    }
    queueMicrotask(() => setLive(true))
  })

  onMount(() => {
    // Initial history renders silently; only later additions are announced.
    queueMicrotask(() => setLive(true))
  })

  const ordered = () => sortEventsNewestFirst(props.events).slice(0, MAX_EVENTS)

  return (
    <aside class="akb-side" aria-label="Event stream">
      <section class="akb-section">
        <div class="akb-section-title">
          {ctx.t("board.events")}
          <span class="akb-badge">{props.events.length}</span>
        </div>

        <Show when={props.error}>
          <div class="akb-error" role="alert">
            {props.error}
          </div>
        </Show>

        <div role="log" aria-live={live() ? "polite" : "off"} aria-relevant="additions" aria-label="Event log">
          <Show
            when={ordered().length > 0}
            fallback={
              <div class="akb-empty" style={{ margin: "4px 0" }}>
                {ctx.t("event.empty")}
              </div>
            }
          >
            <For each={ordered()}>
              {(event) => (
                <article
                  class={isImmediateEvent(event) ? "akb-event akb-event--immediate" : "akb-event"}
                  data-seq={event.seq}
                >
                  <time
                    class="akb-event-time"
                    datetime={new Date(event.at).toISOString()}
                    title={new Date(event.at).toLocaleString()}
                  >
                    {formatClock(event.at)}
                  </time>
                  <div class="akb-event-text">
                    <strong>{event.type}</strong>
                    <Show when={event.task}>
                      {" "}
                      <code>{event.task}</code>
                    </Show>
                    {" "}
                    {event.text}
                  </div>
                </article>
              )}
            </For>
          </Show>
        </div>

        <Show when={props.loading}>
          <div class="akb-loading">Loading history…</div>
        </Show>

        <Show when={props.hasMore}>
          <button
            class="akb-btn akb-btn--ghost"
            type="button"
            disabled={props.loading}
            onClick={props.onLoadOlder}
          >
            Load older
          </button>
        </Show>
      </section>
    </aside>
  )
}
