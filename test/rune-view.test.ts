import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const view = readFileSync(join(root, "rune", "view.luau"), "utf8")
const init = readFileSync(join(root, "rune", "init.luau"), "utf8")
const kanban = readFileSync(join(root, "rune", "kanban.luau"), "utf8")
const docs = readFileSync(join(root, "docs", "agentkaban", "rune-ui.md"), "utf8")

describe("AgentKaban Rune panel layout", () => {
  it("is a substantial reworked panel", () => {
    expect(view.length).toBeGreaterThan(40_000)
  })

  it("uses a full-height body with a width-driven split", () => {
    expect(view).toContain('props.width')
    expect(view).toContain('props.placement')
    expect(view).toContain('h = "full"')
    expect(view).toContain('minH = 0')
    expect(view).toContain('w = 320')
    expect(view).toContain('splitBody')
    expect(view).toContain('stackedBody')
  })

  it("gives the task and detail panes independent scrolls", () => {
    const scrolls = view.split("scrollY = true").length - 1
    expect(scrolls).toBeGreaterThanOrEqual(2)
  })

  it("wraps task titles instead of truncating them", () => {
    expect(view).toContain('wrap = true')
    expect(view).toContain('tostring(task.title')
  })

  it("renders live progress from task.progress", () => {
    expect(view).toContain('taskProgress(task)')
    expect(view).toContain('progressBar')
    expect(view).toContain('clampPercent')
  })

  it("keeps the header controls and board picker", () => {
    expect(view).toContain('ui.select')
    expect(view).toContain('boardPicker')
    expect(view).toContain('preset')
    expect(view).toContain('Halt')
    expect(view).toContain('Resume')
    expect(view).toContain('Refresh')
  })

  it("keeps the detail actions", () => {
    expect(view).toContain('Retry')
    expect(view).toContain('Cancel task')
    expect(view).toContain('Open worker session')
  })

  it("keeps question, result and events in the detail", () => {
    expect(view).toContain('questionSection')
    expect(view).toContain('resultSection')
    expect(view).toContain('eventList')
  })

  it("documents the split layout and 760-point breakpoint", () => {
    expect(docs).toContain("760")
    expect(docs).toContain("scroll")
    expect(docs).toContain("320")
    expect(docs).toContain("Doing now")
  })

  it("keeps exactly one preset select and compact header badges", () => {
    expect(view).toContain("props.width")
    expect(view).toContain("props.placement")

    // The preset is a ui.select in row 1, and nowhere else. The old panel also
    // printed text("preset " .. board.preset), which must not come back.
    expect(view).toMatch(/ui\.select\(\{[\s\S]{0,300}?key\s*=\s*"preset"/)
    expect(view.match(/key\s*=\s*"preset"/g) ?? []).toHaveLength(1)
    expect(view.match(/env\.setPreset\(/g) ?? []).toHaveLength(1)
    expect(view).not.toMatch(/\btext\(\s*"preset\b/i)

    // Counts are compact badges, and the row keeps its board actions.
    expect(view).toMatch(/local function countBadge\(/)
    expect(view).toMatch(/countBadge\("tasks"/)
    expect(view).toMatch(/countBadge\("running"/)
    expect(view).toMatch(/text\s*=\s*if paused then "Resume" else "Halt"/)
    expect(view).toContain('"Refresh"')
    expect(view).toMatch(/HEADER_COUNTS_MIN_WIDTH\s*=\s*700/)
  })

  it("adds the three view modes and routes all sessions to the kanban body", () => {
    // The header selector is three real buttons, one per mode, with the active
    // button primary and the others ghost.
    expect(view).toMatch(/local kanban = require\("(?:@self|\.)\/kanban"\)/)
    expect(view).toMatch(/id = "session", label = "This session"/)
    expect(view).toMatch(/id = "all", label = "All sessions"/)
    expect(view).toMatch(/id = "specific", label = "Specific"/)
    expect(view).toContain('key = "mode-" .. id')
    expect(view).toMatch(/variant = if active then "primary" else "ghost"/)
    expect(view).toContain("env.setMode(id)")
    expect(view).toContain("kanban.render(env, v, props)")
    expect(view).toContain("local function allBoardTasks(env: any): { any }")
    expect(view).toContain("env.allDetails")
  })

  it("keeps board-specific header controls out of the all-sessions mode", () => {
    expect(view).toContain("local board = if allMode then nil else env.selectedBoard()")
    expect(view).toMatch(/if board then[\s\S]{0,120}?table\.insert\(top, presetSelect/)
    expect(view).toMatch(/if board then[\s\S]{0,160}?text = if paused then "Resume" else "Halt"/)
    expect(view).toContain('text("All sessions"')
    expect(view).toContain('countBadge("sessions"')
    expect(view).toMatch(/archivedBoards > 0 then[\s\S]{0,180}?"archived session"/)
  })

  it("renders the Session picker only in specific mode and keeps mode-aware empty states", () => {
    const pickerStart = view.indexOf("local function boardPicker")
    const pickerEnd = view.indexOf("local function headerBoardName")
    expect(pickerStart).toBeGreaterThan(-1)
    expect(pickerEnd).toBeGreaterThan(pickerStart)
    const picker = view.slice(pickerStart, pickerEnd)
    expect(picker).toContain('if mode ~= "specific" then return nil end')
    expect(picker).toContain('label = "Session"')
    expect(picker).not.toMatch(/#boards\s*>\s*1/)

    expect(view).toContain('"No board for this session"')
    expect(view).toContain('"No AgentKaban boards in this folder"')
    expect(view).toContain('"View all sessions"')
    expect(view).toContain('env.setMode("all")')
    expect(view).toContain("hasOtherBoards(env, props.sessionId)")
  })

  it("defaults init state to session mode and exposes the mode callbacks", () => {
    expect(init).toContain('mode = "session" :: string')
    expect(init).toContain('allDetails = {} :: { any }')
    expect(init).toContain('allFailures = 0 :: number')
    expect(init).toContain("mode = function() return state.mode end")
    expect(init).toContain("allDetails = function() return state.allDetails end")
    expect(init).toContain("allFailures = function() return state.allFailures end")
    expect(init).toContain("setMode = setMode,")
    expect(init).toContain("openBoard = openBoard,")
    expect(init).toContain("openTask = openTask,")
    expect(init).toContain("pcall(api.board, Server, board.id)")
    expect(init).toContain("failures += 1")
    expect(kanban).toContain("function kanban.render(env: any, v: View, props: PanelProps): UiNode")
  })

  it("documents view modes, the default session behavior and the aggregate board", () => {
    expect(docs).toContain("## View modes")
    expect(docs).toContain("### This session (default)")
    expect(docs).toContain("### All sessions")
    expect(docs).toContain("### Specific")
    expect(docs).toContain("This session")
    expect(docs).toContain("All sessions")
    expect(docs).toContain("Specific")
    expect(docs).toContain("No board for this session")
    expect(docs).toContain("View all sessions")
    expect(docs).toContain("No sessions on the board")
    expect(docs).toContain("Session picker")
    expect(docs).toContain("40 cards")
  })

  it("defines split and stacked bodies with independent pane scrolls", () => {
    expect(view).toMatch(/local function splitBody\(/)
    expect(view).toMatch(/local function stackedBody\(/)
    expect(view).toMatch(/SPLIT_MIN_WIDTH\s*=\s*760/)
    expect(view).toMatch(/TASK_PANE_WIDTH\s*=\s*320/)
    expect(view).toMatch(/props\.placement\s*~=\s*"mobile"\s+and\s+props\.width\s*>=\s*SPLIT_MIN_WIDTH/)

    const splitStart = view.indexOf("local function splitBody")
    const stackedStart = view.indexOf("local function stackedBody")
    const loadingStart = view.indexOf("local function loadingBox")
    expect(splitStart).toBeGreaterThan(-1)
    expect(stackedStart).toBeGreaterThan(splitStart)
    expect(loadingStart).toBeGreaterThan(stackedStart)

    const split = view.slice(splitStart, stackedStart)
    const stacked = view.slice(stackedStart, loadingStart)
    const occurrences = (source: string, needle: string) => source.split(needle).length - 1

    // Two independent pane scrolls in split mode, one page scroll when stacked.
    expect(occurrences(split, "scrollY = true")).toBeGreaterThanOrEqual(2)
    expect(occurrences(stacked, "scrollY = true")).toBeGreaterThanOrEqual(1)

    // Both split panes fill the body height and may shrink to nothing. Allow
    // whitespace and property-order variation inside each pane declaration.
    expect(split).toMatch(/key\s*=\s*"task-pane"[\s\S]{0,200}?w\s*=\s*320[\s\S]{0,200}?h\s*=\s*"full"[\s\S]{0,120}?minH\s*=\s*0/)
    expect(split).toMatch(/key\s*=\s*"detail-pane"[\s\S]{0,200}?h\s*=\s*"full"[\s\S]{0,120}?minH\s*=\s*0/)
  })

  it("groups the task list as Waiting for you, Running, Queued, Finished", () => {
    // The docs name the four attention groups; the view encodes their order in
    // STATUS_RANK and orderedTasks (an attention sort, not separate headings).
    const groupPositions = ["Waiting for you", "Running", "Queued", "Finished"].map((label) => docs.indexOf(label))
    expect(groupPositions.every((position, index) => position >= 0 && (index === 0 || position > groupPositions[index - 1]))).toBe(true)
    expect(view).toMatch(/STATUS_RANK\s*=\s*\{[\s\S]*?waiting_lead\s*=\s*1[\s\S]*?running\s*=\s*2[\s\S]*?ready\s*=\s*3[\s\S]*?pending\s*=\s*4[\s\S]*?failed\s*=\s*5[\s\S]*?done\s*=\s*6[\s\S]*?cancelled\s*=\s*7/)
    for (const label of ["Waiting for you", "Running", "Queued", "Finished"]) {
      expect(view).toContain('"' + label + '"')
    }
    expect(view).toMatch(/TASK_GROUPS\s*=\s*\{/)
    expect(view).toMatch(/local function statusRank\(/)
    expect(view).toMatch(/local function orderedTasks\(/)
    expect(view).toMatch(/table\.sort\(tasks, function/)
  })

  it("wraps titles and keeps task rows selectable and focusable", () => {
    const titleBlock = view.match(/ui\.text\(title,\s*\{[^}]*\}\)/)?.[0] ?? ""
    expect(titleBlock).toContain("wrap = true")
    expect(titleBlock).not.toContain("truncate = true")

    expect(view).toMatch(/key\s*=\s*"task-"\s*\.\.\s*tostring\(task\.id\)/)
    expect(view).toContain('role = "button"')
    expect(view).toContain("focusable = true")
    expect(view).toMatch(/fill\s*=\s*if selected then "surface-selected" else nil/)
    expect(view).toContain("onPress = v:Handler(function() env.selectTask(task.id) end)")
  })

  it("keeps attempt, risk, dependency and waiting metadata in task rows", () => {
    expect(view).toContain('ui.badge({ text = "attempt " .. tostring(task.attempt) })')
    expect(view).toContain('task.risk == "high"')
    expect(view).toContain("local deps = joinList(task.depends_on)")
    expect(view).toContain("task.waiting_reason")
    expect(view).toContain('"attention first"')
    expect(view).toContain('border = if selected then "border-strong" else nil')
    expect(view).toMatch(/local ca = tonumber\(a\.created_at\) or 0/)
    expect(view).toMatch(/local cb = tonumber\(b\.created_at\) or 0/)
  })

  it("renders a status meter and clamped grow-based progress bars", () => {
    expect(view).toMatch(/local function statusMeter\(tasks: \{ any \}\): UiNode/)
    expect(view).toMatch(/local function progressBar\(/)
    expect(view).toMatch(/local function clampPercent\(/)
    expect(view).toMatch(/if n < 0 then n = 0 end/)
    expect(view).toMatch(/if n > 100 then n = 100 end/)

    const meter = view.slice(view.indexOf("local function statusMeter"), view.indexOf("-- A thin progress bar"))
    expect(meter).toMatch(/h\s*=\s*4/)
    for (const status of ["waiting_lead", "running", "failed", "done"]) {
      expect(meter).toContain('"' + status + '"')
    }

    const bar = view.slice(view.indexOf("local function progressBar"), view.indexOf("local function presetSelect"))
    expect(bar).toMatch(/clampPercent\(percent\)/)
    expect(bar).toMatch(/grow\s*=\s*value/)
    expect(bar).toMatch(/grow\s*=\s*rest/)
    expect(bar).toMatch(/h\s*=\s*"full"/)
    expect(view).toMatch(/progressBar\(percent, 3\)/)
    expect(view).toContain("taskProgress(task)")
  })

  it("places the detail action row before the Doing now progress section", () => {
    const paneStart = view.indexOf("local function detailPane(")
    const splitStart = view.indexOf("local function splitBody")
    expect(paneStart).toBeGreaterThan(-1)
    expect(splitStart).toBeGreaterThan(paneStart)

    const pane = view.slice(paneStart, splitStart)
    expect(pane.indexOf("detailHeader(")).toBeGreaterThan(-1)
    expect(pane.indexOf("progressSection(")).toBeGreaterThan(-1)
    expect(pane.indexOf("detailHeader(")).toBeLessThan(pane.indexOf("progressSection("))
    for (const section of [
      "questionSection",
      "resultSection",
      "eventList",
      "descriptionSection",
      "goalSection",
      "agentSection",
      "executionSection",
    ]) {
      expect(pane).toContain(section)
    }

    const header = view.slice(view.indexOf("local function detailHeader("), view.indexOf("local function progressSection("))
    expect(header).toContain("detailActions(")
    expect(header).toMatch(/if actions then table\.insert\(children, actions\) end/)

    for (const action of ["Answer question", "Retry", "Cancel task", "Open worker session"]) {
      expect(view).toContain(action)
    }
    expect(view).toContain('sectionLabel("Doing now"')
  })

  it("documents the 320px list, grouped order, top actions and preview harness", () => {
    expect(docs).toMatch(/320px\s+(?:task\s+)?list/i)
    expect(docs).toMatch(/independently scrolling|each pane owns its own scroll/i)
    expect(docs).toMatch(/grouped task list/i)
    expect(docs).toMatch(/progress bar/i)
    expect(docs).toMatch(/top action row/i)
    expect(docs).toContain("scripts/preview-rune-panel.mjs")
    for (const label of ["Waiting for you", "Running", "Queued", "Finished"]) {
      expect(docs).toContain(label)
    }
  })
})