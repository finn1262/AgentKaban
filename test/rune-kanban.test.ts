import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const kanbanPath = join(root, "rune", "kanban.luau")
const kanban = readFileSync(kanbanPath, "utf8")
const view = readFileSync(join(root, "rune", "view.luau"), "utf8")
const init = readFileSync(join(root, "rune", "init.luau"), "utf8")
const docs = readFileSync(join(root, "docs", "agentkaban", "rune-ui.md"), "utf8")

const occurrences = (source: string, needle: string) => source.split(needle).length - 1

describe("AgentKaban all-sessions kanban", () => {
  it("ships a self-contained kanban module with kanban.render", () => {
    expect(existsSync(kanbanPath)).toBe(true)
    expect(kanban.length).toBeGreaterThan(10_000)
    expect(kanban).toContain("--!strict")
    expect(kanban).toContain('require("@opencode/ui")')
    expect(kanban).not.toContain('require("@self/view")')
    expect(kanban).toMatch(/function kanban\.render\(env: any, v: View, props: PanelProps\): UiNode/)
    expect(kanban.trimEnd().endsWith("return kanban")).toBe(true)
  })

  it("reads the aggregate env callbacks and never talks to the RPC directly", () => {
    for (const callback of ["boards", "allDetails", "allFailures", "openBoard", "openTask"]) {
      expect(kanban).toContain("env." + callback)
    }
    expect(kanban).not.toContain("api.")
    expect(kanban).not.toContain("RpcAsync")
  })

  it("renders the five lanes in contract order with their status sets", () => {
    const laneKeys = [
      "column-waiting_lead",
      "column-running",
      "column-queued",
      "column-done",
      "column-failed",
    ]
    const positions = laneKeys.map((key) => kanban.indexOf('key = "' + key + '"'))
    expect(positions.every((position) => position >= 0)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)

    const lanes = [
      ["Needs you", "waiting on you", "status-warning"],
      ["Running", "in flight", "accent"],
      ["Queued", "ready to start", "status-info"],
      ["Done", "shipped", "status-success"],
      ["Failed", "needs attention", "status-danger"],
    ]
    for (const [label, hint, tone] of lanes) {
      expect(kanban).toContain('label = "' + label + '"')
      expect(kanban).toContain('hint = "' + hint + '"')
      expect(kanban).toContain('tone = "' + tone + '"')
    }

    expect(kanban).toMatch(/statuses = \{ waiting_lead = true \}/)
    expect(kanban).toMatch(/statuses = \{ running = true \}/)
    expect(kanban).toMatch(/statuses = \{ ready = true, pending = true \}/)
    expect(kanban).toMatch(/statuses = \{ done = true \}/)
    expect(kanban).toMatch(/statuses = \{ failed = true, cancelled = true \}/)
  })

  it("uses fixed 300pt lanes with a 312pt minimum on wide panels", () => {
    expect(kanban).toMatch(/WIDE_MIN_WIDTH = 760/)
    expect(kanban).toMatch(/LANE_WIDTH = 300/)
    expect(kanban).toMatch(/LANE_MIN_WIDTH = 312/)
    expect(kanban).toMatch(/wide = props\.placement ~= "mobile" and width >= WIDE_MIN_WIDTH/)

    expect(kanban).toMatch(/key = "kanban-lanes"[\s\S]{0,220}?grow = 1[\s\S]{0,80}?minH = 0[\s\S]{0,200}?scrollX = true[\s\S]{0,80}?wrap = false/)
    expect(kanban).toMatch(/w = if wide then LANE_WIDTH else "full"/)
    expect(kanban).toMatch(/shrink = if wide then false else true/)
    expect(kanban).toMatch(/h = if wide then "full" else nil/)
    expect(kanban).toMatch(/grow = if wide then 1 else nil/)
    expect(kanban).toMatch(/scrollY = wide/)
  })

  it("stacks the lanes in one page scroller on narrow panels", () => {
    const wideStart = kanban.indexOf('key = "kanban-lanes"')
    const narrowStart = kanban.indexOf('key = "kanban-lanes"', wideStart + 1)
    expect(wideStart).toBeGreaterThan(-1)
    expect(narrowStart).toBeGreaterThan(wideStart)
    const narrow = kanban.slice(narrowStart)
    expect(narrow).toContain('key = "kanban-lanes"')
    expect(narrow).toContain('w = "full"')
    expect(narrow).toContain("gap = 12")
    expect(narrow).not.toContain("scrollX = true")
    expect(narrow.indexOf("scrollY = true")).toBeGreaterThan(narrow.indexOf('key = "kanban-lanes"'))
  })

  it("renders selectable cards that open a task in specific mode", () => {
    expect(kanban).toContain('role = "button"')
    expect(kanban).toContain("focusable = true")
    expect(kanban).toContain('hover = "surface-hover"')
    expect(kanban).toMatch(/radius = 6/)
    expect(kanban).toMatch(/pad = 10/)
    expect(kanban).toMatch(/key = "kanban-" \.\. boardID \.\. "-" \.\. taskID/)
    expect(kanban).toContain("env.openTask(boardID, taskID)")
  })

  it("keeps the card content: board chip, priority, risk, wrapped title, meta, reason, progress and footer", () => {
    expect(kanban).toContain('ui.text("Sessions"')
    expect(kanban).toContain("boardChip(board)")
    expect(kanban).toContain("shortID(board.id)")
    expect(kanban).toContain('ui.badge({ text = "priority "')
    expect(kanban).toContain('"high risk"')
    expect(kanban).toContain('"@" .. agentName(agents, task.agent)')
    expect(kanban).toContain("statusWord(status)")
    expect(kanban).toContain('"attempt "')
    expect(kanban).toContain("task.waiting_reason")
    expect(kanban).toContain("clampPercent(progress.percent)")
    expect(kanban).toContain("progressBar(percent, 3)")
    expect(kanban).toContain('"after " .. joined')
    expect(kanban).toContain('"updated " .. relativeTime(updated)')

    const titleBlock = kanban.match(/ui\.text\(title, \{[\s\S]{0,400}?\}\)/)?.[0] ?? ""
    expect(titleBlock).toContain("wrap = true")
    expect(titleBlock).not.toContain("truncate = true")
  })

  it("sorts by priority, created_at and id and caps history at 40", () => {
    expect(kanban).toMatch(/local pa = tonumber\(a\.task\.priority\) or 0/)
    expect(kanban).toMatch(/local pb = tonumber\(b\.task\.priority\) or 0/)
    expect(kanban).toMatch(/if pa ~= pb then return pa < pb end/)
    expect(kanban).toMatch(/local ca = tonumber\(a\.task\.created_at\) or 0/)
    expect(kanban).toMatch(/local cb = tonumber\(b\.task\.created_at\) or 0/)
    expect(kanban).toMatch(/if ca ~= cb then return ca < cb end/)
    expect(kanban).toMatch(/HISTORY_LIMIT = 40/)
    expect(kanban).toContain("local first = count - HISTORY_LIMIT + 1")
    expect(kanban).toContain("for index = first, count do")
    expect(kanban).toContain('"+" .. tostring(more) .. " more in session boards"')
    expect(occurrences(kanban, "history = true")).toBe(2)
  })

  it("renders the sessions strip with one chip per live board", () => {
    expect(kanban).toContain('ui.text("Sessions"')
    expect(kanban).toContain('plural(#boards, "board")')
    expect(kanban).toContain('key = "session-chip-" .. boardID')
    expect(kanban).toContain("env.openBoard(boardID)")
    expect(kanban).toMatch(/wrap = narrow,[\s\S]{0,40}?scrollX = not narrow/)
    expect(kanban).toContain("sessionLabel(board)")
    expect(kanban).toMatch(/tostring\(running\) \.\. " running"/)
    expect(kanban).toMatch(/tostring\(waiting\) \.\. " waiting"/)
  })

  it("filters archived boards and reports partial failures without dropping data", () => {
    expect(kanban).toContain("isArchivedBoard")
    expect(kanban).toContain("archived += 1")
    expect(kanban).toMatch(/if not isArchivedBoard\(board\) then/)
    expect(kanban).toContain("envNumber(env.allFailures)")
    expect(kanban).toContain('"1 session board could not be read."')
    expect(kanban).toContain('tostring(count) .. " session boards could not be read."')
  })

  it("has empty states for no boards, archived-only folders and empty lanes", () => {
    expect(kanban).toContain('"No sessions on the board"')
    expect(kanban).toContain("All boards in this folder are archived. Unarchive a board to see it here.")
    expect(kanban).toContain("Start a lead session and delegate work with the kaban tools; its board will appear here.")
    expect(kanban).toContain('"Nothing here"')
    expect(kanban).toMatch(/if #allBoards == 0 then return emptyState\(0\) end/)
    expect(kanban).toMatch(/if #boards == 0 then return emptyState\(archived\) end/)
  })
})

describe("AgentKaban view mode integration", () => {
  it("requires kanban at the top and routes all mode to it", () => {
    expect(view).toMatch(/local kanban = require\("(?:@self|\.)\/kanban"\)/)
    const requireIndex = Math.max(
      view.indexOf('require("./kanban")'),
      view.indexOf('require("@self/kanban")'),
    )
    expect(requireIndex).toBeGreaterThan(-1)
    expect(requireIndex).toBeLessThan(view.indexOf("function view.render"))
    expect(view).toContain("kanban.render(env, v, props)")
    expect(view).toMatch(/elseif mode == "all" then[\s\S]{0,80}?body = allBody\(env, v, props\)/)
  })

  it("offers this session, all sessions and specific as real mode buttons", () => {
    expect(view).toMatch(/id = "session", label = "This session"/)
    expect(view).toMatch(/id = "all", label = "All sessions"/)
    expect(view).toMatch(/id = "specific", label = "Specific"/)
    expect(view).toContain('key = "mode-" .. id')
    expect(view).toMatch(/variant = if active then "primary" else "ghost"/)
    expect(view).toContain("env.setMode(id)")
    expect(view).toContain("local function currentMode(env: any): string")
    expect(view).toContain('return "session"')
  })

  it("flattens allDetails for aggregate counts and the status meter", () => {
    expect(view).toMatch(/local function allBoardTasks\(env: any\): \{ any \}/)
    expect(view).toContain("env.allDetails")
    expect(view).toMatch(/local function modeTasks\(env: any, mode: string\): \{ any \}/)
    expect(view).toMatch(/if mode == "all" then return allBoardTasks\(env\) end/)
    expect(view).toContain("local tasks = modeTasks(env, mode)")
    expect(view).toContain("statusMeter(tasks)")
  })

  it("shows board-specific controls only in session and specific modes", () => {
    expect(view).toContain("local board = if allMode then nil else env.selectedBoard()")
    expect(view).toMatch(/if board then[\s\S]{0,120}?table\.insert\(top, presetSelect/)
    expect(view).toMatch(/if board then[\s\S]{0,160}?text = if paused then "Resume" else "Halt"/)
    expect(view).toContain('text("All sessions"')
    expect(view).toContain('countBadge("sessions"')
  })

  it("renders the Session picker only in specific mode, even with one board", () => {
    const pickerStart = view.indexOf("local function boardPicker")
    const pickerEnd = view.indexOf("local function headerBoardName")
    expect(pickerStart).toBeGreaterThan(-1)
    expect(pickerEnd).toBeGreaterThan(pickerStart)
    const picker = view.slice(pickerStart, pickerEnd)
    expect(picker).toContain('if mode ~= "specific" then return nil end')
    expect(picker).toContain('label = "Session"')
    expect(picker).not.toMatch(/#boards\s*>\s*1/)
    expect(picker).toContain("env.selectBoard(event.value)")
  })

  it("has mode-aware empty states with a View all sessions path", () => {
    expect(view).toContain('"No board for this session"')
    expect(view).toContain('"No AgentKaban boards in this folder"')
    expect(view).toContain('"View all sessions"')
    expect(view).toContain('env.setMode("all")')
    expect(view).toContain("hasOtherBoards(env, props.sessionId)")
    expect(view).toContain("local function emptyBox(env: any, v: View, mode: string, props: PanelProps): UiNode")
  })

  it("keeps the all mode body free of detail actions", () => {
    const allStart = view.indexOf("local function allBody")
    const renderStart = view.indexOf("function view.render")
    expect(allStart).toBeGreaterThan(-1)
    expect(renderStart).toBeGreaterThan(allStart)
    const allBody = view.slice(allStart, renderStart)
    expect(allBody).toContain("kanban.render(env, v, props)")
    for (const action of ["Answer question", "Retry", "Cancel task", "Open worker session"]) {
      expect(allBody).not.toContain(action)
    }
  })
})

describe("AgentKaban mode state", () => {
  it("defaults to session mode and resets on folder or session changes", () => {
    expect(init).toContain('mode = "session" :: string')
    expect(init).toContain('allDetails = {} :: { any }')
    expect(init).toContain('allFailures = 0 :: number')

    const ensureStart = init.indexOf("local function ensure(props: PanelProps)")
    const ensureEnd = init.indexOf("-- Invalidate any in-flight refresh")
    expect(ensureStart).toBeGreaterThan(-1)
    expect(ensureEnd).toBeGreaterThan(ensureStart)
    expect(init.slice(ensureStart, ensureEnd)).toContain('state.mode = "session"')
  })

  it("exposes mode, allDetails, allFailures and the mode switching callbacks", () => {
    expect(init).toContain("mode = function() return state.mode end")
    expect(init).toContain("allDetails = function() return state.allDetails end")
    expect(init).toContain("allFailures = function() return state.allFailures end")
    expect(init).toContain("setMode = setMode,")
    expect(init).toContain("openBoard = openBoard,")
    expect(init).toContain("openTask = openTask,")
  })

  it("keeps session mode strict and only specific mode falls back", () => {
    const sessionStart = init.indexOf("local function chooseSessionBoard")
    const specificStart = init.indexOf("local function chooseSpecificBoard")
    expect(sessionStart).toBeGreaterThan(-1)
    expect(specificStart).toBeGreaterThan(sessionStart)
    const chooseSession = init.slice(sessionStart, specificStart)
    expect(chooseSession).toContain("local board = findBoard(list, sessionID)")
    expect(chooseSession).toContain("return if board then board.id else nil")
    expect(chooseSession).not.toContain("for _, board in ipairs(list)")

    const specificEnd = init.indexOf("local function pickTask")
    const chooseSpecific = init.slice(specificStart, specificEnd)
    expect(chooseSpecific).toContain("findBoard(list, state.specificBoardID)")
    expect(chooseSpecific).toContain("for _, board in ipairs(list) do")
    expect(chooseSpecific).toContain("if not isArchived(board) then return board.id end")
  })

  it("aggregates every live board in all mode and tracks failures", () => {
    expect(init).toContain("pcall(api.board, Server, board.id)")
    expect(init).toContain("failures += 1")
    expect(init).toContain("state.allDetails = details")
    expect(init).toContain("state.allFailures = failures")
    expect(init).toContain("state.detail = nil")
    expect(init).toMatch(/if live > 0 and #details == 0 then/)
    expect(init).toContain('All session boards failed to load')
    expect(init).toMatch(/if not isArchived\(board\) then[\s\S]{0,80}?live \+= 1/)
  })

  it("validates setMode, resets the view and refreshes without mutating board data", () => {
    const setModeStart = init.indexOf("local function setMode")
    const openBoardStart = init.indexOf("local function openBoard")
    expect(setModeStart).toBeGreaterThan(-1)
    expect(openBoardStart).toBeGreaterThan(setModeStart)
    const setMode = init.slice(setModeStart, openBoardStart)
    expect(setMode).toContain('if mode ~= "session" and mode ~= "all" and mode ~= "specific" then return end')
    expect(setMode).toContain("if state.mode == mode then return end")
    expect(setMode).toContain('if mode == "specific"')
    expect(setMode).toContain("resetView()")
    expect(setMode).toContain("refresh(true)")
    expect(setMode).toContain("changed:Fire()")
    expect(setMode).not.toContain("state.boards =")
    expect(setMode).not.toContain("state.detail = api")
  })

  it("opens a board or task in specific mode from chips and cards", () => {
    const openBoardStart = init.indexOf("local function openBoard")
    const openTaskStart = init.indexOf("local function openTask")
    const summaryStart = init.indexOf("local summaryLoading")
    expect(openBoardStart).toBeGreaterThan(-1)
    expect(openTaskStart).toBeGreaterThan(openBoardStart)
    expect(summaryStart).toBeGreaterThan(openTaskStart)

    const openBoard = init.slice(openBoardStart, openTaskStart)
    expect(openBoard).toContain('state.mode = "specific"')
    expect(openBoard).toContain("state.boardID = boardID")
    expect(openBoard).toContain("state.specificBoardID = boardID")
    expect(openBoard).toContain("state.selectedTask = nil")
    expect(openBoard).toContain("resetView()")
    expect(openBoard).toContain("refresh(true)")

    const openTask = init.slice(openTaskStart, summaryStart)
    expect(openTask).toContain('state.mode = "specific"')
    expect(openTask).toContain("state.boardID = boardID")
    expect(openTask).toContain("state.specificBoardID = boardID")
    expect(openTask).toContain("state.selectedTask = taskID")
    expect(openTask).toContain("resetView()")
    expect(openTask).toContain("refresh(true)")
  })

  it("keeps selectBoard in specific mode for the picker", () => {
    const selectStart = init.indexOf("selectBoard = function(id: string)")
    const selectTaskStart = init.indexOf("selectTask = function(id: string)")
    expect(selectStart).toBeGreaterThan(-1)
    expect(selectTaskStart).toBeGreaterThan(selectStart)
    const selectBoard = init.slice(selectStart, selectTaskStart)
    expect(selectBoard).toContain('state.mode = "specific"')
    expect(selectBoard).toContain("state.boardID = id")
    expect(selectBoard).toContain("state.specificBoardID = id")
    expect(selectBoard).toContain("refresh(true)")
  })
})

describe("AgentKaban rune-ui documentation", () => {
  it("documents the three view modes and their default behavior", () => {
    expect(docs).toContain("## View modes")
    expect(docs).toContain("### This session (default)")
    expect(docs).toContain("### All sessions")
    expect(docs).toContain("### Specific")
    expect(docs).toContain("This session")
    expect(docs).toContain("All sessions")
    expect(docs).toContain("Specific")
    expect(docs).toContain("No board for this session")
    expect(docs).toContain("View all sessions")
    expect(docs).toContain("never falls back")
  })

  it("documents the aggregate kanban lanes, cards, empty states and picker", () => {
    for (const lane of ["Needs you", "Running", "Queued", "Done", "Failed"]) {
      expect(docs).toContain(lane)
    }
    expect(docs).toContain("column-waiting_lead")
    expect(docs).toContain("column-running")
    expect(docs).toContain("column-queued")
    expect(docs).toContain("column-done")
    expect(docs).toContain("column-failed")
    expect(docs).toContain("40 cards")
    expect(docs).toContain("No sessions on the board")
    expect(docs).toContain("No AgentKaban boards in this folder")
    expect(docs).toContain("Session picker")
    expect(docs).toContain("This session and specific")
    expect(docs).toContain("[This|All|Specific]")
  })

  it("documents the all-sessions preview harness", () => {
    expect(docs).toContain("out/rune-panel-all.png")
    expect(docs).toContain("kanban-all")
    expect(docs).toContain("non-primary")
  })
})
