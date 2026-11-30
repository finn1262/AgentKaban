import { describe, expect, it } from "vitest"
import { computeLayout, type LayoutTask } from "../src/gui/layout"

const task = (
  id: string,
  depends_on: string[] = [],
  status: LayoutTask["status"] = "pending",
  priority: LayoutTask["priority"] = 2,
  created_at = 1,
): LayoutTask => ({
  id,
  title: "Task " + id,
  status,
  priority,
  depends_on,
  created_at,
})

const at = (layout: ReturnType<typeof computeLayout>, id: string) => {
  const node = layout.nodes.find((value) => value.id === id)
  if (!node) throw new Error("missing node " + id)
  return node
}

describe("computeLayout", () => {
  it("ranks a dependency chain by longest path and positions ranks left to right", () => {
    const layout = computeLayout([task("C", ["B"]), task("A"), task("B", ["A"])])
    expect(at(layout, "A").rank).toBe(0)
    expect(at(layout, "B").rank).toBe(1)
    expect(at(layout, "C").rank).toBe(2)
    expect(at(layout, "A").x).toBeLessThan(at(layout, "B").x)
    expect(at(layout, "B").x).toBeLessThan(at(layout, "C").x)
    expect(at(layout, "A").y).toBe(at(layout, "B").y)
    expect(layout.ranks).toEqual([["A"], ["B"], ["C"]])
  })

  it("uses the longest dependency chain, not the shortest", () => {
    const layout = computeLayout([task("A"), task("B", ["A"]), task("C", ["A", "B"])])
    expect(at(layout, "C").rank).toBe(2)
  })

  it("places isolates in the first rank, one row each", () => {
    const layout = computeLayout([task("I2"), task("I1")])
    expect(at(layout, "I1").rank).toBe(0)
    expect(at(layout, "I2").rank).toBe(0)
    expect(at(layout, "I1").x).toBe(at(layout, "I2").x)
    expect(at(layout, "I1").y).not.toBe(at(layout, "I2").y)
    expect(layout.ranks[0]).toEqual(["I1", "I2"])
  })

  it("survives dependency cycles with finite ranks and nodes", () => {
    const layout = computeLayout([task("A", ["B"]), task("B", ["A"])])
    expect(layout.nodes).toHaveLength(2)
    for (const node of layout.nodes) {
      expect(Number.isInteger(node.rank)).toBe(true)
      expect(node.rank).toBeGreaterThanOrEqual(0)
      expect(node.rank).toBeLessThan(10)
    }
    expect(layout.edges.map((edge) => edge.id).sort()).toEqual(["A->B", "B->A"])
  })

  it("ignores missing dependencies and self dependencies", () => {
    const layout = computeLayout([task("A", ["missing", "A"])])
    expect(at(layout, "A").rank).toBe(0)
    expect(layout.edges).toEqual([])
  })

  it("deduplicates ids, keeping the first task in deterministic order", () => {
    const layout = computeLayout([task("A"), { ...task("A"), title: "second" }])
    expect(layout.nodes).toHaveLength(1)
    expect(layout.nodes[0].title).toBe("Task A")
  })

  it("carries agent, progress and description through a deterministic layout", () => {
    const progress = { summary: "running tests", step: "vitest", percent: 42, updated_at: 5 }
    const value = { ...task("A"), agent: "general", description: "Fix the flaky test", progress }
    const layout = computeLayout([value])
    const node = at(layout, "A")
    expect(node.agent).toBe("general")
    expect(node.progress).toEqual(progress)
    expect(node.task.description).toBe("Fix the flaky test")
    expect(node.task.agent).toBe("general")
    expect(computeLayout([value]).nodes).toEqual(layout.nodes)
    expect(computeLayout([value, task("B")]).nodes.find((n) => n.id === "A")?.progress).toEqual(progress)
  })

  it("defaults agent to empty string and progress to undefined when absent", () => {
    const node = at(computeLayout([task("A")]), "A")
    expect(node.agent).toBe("")
    expect(node.progress).toBeUndefined()
  })

  it("is deterministic for shuffled input", () => {
    const tasks = [task("C", ["B"]), task("A"), task("B", ["A"]), task("D", ["A"], "ready", 0)]
    const first = computeLayout(tasks)
    const second = computeLayout([...tasks].reverse())
    expect(second.nodes).toEqual(first.nodes)
    expect(second.edges).toEqual(first.edges)
  })

  it("orders rows by priority, then creation time, then id", () => {
    const layout = computeLayout([
      task("late", [], "pending", 2, 20),
      task("urgent", [], "pending", 0, 30),
      task("early", [], "pending", 2, 10),
    ])
    expect(layout.ranks[0]).toEqual(["urgent", "early", "late"])
  })

  it("emits an edge per existing dependency with source and target", () => {
    const layout = computeLayout([task("A"), task("B"), task("C", ["A", "B"])])
    expect(layout.edges).toEqual([
      { id: "A->C", from: "A", to: "C", active: false },
      { id: "B->C", from: "B", to: "C", active: false },
    ])
  })

  it("marks active edges when flow is live", () => {
    const layout = computeLayout([task("A", [], "done"), task("B", ["A"], "ready"), task("C", ["A"], "pending")])
    const edges = new Map(layout.edges.map((edge) => [edge.id, edge]))
    expect(edges.get("A->B")?.active).toBe(true)
    expect(edges.get("A->C")?.active).toBe(false)
  })

  it("sizes the canvas from ranks and rows and accepts custom metrics", () => {
    const layout = computeLayout([task("A"), task("B"), task("C", ["A"])], {
      nodeWidth: 100,
      nodeHeight: 40,
      columnGap: 10,
      rowGap: 5,
      padding: 2,
    })
    expect(layout.width).toBe(2 * 2 + 2 * 100 + 10)
    expect(layout.height).toBe(2 * 2 + 2 * 40 + 5)
  })

  it("returns an empty layout for no tasks", () => {
    const layout = computeLayout([])
    expect(layout.nodes).toEqual([])
    expect(layout.edges).toEqual([])
    expect(layout.ranks).toEqual([])
    expect(layout.width).toBe(0)
    expect(layout.height).toBe(0)
  })
})
