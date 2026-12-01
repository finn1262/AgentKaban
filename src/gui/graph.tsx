import { For, Show, createEffect, createMemo, createSignal } from "solid-js"
import type { Task } from "../core/types"
import { computeLayout, type LayoutNode } from "./layout"
export { computeLayout } from "./layout"
export type { GraphLayout, LayoutEdge, LayoutNode, LayoutOptions, LayoutTask } from "./layout"

type Filter = "all" | "live" | "attention"

export interface GraphProps {
  readonly boardID: string
  readonly tasks: readonly Task[]
  readonly criticalPath: readonly string[]
  readonly selectedTaskID?: string
  /** Set to a task id after the drawer closes to restore the roving focus. */
  readonly focusTaskID?: string
  readonly onSelect: (taskID: string) => void
}

const NODE_TITLE_LIMIT = 24
const MIN_ZOOM = 0.5
const FIT_MIN_ZOOM = 0.7
const MAX_ZOOM = 2

const clipTitle = (title: string): string => {
  const value = String(title ?? "")
  return value.length > NODE_TITLE_LIMIT ? value.slice(0, NODE_TITLE_LIMIT - 1).trimEnd() + "…" : value
}

/** `@agent` label rendered on each node; falls back to the board default. */
const agentLabel = (node: LayoutNode): string => "@" + (node.agent || node.task.agent || "default")

/** Rounded 0-100 progress percentage, or undefined when unknown. */
const progressPercent = (node: LayoutNode): number | undefined => {
  const percent = node.progress?.percent ?? node.task.progress?.percent
  if (percent === undefined || percent === null || !Number.isFinite(percent)) return undefined
  return Math.max(0, Math.min(100, Math.round(percent)))
}

/** Native SVG `<title>` tooltip: id/title, status, agent, full description, full progress summary. */
const nodeTooltip = (node: LayoutNode): string => {
  const lines = [node.id + " " + node.title, node.status, agentLabel(node)]
  const description = node.task.description
  if (description) lines.push("Description: " + description)
  const progress = node.progress ?? node.task.progress
  if (progress?.summary) {
    const parts = [progress.summary]
    if (progress.step) parts.push("step: " + progress.step)
    if (progress.percent !== undefined && progress.percent !== null && Number.isFinite(progress.percent)) {
      parts.push(Math.round(progress.percent) + "%")
    }
    lines.push("Doing now: " + parts.join(" · "))
  }
  return lines.join("\n")
}

/** Third meta line: progress percentage when known, plus attempt count on retries. */
const thirdLine = (node: LayoutNode): string => {
  const parts: string[] = []
  const percent = progressPercent(node)
  if (percent !== undefined) parts.push(percent + "%")
  if ((node.task.attempt ?? 0) > 1) parts.push("attempt " + node.task.attempt)
  return parts.join(" · ")
}

const hasThirdLine = (node: LayoutNode): boolean => progressPercent(node) !== undefined || (node.task.attempt ?? 0) > 1

const nodeMap = (nodes: readonly LayoutNode[]): Map<string, LayoutNode> =>
  new Map(nodes.map((node) => [node.id, node]))

const edgePath = (from: LayoutNode, to: LayoutNode): string => {
  const x1 = from.x + from.width
  const y1 = from.y + from.height / 2
  const x2 = to.x
  const y2 = to.y + to.height / 2
  const bend = Math.max(28, Math.abs(x2 - x1) / 2)
  return "M " + x1 + " " + y1 + " C " + (x1 + bend) + " " + y1 + ", " + (x2 - bend) + " " + y2 + ", " + x2 + " " + y2
}

const sameRankNeighbour = (nodes: readonly LayoutNode[], current: LayoutNode, direction: -1 | 1): LayoutNode | undefined => {
  const rank = nodes.filter((node) => node.rank === current.rank)
  const index = rank.findIndex((node) => node.id === current.id)
  return index >= 0 ? rank[index + direction] : undefined
}

const rankNeighbour = (nodes: readonly LayoutNode[], current: LayoutNode, direction: -1 | 1): LayoutNode | undefined => {
  const ranks = [...new Set(nodes.map((node) => node.rank))].sort((left, right) => left - right)
  const rankIndex = ranks.indexOf(current.rank)
  const nextRank = ranks[rankIndex + direction]
  if (nextRank === undefined) return undefined
  const candidates = nodes.filter((node) => node.rank === nextRank)
  return candidates.sort((left, right) => Math.abs(left.row - current.row) - Math.abs(right.row - current.row) || left.row - right.row)[0]
}

