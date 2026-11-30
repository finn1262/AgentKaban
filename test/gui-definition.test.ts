import { describe, expect, it } from "vitest"
import { STATUSES } from "../src/core/types"
import { definition } from "../src/gui/definition"

const REQUIRED_KEYS = [
  "panel.title",
  "title",
  "command.open",
  "command.halt",
  "command.settings",
  "command.category",
  ...STATUSES.map((status) => "status." + status),
  "board.list",
  "board.empty",
  "board.noBoards",
  "board.select",
  "board.refresh",
  "board.halt",
  "board.resume",
  "board.preset",
  "board.running",
  "board.waiting",
  "board.pending",
  "board.done",
  "board.failed",
  "board.cancelled",
  "board.budget",
  "board.events",
  "board.dependencies",
  "board.result",
  "board.verification",
  "board.assumptions",
  "board.followups",
  "board.lease",
  "board.attempt",
  "board.agent",
  "board.description",
  "board.progress",
  "board.isolation",
  "board.criticalPath",
  "board.copy",
  "board.copied",
  "board.openSession",
  "task.answer",
  "task.retry",
  "task.cancel",
  "task.message",
  "task.close",
  "task.recommended",
  "task.question",
  "task.blocker",
  "task.changes",
  "task.artifacts",
  "task.log",
  "task.digest",
  "task.noResult",
  "task.noQuestion",
  "settings.title",
  "settings.description",
  "settings.preset",
  "settings.presetDescription",
  "settings.debounce",
  "settings.concurrency",
  "settings.saved",
  "toast.error",
  "toast.saved",
  "toast.halted",
  "toast.resumed",
  "event.empty",
  "event.filter",
]

describe("gui definition", () => {
  it("declares global selected, follow and compose stores", () => {
    const stores = definition.stores
    if (!stores) throw new Error("definition declares no stores")
    expect(stores.selected.scope).toBe("global")
    expect(stores.selected.initial).toEqual({ boardID: "" })
    expect(stores.follow.scope).toBe("global")
    expect(stores.follow.initial).toEqual({ enabled: true })
    expect(stores.compose.scope).toBe("global")
    expect(stores.compose.initial).toEqual({ request: 0, boardID: "", taskID: "" })
  })

  it("exposes exactly the contract i18n keys, all with copy", () => {
    const messages = definition.i18n?.en ?? {}
    expect(Object.keys(messages).sort()).toEqual([...REQUIRED_KEYS].sort())
    for (const key of REQUIRED_KEYS) expect(messages[key].trim().length).toBeGreaterThan(0)
  })

  it("has one status label per status", () => {
    const messages = definition.i18n?.en ?? {}
    expect(STATUSES).toHaveLength(7)
    for (const status of STATUSES) expect(messages["status." + status]).toBeTruthy()
  })

  it("uses lead session, worker and delegation language", () => {
    const copy = Object.values(definition.i18n?.en ?? {}).join(" ")
    expect(copy).toMatch(/lead session/i)
    expect(copy).toMatch(/worker/i)
    expect(copy).toMatch(/delegat/i)
    expect(copy).not.toMatch(/planner|inbox|review queue|review-queue|triage/i)
  })

  it("ships a compact 24x24 currentColor kanban icon", () => {
    const svg = definition.icons?.kanban ?? ""
    expect(svg.trim().startsWith("<svg")).toBe(true)
    expect(svg).toContain('width="24"')
    expect(svg).toContain('height="24"')
    expect(svg).toContain('viewBox="0 0 24 24"')
    expect(svg).toContain('stroke="currentColor"')
    expect(svg).toContain('fill="none"')
    expect(svg.match(/<circle/g)).toHaveLength(1)
    expect(svg.match(/<rect/g)).toHaveLength(3)
    expect(svg.match(/<path/g)).toHaveLength(1)
    expect(svg).not.toMatch(/#[0-9a-f]{3,8}/i)
    expect(svg).not.toContain("<text")
    expect(new TextEncoder().encode(svg).length).toBeLessThan(1024)
  })
})
