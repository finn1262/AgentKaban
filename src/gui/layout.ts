import type { Status, Task, TaskProgress } from "../core/types"

/** The subset of a task the layout needs; Task satisfies it. */
export type LayoutTask = Pick<Task, "id" | "title" | "status" | "priority" | "depends_on" | "created_at"> & {
  readonly lease?: Task["lease"]
  readonly attempt?: number
  /** Assigned worker agent id; rendered on the node as `@agent`. */
  readonly agent?: string
  /** Optional short task description, surfaced in the node tooltip. */
  readonly description?: string
  /** Latest live worker progress; rendered as percent and tooltip summary. */
  readonly progress?: TaskProgress
}

export interface LayoutOptions {
  readonly nodeWidth: number
  readonly nodeHeight: number
  readonly columnGap: number
  readonly rowGap: number
  readonly padding: number
}

export const LAYOUT_DEFAULTS: LayoutOptions = {
  nodeWidth: 184,
  nodeHeight: 66,
  columnGap: 58,
  rowGap: 20,
  padding: 28,
}

export interface LayoutNode {
  readonly id: string
  readonly title: string
  readonly status: Status
  readonly rank: number
  readonly row: number
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** Assigned worker agent id; empty when unknown. */
  readonly agent: string
  /** Latest live worker progress, when known. */
  readonly progress?: TaskProgress
  readonly task: LayoutTask
}

export interface LayoutEdge {
  readonly id: string
  readonly from: string
  readonly to: string
  /** The source is done/running and the target is ready/running, so the flow is live. */
  readonly active: boolean
}

export interface GraphLayout {
  readonly nodes: LayoutNode[]
  readonly edges: LayoutEdge[]
  /** Task ids grouped by dependency rank, in rendering order. */
  readonly ranks: string[][]
  readonly width: number
  readonly height: number
  readonly options: LayoutOptions
}

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

const compareTasks = (left: LayoutTask, right: LayoutTask): number =>
  left.priority - right.priority ||
  left.created_at - right.created_at ||
  compare(left.id, right.id)

const uniqueTasks = (tasks: readonly LayoutTask[]): LayoutTask[] => {
  const byID = new Map<string, LayoutTask>()
  for (const task of tasks) {
    if (!task || typeof task.id !== "string" || !task.id) continue
    if (!byID.has(task.id)) byID.set(task.id, task)
  }
  return [...byID.values()].sort(compareTasks)
}

const edgeIsActive = (from: LayoutTask, to: LayoutTask): boolean =>
  (from.status === "done" || from.status === "running") && (to.status === "ready" || to.status === "running")

/**
 * Deterministic, cycle-safe DAG layout. Ranks are longest dependency chains from a root.
 * Cycles use the traversal's visiting set as a cut, so every node receives a finite rank
 * regardless of how the input is ordered. Missing dependencies and self-dependencies are
 * ignored for ranking; self-edges are not rendered.
 */
export function computeLayout(
  tasks: readonly LayoutTask[],
  overrides: Partial<LayoutOptions> = {},
): GraphLayout {
  const options: LayoutOptions = { ...LAYOUT_DEFAULTS, ...overrides }
  const sorted = uniqueTasks(tasks)
  const byID = new Map(sorted.map((task) => [task.id, task]))
  const dependencies = new Map<string, string[]>()
  for (const task of sorted) {
    const deps = [...new Set((task.depends_on ?? []).filter((dep) => dep !== task.id && byID.has(dep)))].sort(compare)
    dependencies.set(task.id, deps)
  }

  const ranks = new Map<string, number>()
  const visiting = new Set<string>()
  const rankOf = (id: string): number => {
    const cached = ranks.get(id)
    if (cached !== undefined) return cached
    if (visiting.has(id)) return 0
    visiting.add(id)
    let rank = 0
    for (const dep of dependencies.get(id) ?? []) {
      // Back edges that close a cycle must not contribute to rank; otherwise a cycle's
      // rank grows with its length (and can overflow the finite-rank guarantee).
      if (visiting.has(dep)) continue
      rank = Math.max(rank, rankOf(dep) + 1)
    }
    visiting.delete(id)
    ranks.set(id, rank)
    return rank
  }
  for (const task of sorted) rankOf(task.id)

  const maxRank = sorted.reduce((max, task) => Math.max(max, ranks.get(task.id) ?? 0), 0)
  const groups: LayoutTask[][] = Array.from({ length: sorted.length ? maxRank + 1 : 0 }, () => [])
  for (const task of sorted) groups[ranks.get(task.id) ?? 0].push(task)
  for (const group of groups) group.sort(compareTasks)

  const nodes: LayoutNode[] = []
  const rankIDs: string[][] = []
  for (let rank = 0; rank < groups.length; rank += 1) {
    const group = groups[rank]
    const ids: string[] = []
    for (let row = 0; row < group.length; row += 1) {
      const task = group[row]
      ids.push(task.id)
      nodes.push({
        id: task.id,
        title: task.title,
        status: task.status,
        rank,
        row,
        x: options.padding + rank * (options.nodeWidth + options.columnGap),
        y: options.padding + row * (options.nodeHeight + options.rowGap),
        width: options.nodeWidth,
        height: options.nodeHeight,
        agent: task.agent ?? "",
        progress: task.progress,
        task,
      })
    }
    rankIDs.push(ids)
  }

  const edges: LayoutEdge[] = []
  for (const task of sorted) {
    for (const dep of dependencies.get(task.id) ?? []) {
      const from = byID.get(dep)
      if (!from) continue
      edges.push({
        id: dep + "->" + task.id,
        from: dep,
        to: task.id,
        active: edgeIsActive(from, task),
      })
    }
  }

  const columns = groups.length
  const rows = groups.reduce((max, group) => Math.max(max, group.length), 0)
  const width = columns
    ? options.padding * 2 + columns * options.nodeWidth + (columns - 1) * options.columnGap
    : 0
  const height = rows
    ? options.padding * 2 + rows * options.nodeHeight + (rows - 1) * options.rowGap
    : 0

  return { nodes, edges, ranks: rankIDs, width, height, options }
}