export function Graph(props: GraphProps) {
  const layout = createMemo(() => computeLayout(props.tasks))
  const nodeLookup = createMemo(() => nodeMap(layout().nodes))
  const critical = createMemo(() => new Set(props.criticalPath))
  const [filter, setFilter] = createSignal<Filter>("all")
  const [criticalOnly, setCriticalOnly] = createSignal(false)
  const [zoom, setZoom] = createSignal(1)
  const [focusID, setFocusID] = createSignal("")
  let canvas: HTMLDivElement | undefined
  const refs = new Map<string, SVGGElement>()

  const visibleNodes = createMemo(() => {
    const all = layout().nodes
    const filtered =
      filter() === "live"
        ? all.filter((node) => node.status === "running" || node.status === "ready" || node.status === "waiting_lead")
        : filter() === "attention"
          ? all.filter((node) => node.status === "waiting_lead" || node.status === "failed")
          : all
    if (criticalOnly() && critical().size > 0) return filtered.filter((node) => critical().has(node.id))
    return filtered
  })

  const visibleIDs = createMemo(() => new Set(visibleNodes().map((node) => node.id)))
  const visibleEdges = createMemo(() =>
    layout().edges.filter((edge) => visibleIDs().has(edge.from) && visibleIDs().has(edge.to)),
  )

  const focus = (id: string) => {
    if (!visibleIDs().has(id)) return
    setFocusID(id)
    queueMicrotask(() => refs.get(id)?.focus())
  }

  const fit = () => {
    const element = canvas
    const value = layout()
    if (!element || !value.width || !value.height) return
    const width = Math.max(1, element.clientWidth - 18)
    const height = Math.max(1, element.clientHeight - 18)
    const next = Math.max(FIT_MIN_ZOOM, Math.min(1, Math.min(width / value.width, height / value.height)))
    setZoom(Math.round(next * 100) / 100)
    element.scrollLeft = 0
    element.scrollTop = 0
  }

  let lastBoard = ""
  const fitterReset = () => {
    if (lastBoard === props.boardID) return
    lastBoard = props.boardID
    fitterResetZoom()
  }

  const fitterResetZoom = () => {
    setZoom(1)
    setFilter("all")
    setCriticalOnly(false)
  }

  createEffect(() => {
    props.boardID
    fitterReset()
    queueMicrotask(() => {
      if (!layout().nodes.length) return
      if (canvas && (canvas.clientWidth < layout().width || canvas.clientHeight < layout().height)) fit()
    })
  })

  let handledFocus = ""
  createEffect(() => {
    const nodes = visibleNodes()
    const wanted = props.focusTaskID
    if (!wanted) handledFocus = ""
    if (wanted && wanted !== handledFocus) {
      handledFocus = wanted
      if (nodes.some((node) => node.id === wanted)) {
        setFocusID(wanted)
        queueMicrotask(() => refs.get(wanted)?.focus())
        return
      }
      if (layout().nodes.some((node) => node.id === wanted)) {
        setFilter("all")
        setCriticalOnly(false)
        setFocusID(wanted)
        queueMicrotask(() => refs.get(wanted)?.focus())
        return
      }
    }
    if (!nodes.some((node) => node.id === focusID())) {
      setFocusID(nodes[0]?.id ?? "")
    }
  })

  const move = (current: LayoutNode, key: string) => {
    const nodes = visibleNodes()
    const index = nodes.findIndex((node) => node.id === current.id)
    let target: LayoutNode | undefined
    if (key === "ArrowRight") target = rankNeighbour(nodes, current, 1)
    else if (key === "ArrowLeft") target = rankNeighbour(nodes, current, -1)
    else if (key === "ArrowDown") target = sameRankNeighbour(nodes, current, 1) ?? nodes[index + 1]
    else if (key === "ArrowUp") target = sameRankNeighbour(nodes, current, -1) ?? nodes[index - 1]
    else if (key === "Home") target = nodes[0]
    else if (key === "End") target = nodes[nodes.length - 1]
    if (!target) return
    focus(target.id)
  }

  const onNodeKeyDown = (event: KeyboardEvent, node: LayoutNode) => {
    if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault()
      props.onSelect(node.id)
      return
    }
    if (["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      event.preventDefault()
      move(node, event.key)
    }
  }

  const zoomBy = (delta: number) => {
    setZoom((value) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round((value + delta) * 100) / 100)))
  }

  const selected = () => props.selectedTaskID ?? ""

  return (
    <section class="akb-graph" aria-label="Delegation graph">
      <div class="akb-graph-toolbar" role="toolbar" aria-label="Graph controls">
        <button class="akb-btn akb-btn--ghost" type="button" onClick={fit} title="Fit graph">
          Fit
        </button>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          data-icon
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => zoomBy(-0.1)}
        >
          −
        </button>
        <span class="akb-badge" aria-label={"Zoom " + Math.round(zoom() * 100) + " percent"}>
          {Math.round(zoom() * 100)}%
        </span>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          data-icon
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => zoomBy(0.1)}
        >
          +
        </button>
        <span class="akb-badge">{props.criticalPath.length ? "critical path " + props.criticalPath.length : "critical path —"}</span>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          aria-pressed={criticalOnly()}
          disabled={props.criticalPath.length === 0}
          title={props.criticalPath.length === 0 ? "No critical path yet" : "Show only the critical path"}
          onClick={() => setCriticalOnly((value) => !value)}
        >
          Critical
        </button>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          aria-pressed={filter() === "all"}
          onClick={() => setFilter("all")}
        >
          All
        </button>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          aria-pressed={filter() === "live"}
          onClick={() => setFilter("live")}
        >
          Live
        </button>
        <button
          class="akb-btn akb-btn--ghost"
          type="button"
          aria-pressed={filter() === "attention"}
          onClick={() => setFilter("attention")}
        >
          Attention
        </button>
        <span class="akb-badge">{visibleNodes().length + " / " + layout().nodes.length}</span>
      </div>

      <div class="akb-graph-canvas akb-scroll" ref={canvas}>
        <Show
          when={layout().nodes.length > 0}
          fallback={
            <div class="akb-empty" style={{ margin: "16px" }}>
              No tasks delegated yet.
            </div>
          }
        >
          <Show
            when={visibleNodes().length > 0}
            fallback={
              <div class="akb-empty" style={{ margin: "16px" }}>
                No tasks match this filter.
              </div>
            }
          >
          <svg
            viewBox={"0 0 " + layout().width + " " + layout().height}
            style={{ width: layout().width * zoom() + "px", height: layout().height * zoom() + "px" }}
            role="group"
            aria-label="Delegation graph"
            preserveAspectRatio="xMidYMid meet"
          >
            <g aria-hidden="true">
              <For each={visibleEdges()}>
                {(edge) => {
                  const from = nodeLookup().get(edge.from)
                  const to = nodeLookup().get(edge.to)
                  if (!from || !to) return null
                  return <path class={edge.active ? "akb-edge akb-edge--active" : "akb-edge"} d={edgePath(from, to)} />
                }}
              </For>
            </g>

            <For each={visibleNodes()}>
              {(node) => (
                <g
                  ref={(element) => refs.set(node.id, element)}
                  class={"akb-node akb-node--" + node.status + (node.task.agent === "lead" ? " akb-node--lead" : "")}
                  transform={"translate(" + node.x + " " + node.y + ")"}
                  role="button"
                  tabindex={focusID() === node.id ? 0 : -1}
                  aria-label={node.id + " " + node.title + ", " + node.status}
                  aria-current={selected() === node.id ? "true" : undefined}
                  data-task-id={node.id}
                  onClick={() => props.onSelect(node.id)}
                  onKeyDown={(event) => onNodeKeyDown(event, node)}
                >
                  <title>{nodeTooltip(node)}</title>
                  <rect width={node.width} height={node.height} rx="8" />
                  <text class="akb-node-title" x="10" y="23">
                    {clipTitle(node.title)}
                  </text>
                  <text class="akb-node-meta" x="10" y="42">
                    {node.id + " · " + node.status + " · " + agentLabel(node)}
                  </text>
                  <Show when={hasThirdLine(node)}>
                    <text class="akb-node-meta" x="10" y="56">
                      {thirdLine(node)}
                    </text>
                  </Show>
                </g>
              )}
            </For>
          </svg>
          </Show>
        </Show>
      </div>
    </section>
  )
}
