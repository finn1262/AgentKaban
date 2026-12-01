--!strict
-- AgentKaban on OpenCode (Rune): the board panel.
--
-- Layout contract:
--   * a compact two-row header (brand/status/actions, then board/picker/counts)
--     with a thin status meter and a divider;
--   * a full-height body with two independently scrolling panes on wide
--     placements (320 point task pane plus growing detail pane); and
--   * a single scrolling column below 760 points and on mobile.
--
-- The panel never writes the board: it only reads the server snapshot and
-- forwards the same actions the Electron surface sends (answer, retry, cancel,
-- halt, resume, preset, refresh, open worker). Every field that the previous
-- panel showed is still rendered; the detail order now puts the actions and
-- the live state first, and the long brief text later.

local ui = require("@opencode/ui")
local kanban = require("./kanban")

local view = {}

local TASK_PANE_WIDTH = 320
local SPLIT_MIN_WIDTH = 760
local HEADER_COUNTS_MIN_WIDTH = 700
local EVENT_LIMIT = 8
local MAX_HEADER_PAUSED = 180

local STATUS_LABEL = {
    pending = "Pending",
    ready = "Ready",
    running = "Running",
    waiting_lead = "Waiting for lead",
    done = "Done",
    failed = "Failed",
    cancelled = "Cancelled",
}

-- The short word used in the compact task-list meta line. Status words are
-- always paired with a colour so the list stays readable in monochrome.
local STATUS_WORD = {
    pending = "pending",
    ready = "ready",
    running = "running",
    waiting_lead = "waiting",
    done = "done",
    failed = "failed",
    cancelled = "cancelled",
}

local STATUS_TONE = {
    ready = "accent",
    running = "accent",
    waiting_lead = "warning",
    done = "success",
    failed = "danger",
    cancelled = "danger",
}

local STATUS_COLOR = {
    pending = "text-weaker",
    ready = "status-info",
    running = "accent",
    waiting_lead = "status-warning",
    done = "status-success",
    failed = "status-danger",
    cancelled = "text-weaker",
}

-- The left rail on a task row. It mirrors the kanban card rail so the two
-- lists read the same way, while cancelled and pending stay deliberately quiet.
local STATUS_ACCENT = {
    pending = "surface-4",
    ready = "status-info",
    running = "accent",
    waiting_lead = "status-warning",
    done = "status-success",
    failed = "status-danger",
    cancelled = "surface-4",
}

-- Attention order for the task list. A task that needs the lead comes first,
-- then work that is under way, then work that can start, then failures, then
-- the quiet history. Ties are broken by priority (ascending) and id.
local STATUS_RANK = {
    waiting_lead = 1,
    running = 2,
    ready = 3,
    pending = 4,
    failed = 5,
    done = 6,
    cancelled = 7,
}

local STATUS_METER_COLOR = {
    waiting_lead = "status-warning",
    running = "accent",
    queued = "status-info",
    failed = "status-danger",
    done = "status-success",
}

local BOARD_LABEL = {
    active = "Active",
    paused = "Paused",
    archived = "Archived",
}

local function statusLabel(status: string?): string
    if not status then return "Unknown" end
    return STATUS_LABEL[status] or status
end

local function statusWord(status: string?): string
    if not status then return "unknown" end
    return STATUS_WORD[status] or status
end

local function statusColor(status: string?): string
    if not status then return "text-weaker" end
    return STATUS_COLOR[status] or "text-weaker"
end

local function statusAccent(status: string?): string
    if not status then return "surface-4" end
    return STATUS_ACCENT[status] or "surface-4"
end

local function boardLabel(status: string?): string
    if not status then return "Unknown" end
    return BOARD_LABEL[status] or status
end

local function statusPill(status: string?): UiNode
    return ui.pill({
        text = statusLabel(status),
        tone = if status then STATUS_TONE[status] else nil,
    })
end

local function boardPill(status: string?): UiNode
    local tone = if status == "paused" then "warning" elseif status == "archived" then "danger" else nil
    return ui.pill({ text = boardLabel(status), tone = tone })
end

local function asString(value: any): string
    if value == nil then return "" end
    if type(value) == "string" then return value end
    if type(value) == "number" or type(value) == "boolean" then return tostring(value) end
    return ""
end

local function shortText(value: any, maxLen: number): string
    local s = asString(value)
    s = string.gsub(s, "%s+", " ")
    if #s > maxLen then return string.sub(s, 1, maxLen - 3) .. "..." end
    return s
end

local function oneLine(value: any): string
    local s = asString(value)
    return (string.gsub(s, "%s+", " "))
end

local function dirName(path: any): string
    local value = asString(path)
    local name = ""
    for part in string.gmatch(value, "[^\\/]+") do
        name = part
    end
    return name
end

local function shortID(id: any): string
    local value = asString(id)
    if #value <= 10 then return value end
    return string.sub(value, 1, 8)
end

local function clampPercent(value: any): number?
    local n = tonumber(value)
    if n == nil then return nil end
    if n ~= n then return nil end -- NaN
    if n < 0 then n = 0 end
    if n > 100 then n = 100 end
    return math.floor(n + 0.5)
end

local function plural(count: number, singular: string, pluralForm: string?): string
    if count == 1 then return tostring(count) .. " " .. singular end
    return tostring(count) .. " " .. (pluralForm or (singular .. "s"))
end

-- TaskProgress.updated_at is epoch milliseconds (accept seconds defensively).
local function formatTime(value: any): string
    local n = tonumber(value)
    if n == nil then return asString(value) end
    local seconds = n
    if math.abs(seconds) > 100000000000 then seconds = seconds / 1000 end
    local ok, out = pcall(function()
        return os.date("!%Y-%m-%d %H:%M:%S UTC", math.floor(seconds))
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return asString(value)
end

local function formatDuration(milliseconds: number): string
    if milliseconds ~= milliseconds or milliseconds < 0 then return "-" end
    local total = math.floor(milliseconds / 1000)
    if total < 60 then return tostring(total) .. "s" end
    local minutes = math.floor(total / 60)
    local seconds = total % 60
    if minutes < 60 then return tostring(minutes) .. "m " .. tostring(seconds) .. "s" end
    local hours = math.floor(minutes / 60)
    minutes = minutes % 60
    return tostring(hours) .. "h " .. tostring(minutes) .. "m"
end

local function modelLabel(model: any): string
    if type(model) ~= "table" then return "" end
    local provider = asString(model.providerID or model.provider)
    local id = asString(model.id or model.model)
    local variant = asString(model.variant)
    local base = ""
    if provider ~= "" and id ~= "" then
        base = provider .. "/" .. id
    elseif id ~= "" then
        base = id
    elseif provider ~= "" then
        base = provider
    end
    if variant ~= "" then base = base .. " . " .. variant end
    return base
end

-- The board RPC payload (BoardDetailView) carries an agents array; tasks only
-- carry the assigned agent id. Resolve display name / metadata from agents,
-- falling back to the raw task.agent value.
local function findAgent(agents: { any }, agentID: any): any?
    if type(agentID) ~= "string" or agentID == "" then return nil end
    for _, agent in ipairs(agents) do
        if type(agent) == "table" and agent.id == agentID then return agent end
    end
    return nil
end

local function agentName(agents: { any }, agentID: any, fallback: string?): string
    local agent = findAgent(agents, agentID)
    if agent ~= nil and type(agent.name) == "string" and agent.name ~= "" then return agent.name end
    if type(agentID) == "string" and agentID ~= "" then return agentID end
    return fallback or "worker"
end

local function boardAgents(env: any): { any }
    local agents = {}
    if type(env.agents) == "function" then
        local ok, list = pcall(env.agents)
        if ok and type(list) == "table" then
            for _, agent in ipairs(list) do
                if type(agent) == "table" then table.insert(agents, agent) end
            end
        end
    end
    local board = if type(env.selectedBoard) == "function" then env.selectedBoard() else nil
    if type(board) == "table" and type(board.agents) == "table" then
        for _, agent in ipairs(board.agents) do
            if type(agent) == "table" then
                local seen = false
                for _, existing in ipairs(agents) do
                    if existing.id == agent.id then
                        seen = true
                        break
                    end
                end
                if not seen then table.insert(agents, agent) end
            end
        end
    end
    return agents
end

-- Live progress (Task.progress): summary is always present; step, percent and
-- updated_at are optional. It is replaced, not appended, and cleared when a
-- new attempt starts.
local function taskProgress(task: any): any?
    local progress = task.progress
    if type(progress) ~= "table" then return nil end
    return progress
end

local function boardName(board: any): string
    if type(board) ~= "table" then return "Board" end
    if type(board.project) == "string" and board.project ~= "" then
        return board.project
    end
    local name = dirName(board.directory)
    if name ~= "" then return name end
    return shortID(board.id)
end

local function text(value: any, props: any?): UiNode
    return ui.text(tostring(value or ""), props)
end

local function isDimStatus(status: any): boolean
    return status == "done" or status == "cancelled"
end

local function statusRank(status: any): number
    local key = asString(status)
    return STATUS_RANK[key] or 99
end

-- Copy the task list and sort by attention: waiting_lead, running, ready,
-- pending, failed, done, cancelled; within a bucket priority ascending, then
-- id. The caller's array is never mutated.
local function orderedTasks(env: any): { any }
    local source = env.tasks()
    local tasks = {}
    for _, task in ipairs(source) do
        table.insert(tasks, task)
    end
    table.sort(tasks, function(a: any, b: any): boolean
        local ra = statusRank(a.status)
        local rb = statusRank(b.status)
        if ra ~= rb then return ra < rb end
        local pa = tonumber(a.priority) or 0
        local pb = tonumber(b.priority) or 0
        if pa ~= pb then return pa < pb end
        local ca = tonumber(a.created_at) or 0
        local cb = tonumber(b.created_at) or 0
        if ca ~= cb then return ca < cb end
        return asString(a.id) < asString(b.id)
    end)
    return tasks
end

local function countTasks(tasks: { any }): any
    local out = {
        tasks = #tasks,
        pending = 0,
        ready = 0,
        running = 0,
        waiting = 0,
        done = 0,
        failed = 0,
        cancelled = 0,
    }
    for _, task in ipairs(tasks) do
        local status = asString(task.status)
        if status == "waiting_lead" then
            out.waiting += 1
        elseif out[status] ~= nil then
            out[status] += 1
        end
    end
    return out
end

local function stringList(value: any): { string }
    local out = {}
    if type(value) ~= "table" then return out end
    for _, item in ipairs(value) do
        if type(item) == "string" and item ~= "" then
            table.insert(out, item)
        elseif type(item) == "number" then
            table.insert(out, tostring(item))
        end
    end
    return out
end

local function joinList(value: any): string
    local list = stringList(value)
    if #list == 0 then return "" end
    return table.concat(list, ", ")
end

local function sectionLabel(title: string, trailing: UiNode?): UiNode
    local children: { UiNode } = {
        text(title, { size = 11, weight = "semibold", color = "text-weaker", noWrap = true }),
    }
    table.insert(children, ui.box({ grow = 1, h = 1, minW = 8, fill = "border-weak" }))
    if trailing then table.insert(children, trailing) end
    return ui.row({ w = "full", align = "center", gap = 8 }, children)
end

local function infoRow(label: string, value: string, help: string?): UiNode
    local shown = if value ~= "" then value else "-"
    return ui.row({ w = "full", gap = 8, align = "start" }, {
        text(label, { size = 11, color = "text-weaker", noWrap = true, w = 88 }),
        ui.text(shown, {
            size = 12,
            color = "text-weak",
            wrap = true,
            grow = 1,
            shrink = true,
            minW = 0,
            selectable = true,
            help = if help ~= nil and help ~= "" then help else nil,
        }),
    })
end

local function metaDot(): UiNode
    return text(".", { size = 11, color = "text-weaker", noWrap = true })
end

local function countBadge(label: string, value: number, color: string?): UiNode
    return ui.row({
        align = "center",
        gap = 4,
        px = 6,
        py = 2,
        radius = 4,
        fill = "surface-1",
        hover = "surface-hover",
    }, {
        text(tostring(value), {
            size = 11,
            weight = "semibold",
            color = color or "text-strong",
            tabular = true,
            noWrap = true,
        }),
        text(label, { size = 10, color = "text-weaker", noWrap = true }),
    })
end

local function countBadges(tasks: { any }, board: any): UiNode
    local counts = countTasks(tasks)
    local running = if type(board) == "table" and type(board.running) == "number" then board.running else counts.running
    local waiting = if type(board) == "table" and type(board.waitingLead) == "number" then board.waitingLead else counts.waiting
    local done = if type(board) == "table" and type(board.done) == "number" then board.done else counts.done
    local failed = if type(board) == "table" and type(board.failed) == "number" then board.failed else counts.failed
    return ui.row({ gap = 4, align = "center", wrap = true }, {
        countBadge("tasks", counts.tasks, "text-strong"),
        countBadge("running", running, if running > 0 then "accent" else "text-weaker"),
        countBadge("waiting", waiting, if waiting > 0 then "status-warning" else "text-weaker"),
        countBadge("done", done, if done > 0 then "status-success" else "text-weaker"),
        countBadge("failed", failed, if failed > 0 then "status-danger" else "text-weaker"),
    })
end

-- A 4 point meter of the task statuses, newest attention first. The widths are
-- proportions (grow), because UiSize only accepts points or "full".
local function statusMeter(tasks: { any }): UiNode
    local counts = countTasks(tasks)
    local order = { "waiting_lead", "running", "queued", "failed", "done" }
    local segments: { UiNode } = {}
    for _, status in ipairs(order) do
        local value
        if status == "waiting_lead" then
            value = counts.waiting
        elseif status == "queued" then
            value = counts.pending + counts.ready
        else
            value = counts[status]
        end
        if type(value) == "number" and value > 0 then
            table.insert(segments, ui.box({
                grow = value,
                h = "full",
                fill = STATUS_METER_COLOR[status] or "surface-4",
            }))
        end
    end
    if #segments == 0 then
        table.insert(segments, ui.box({ grow = 1, h = "full", fill = "surface-3" }))
    end
    return ui.row({
        w = "full",
        h = 4,
        minH = 4,
        maxH = 4,
        gap = 0,
        fill = "surface-3",
        radius = 2,
        clip = true,
    }, segments)
end

-- A thin progress bar: a track plus a filled box whose grow shares are the
-- integer percent. It always fills its parent's width and never uses a percent
-- string, which UiSize does not accept.
local function progressBar(percent: number, height: number?): UiNode
    local value = clampPercent(percent) or 0
    local rest = 100 - value
    local thickness = height or 4
    local pieces: { UiNode } = {}
    if value > 0 then
        table.insert(pieces, ui.box({ grow = value, h = "full", fill = "accent", radius = 2 }))
    end
    if rest > 0 then
        table.insert(pieces, ui.box({ grow = rest, h = "full", fill = "surface-4", radius = 2 }))
    end
    if #pieces == 0 then
        table.insert(pieces, ui.box({ grow = 1, h = "full", fill = "surface-4" }))
    end
    return ui.row({
        w = "full",
        h = thickness,
        minH = thickness,
        maxH = thickness,
        gap = 0,
        fill = "surface-4",
        radius = 2,
        clip = true,
    }, pieces)
end

-- ------------------------------------------------------------- view modes ---

local MODE_OPTIONS = {
    { id = "session", label = "This session", help = "Show only the board owned by this OpenCode session." },
    { id = "all", label = "All sessions", help = "Show every live board in this folder on one kanban." },
    { id = "specific", label = "Specific", help = "Pick one board in this folder and inspect its tasks." },
}

local function currentMode(env: any): string
    if type(env.mode) == "function" then
        local ok, value = pcall(function() return env.mode() end)
        if ok and (value == "session" or value == "all" or value == "specific") then
            return value
        end
    end
    return "session"
end

local function boardList(env: any): { any }
    local out: { any } = {}
    if type(env.boards) ~= "function" then return out end
    local ok, list = pcall(env.boards)
    if not ok or type(list) ~= "table" then return out end
    for _, board in ipairs(list) do
        if type(board) == "table" then table.insert(out, board) end
    end
    return out
end

local function isArchivedBoard(board: any): boolean
    return type(board) == "table" and (board.status == "archived" or type(board.archivedAt) == "number")
end

-- The all mode shows aggregate counts and a meter. The details array carries
-- one BoardDetailView per readable board, so flattening their tasks is enough.
local function allBoardTasks(env: any): { any }
    local out: { any } = {}
    if type(env.allDetails) ~= "function" then return out end
    local ok, details = pcall(env.allDetails)
    if not ok or type(details) ~= "table" then return out end
    for _, detail in ipairs(details) do
        if type(detail) == "table" and type(detail.tasks) == "table" then
            for _, task in ipairs(detail.tasks) do
                if type(task) == "table" then table.insert(out, task) end
            end
        end
    end
    return out
end

local function modeTasks(env: any, mode: string): { any }
    if mode == "all" then return allBoardTasks(env) end
    return orderedTasks(env)
end

local function hasOtherBoards(env: any, sessionID: any): boolean
    local id = asString(sessionID)
    for _, board in ipairs(boardList(env)) do
        if not isArchivedBoard(board) and asString(board.id) ~= id then return true end
    end
    return false
end

-- A compact segmented control: one quiet track with three real buttons. The
-- active segment keeps the primary variant, so the current mode reads at a
-- glance; the other segments stay transparent.
local function modeSelector(env: any, v: View, mode: string): UiNode
    local children: { UiNode } = {}
    for _, option in ipairs(MODE_OPTIONS) do
        local id = asString(option.id)
        local label = asString(option.label)
        local help = asString(option.help)
        local active = id == mode
        table.insert(children, ui.button({
            key = "mode-" .. id,
            text = label,
            size = "small",
            px = 7,
            variant = if active then "primary" else "ghost",
            pressed = active,
            help = help,
            onPress = v:Handler(function()
                if not active then env.setMode(id) end
            end),
        }))
    end
    return ui.row({
        key = "mode-switcher",
        align = "center",
        justify = "center",
        gap = 2,
        pad = 3,
        radius = 8,
        fill = "surface-2",
        border = "border-weak",
        borderWidth = 1,
        shrink = true,
        role = "group",
        label = "View mode",
        help = "View mode: this session, all sessions, or one specific session board.",
    }, children)
end

-- ---------------------------------------------------------------- header ---

local function presetSelect(env: any, v: View, board: any): UiNode
    return ui.select({
        key = "preset",
        w = 108,
        shrink = true,
        minW = 88,
        label = "Preset",
        help = "Board preset",
        value = if type(board) == "table" then asString(board.preset) else nil,
        disabled = board == nil or env.busy() ~= nil,
        options = {
            { value = "strict", label = "Strict" },
            { value = "balanced", label = "Balanced" },
            { value = "autonomous", label = "Autonomous" },
        },
        onChange = v:Handler(function(event)
            if event.value then env.setPreset(event.value) end
        end),
    })
end

local function boardPicker(env: any, v: View, mode: string): UiNode?
    if mode ~= "specific" then return nil end
    local boards = env.boards()
    local options = {}
    for _, board in ipairs(boards) do
        table.insert(options, {
            value = tostring(board.id),
            label = boardName(board) .. " . " .. boardLabel(board.status) .. " . " .. shortID(board.id),
        })
    end
    return ui.select({
        key = "board-picker",
        w = 190,
        shrink = true,
        minW = 120,
        label = "Session",
        help = "Choose one session board in this folder",
        disabled = #boards == 0,
        value = env.boardID(),
        options = options,
        onChange = v:Handler(function(event)
            if event.value then env.selectBoard(event.value) end
        end),
    })
end

local function headerBoardName(board: any): UiNode
    return ui.row({
        align = "center",
        gap = 0,
        grow = 1,
        shrink = true,
        minW = 0,
        help = asString(board.directory),
    }, {
        ui.text(boardName(board), {
            size = 13,
            weight = "medium",
            color = "text-base",
            truncate = true,
            shrink = true,
            minW = 0,
        }),
        ui.text(" - " .. shortID(board.id), {
            size = 10,
            color = "text-weaker",
            mono = true,
            noWrap = true,
        }),
    })
end

local function currentSessionBoard(env: any, props: PanelProps): any?
    local id = asString(props.sessionId)
    if id == "" then return nil end
    for _, board in ipairs(boardList(env)) do
        if asString(board.id) == id then return board end
    end
    return nil
end

-- One quiet line for narrow headers: the total plus only the counts that
-- matter at the moment. Wide headers keep the full badge row instead.
local function compactCountSummary(tasks: { any }): UiNode
    local counts = countTasks(tasks)
    local children: { UiNode } = {
        text(plural(#tasks, "task"), { size = 11, color = "text-weaker", noWrap = true }),
    }
    if counts.running > 0 then
        table.insert(children, text(plural(counts.running, "running", "running"), {
            size = 11,
            color = "accent",
            noWrap = true,
        }))
    end
    if counts.waiting > 0 then
        table.insert(children, text(plural(counts.waiting, "waiting", "waiting"), {
            size = 11,
            color = "status-warning",
            noWrap = true,
        }))
    end
    if counts.failed > 0 then
        table.insert(children, text(plural(counts.failed, "failed", "failed"), {
            size = 11,
            color = "status-danger",
            noWrap = true,
        }))
    end
    return ui.row({ align = "center", gap = 8, wrap = true, shrink = true, minW = 0 }, children)
end

-- The current session's board is the anchor of all mode. This chip names it
-- in the aggregate header and says so plainly when the session has no board.
local function currentSessionChip(env: any, props: PanelProps): UiNode
    local board = currentSessionBoard(env, props)
    if board == nil then
        return ui.row({
            align = "center",
            gap = 5,
            px = 6,
            py = 2,
            radius = 4,
            fill = "surface-2",
            shrink = true,
        }, {
            ui.box({ w = 5, minW = 5, h = 5, radius = 3, fill = "surface-4" }),
            text("this session: no board", { size = 10, color = "text-weaker", noWrap = true }),
        })
    end
    return ui.row({
        align = "center",
        gap = 5,
        px = 6,
        py = 2,
        radius = 4,
        fill = "accent-subtle",
        shrink = true,
        minW = 0,
        help = "Current session board: " .. asString(board.directory),
    }, {
        ui.box({ w = 5, minW = 5, h = 5, radius = 3, fill = "accent" }),
        text("this session", { size = 10, color = "text-weaker", noWrap = true }),
        text(boardName(board), {
            size = 10,
            weight = "medium",
            color = "text-strong",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 150,
        }),
    })
end

-- All mode answers three questions on one line: how many sessions are live,
-- what the aggregate work looks like, and which board belongs to this chat.
local function allSummary(env: any, props: PanelProps, tasks: { any }, liveBoards: number, archivedBoards: number): UiNode
    local counts = countTasks(tasks)
    local queued = counts.pending + counts.ready
    local detail: { UiNode } = {}
    if #tasks == 0 then
        table.insert(detail, text("No tasks yet", { size = 11, color = "text-weaker", noWrap = true }))
    else
        table.insert(detail, text(plural(#tasks, "task"), {
            size = 11,
            color = "text-weaker",
            noWrap = true,
        }))
        if counts.running > 0 then
            table.insert(detail, text(plural(counts.running, "running", "running"), {
                size = 11,
                weight = "medium",
                color = "accent",
                noWrap = true,
            }))
        end
        if counts.waiting > 0 then
            table.insert(detail, text(plural(counts.waiting, "waiting", "waiting"), {
                size = 11,
                weight = "medium",
                color = "status-warning",
                noWrap = true,
            }))
        end
        if queued > 0 then
            table.insert(detail, text(plural(queued, "queued", "queued"), {
                size = 11,
                color = "status-info",
                noWrap = true,
            }))
        end
        if counts.failed > 0 then
            table.insert(detail, text(plural(counts.failed, "failed", "failed"), {
                size = 11,
                weight = "medium",
                color = "status-danger",
                noWrap = true,
            }))
        end
        if counts.done > 0 then
            table.insert(detail, text(plural(counts.done, "done", "done"), {
                size = 11,
                color = "status-success",
                noWrap = true,
            }))
        end
    end
    if archivedBoards > 0 then
        table.insert(detail, text(plural(archivedBoards, "archived session") .. " hidden", {
            size = 11,
            color = "text-weaker",
            noWrap = true,
        }))
    end
    return ui.row({ align = "center", gap = 8, wrap = true, shrink = true, minW = 0 }, {
        ui.row({ align = "center", gap = 6, shrink = true, minW = 0 }, {
            text("All sessions", { size = 12, weight = "semibold", color = "text-strong", noWrap = true }),
            countBadge("sessions", liveBoards, "text-strong"),
        }),
        ui.row({ align = "center", gap = 8, wrap = true, shrink = true, minW = 0 }, detail),
        currentSessionChip(env, props),
    })
end

-- At most two compact rows, then the 4 point status meter and a divider.
-- Row 1: brand, mode selector, board status, preset, refresh, halt/resume.
-- Row 2: all-sessions summary, or board name/id, paused reason, session picker
--        (specific mode only) and count badges when the pane is wide enough.
-- The board-specific controls only render for session and specific modes.
local function header(env: any, v: View, props: PanelProps): UiNode
    local mode = currentMode(env)
    local allMode = mode == "all"
    local boards = boardList(env)
    local board = if allMode then nil else env.selectedBoard()
    local tasks = modeTasks(env, mode)
    local showCounts = props.placement ~= "mobile" and props.width >= HEADER_COUNTS_MIN_WIDTH
    local compactHeader = props.placement == "mobile" or props.width < SPLIT_MIN_WIDTH

    local liveBoards = 0
    local archivedBoards = 0
    for _, item in ipairs(boards) do
        if isArchivedBoard(item) then
            archivedBoards += 1
        else
            liveBoards += 1
        end
    end

    local actions: { UiNode } = {}
    local top: { UiNode } = {
        ui.row({ align = "center", gap = 8, shrink = true, minW = 0 }, {
            text("AgentKaban", { size = 15, weight = "semibold", color = "text-strong", noWrap = true }),
            modeSelector(env, v, mode),
        }),
    }
    if board and not compactHeader then
        table.insert(top, boardPill(board.status))
    end
    table.insert(top, ui.spacer({ grow = 1, minW = 8 }))
    if board then
        table.insert(top, presetSelect(env, v, board))
    end
    table.insert(actions, ui.button({
        text = "Refresh",
        size = "small",
        variant = "ghost",
        loading = env.loading(),
        onPress = v:Handler(function() env.refresh() end),
    }))
    if board then
        local paused = board.status == "paused"
        table.insert(actions, ui.button({
            text = if paused then "Resume" else "Halt",
            size = "small",
            variant = if paused then "primary" else "neutral",
            disabled = env.busy() ~= nil,
            onPress = v:Handler(function()
                if paused then
                    env.resume()
                else
                    env.halt()
                end
            end),
        }))
    end
    table.insert(top, ui.row({
        align = "center",
        justify = "end",
        gap = 6,
        wrap = false,
        grow = 1,
        shrink = board == nil,
        minW = if board then 230 else 0,
    }, actions))

    local bottom: { UiNode } = {}
    if allMode then
        table.insert(bottom, allSummary(env, props, tasks, liveBoards, archivedBoards))
    elseif board then
        if compactHeader then table.insert(bottom, boardPill(board.status)) end
        table.insert(bottom, headerBoardName(board))
        if not showCounts then table.insert(bottom, compactCountSummary(tasks)) end
        if board.status == "paused" and type(board.pausedReason) == "string" and board.pausedReason ~= "" then
            table.insert(bottom, ui.text("paused: " .. shortText(board.pausedReason, MAX_HEADER_PAUSED), {
                size = 11,
                color = "status-warning",
                truncate = true,
                shrink = true,
                minW = 0,
                maxW = 220,
                help = board.pausedReason,
            }))
        end
        local picker = boardPicker(env, v, mode)
        if picker then table.insert(bottom, picker) end
        if showCounts then table.insert(bottom, countBadges(tasks, board)) end
    else
        table.insert(bottom, text(if mode == "session" then "No board for this session" else "No AgentKaban boards in this folder", {
            size = 12,
            color = "text-weak",
            grow = 1,
            shrink = true,
            minW = 0,
        }))
        local picker = boardPicker(env, v, mode)
        if picker then table.insert(bottom, picker) end
    end

    return ui.col({ w = "full", gap = 8, px = 16, pt = 12, pb = 10 }, {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, top),
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, bottom),
        statusMeter(tasks),
        ui.divider({ w = "full" }),
    })
end

-- ------------------------------------------------------------- task list ---

local function taskListHeader(env: any, tasks: { any }, showCounts: boolean): UiNode
    local counts = countTasks(tasks)
    local trailingChildren: { UiNode } = {
        text("attention first", { size = 10, color = "text-weaker", noWrap = true }),
    }
    if not showCounts then
        table.insert(trailingChildren, text(plural(#tasks, "task"), {
            size = 11,
            color = "text-weaker",
            noWrap = true,
        }))
    end
    local trailing = ui.row({ align = "center", gap = 6 }, trailingChildren)
    local children: { UiNode } = {
        sectionLabel("Tasks", trailing),
    }
    if showCounts then
        table.insert(children, countBadges(tasks, env.selectedBoard()))
    end
    if counts.waiting > 0 then
        table.insert(children, text(plural(counts.waiting, "task") .. " waiting for the lead", {
            size = 11,
            color = "status-warning",
            noWrap = true,
        }))
    end
    return ui.col({ w = "full", gap = 6 }, children)
end

local TASK_GROUPS = {
    { label = "Waiting for you", statuses = { waiting_lead = true } },
    { label = "Running", statuses = { running = true } },
    { label = "Queued", statuses = { ready = true, pending = true } },
    { label = "Finished", statuses = { done = true, failed = true, cancelled = true } },
}

local function groupHeader(label: string, count: number): UiNode
    return ui.row({ w = "full", align = "center", gap = 6, pt = 4 }, {
        text(label, { size = 10, weight = "semibold", color = "text-weaker", noWrap = true }),
        ui.badge({ text = tostring(count) }),
        ui.box({ grow = 1, h = 1, minW = 8, fill = "border-weak" }),
    })
end

local function taskRow(env: any, v: View, task: any, agents: { any }): UiNode
    local selected = env.selectedTaskID() == task.id
    local dim = isDimStatus(task.status)
    local percent = nil
    local summary = ""
    local progress = taskProgress(task)
    if progress ~= nil then
        percent = clampPercent(progress.percent)
        summary = shortText(progress.summary, 90)
    end

    local title = tostring(task.title or "")
    local children: { UiNode } = {}

    table.insert(children, ui.box({
        w = 3,
        minW = 3,
        h = "full",
        fill = if selected then "accent" else statusAccent(task.status),
    }))

    local meta: { UiNode } = {
        ui.text(tostring(task.id or ""), {
            size = 11,
            color = "text-weaker",
            mono = true,
            noWrap = true,
        }),
        ui.text(agentName(agents, task.agent, "worker"), {
            size = 11,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 120,
        }),
        text(statusWord(task.status), {
            size = 11,
            weight = "medium",
            color = statusColor(task.status),
            noWrap = true,
        }),
    }
    if type(task.attempt) == "number" and task.attempt > 1 then
        table.insert(meta, ui.badge({ text = "attempt " .. tostring(task.attempt) }))
    end
    if task.risk == "high" then
        table.insert(meta, ui.text("high risk", {
            size = 10,
            color = "status-danger",
            noWrap = true,
        }))
    end
    local content: { UiNode } = {
        ui.text(title, {
            size = 13,
            weight = "semibold",
            lineHeight = 17,
            color = if dim then "text-weak" else "text-strong",
            wrap = true,
            selectable = true,
        }),
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, meta),
    }
    local deps = joinList(task.depends_on)
    if deps ~= "" or task.waiting_reason then
        local extra: { UiNode } = {}
        if deps ~= "" then
            table.insert(extra, ui.text("after " .. deps, {
                size = 10,
                color = "text-weaker",
                truncate = true,
                shrink = true,
                minW = 0,
                help = "Depends on " .. deps,
            }))
        end
        if task.waiting_reason then
            local reason = tostring(task.waiting_reason)
            table.insert(extra, ui.text(reason, {
                size = 10,
                color = "status-warning",
                truncate = true,
                shrink = true,
                minW = 0,
                help = reason,
            }))
        end
        table.insert(content, ui.row({ w = "full", align = "center", gap = 6, wrap = true }, extra))
    end

    if percent ~= nil then
        table.insert(content, ui.row({ w = "full", align = "center", gap = 6 }, {
            ui.box({ grow = 1, minW = 0 }, { progressBar(percent, 3) }),
            ui.text(tostring(percent) .. "%", {
                size = 10,
                color = "text-weaker",
                tabular = true,
                noWrap = true,
            }),
        }))
    end

    if summary ~= "" then
        table.insert(content, ui.text(summary, {
            size = 11,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            help = oneLine(progress and progress.summary or summary),
        }))
    end

    table.insert(children, ui.col({
        grow = 1,
        shrink = true,
        minW = 0,
        gap = 3,
        py = 8,
        pr = 9,
        pl = 9,
    }, content))

    local label = tostring(task.id or "") .. " " .. title .. ", " .. statusWord(task.status)

    return ui.row({
        key = "task-" .. tostring(task.id),
        w = "full",
        gap = 0,
        radius = 5,
        fill = if selected then "surface-selected" else nil,
        border = if selected then "border-strong" else nil,
        borderWidth = if selected then 1 else nil,
        hover = "surface-hover",
        clip = true,
        role = "button",
        label = label,
        help = title,
        focusable = true,
        onPress = v:Handler(function() env.selectTask(task.id) end),
    }, children)
end

-- The compact board-level agent roll-up that the previous panel showed. It
-- stays at the foot of the task pane so the detail pane can focus on one task.
local function agentSummary(env: any): UiNode?
    local agents = boardAgents(env)
    local tasks = env.tasks()
    local order: { string } = {}
    local rows: { [string]: any } = {}

    local function bucket(key: string, name: string): any
        local row = rows[key]
        if row == nil then
            row = { name = name, running = 0, done = 0 }
            rows[key] = row
            table.insert(order, key)
        end
        return row
    end

    for _, agent in ipairs(agents) do
        if type(agent.id) == "string" and agent.id ~= "" then
            bucket(agent.id, agentName(agents, agent.id, agent.id))
        end
    end
    for _, task in ipairs(tasks) do
        local key = tostring(task.agent or "worker")
        local row = bucket(key, agentName(agents, task.agent, "worker"))
        if task.status == "running" then
            row.running += 1
        elseif task.status == "done" then
            row.done += 1
        end
    end
    if #order == 0 then return nil end

    table.sort(order, function(a: string, b: string): boolean
        local ra = rows[a]
        local rb = rows[b]
        if ra.name == rb.name then return a < b end
        return ra.name < rb.name
    end)

    local children: { UiNode } = {
        sectionLabel("Agents"),
    }
    for _, key in ipairs(order) do
        local row = rows[key]
        table.insert(children, ui.row({ w = "full", align = "center", gap = 6 }, {
            text(row.name, {
                size = 11,
                color = "text-weak",
                truncate = true,
                shrink = true,
                minW = 0,
                grow = 1,
            }),
            ui.text(tostring(row.running) .. " run", {
                size = 10,
                color = if row.running > 0 then "accent" else "text-weaker",
                noWrap = true,
                tabular = true,
            }),
            ui.text(tostring(row.done) .. " done", {
                size = 10,
                color = "text-weaker",
                noWrap = true,
                tabular = true,
            }),
        }))
    end
    return ui.col({ w = "full", gap = 5, pt = 8 }, children)
end

local function taskList(env: any, v: View, showCounts: boolean): UiNode
    local tasks = orderedTasks(env)
    local agents = boardAgents(env)
    local children: { UiNode } = {
        taskListHeader(env, tasks, showCounts),
    }
    if #tasks == 0 then
        table.insert(children, ui.col({
            w = "full",
            gap = 5,
            pad = 16,
            radius = 6,
            fill = "surface-1",
            border = "border-weak",
            borderWidth = 1,
            center = true,
        }, {
            text("No tasks delegated yet.", { size = 12, weight = "medium", color = "text-weak" }),
            ui.text("The lead adds tasks from the kaban tools.", {
                size = 11,
                color = "text-weaker",
                wrap = true,
                textAlign = "center",
            }),
        }))
    else
        for _, group in ipairs(TASK_GROUPS) do
            local items: { any } = {}
            for _, task in ipairs(tasks) do
                if group.statuses[task.status] then table.insert(items, task) end
            end
            if #items > 0 then
                table.insert(children, groupHeader(group.label, #items))
                for _, task in ipairs(items) do
                    table.insert(children, taskRow(env, v, task, agents))
                end
            end
        end
    end
    local summary = agentSummary(env)
    if summary then
        table.insert(children, ui.divider({ w = "full", mt = 4 }))
        table.insert(children, summary)
    end
    return ui.col({ w = "full", gap = 5 }, children)
end

-- ------------------------------------------------------------ detail blocks ---

local function detailMeta(agents: { any }, task: any): UiNode
    local children: { UiNode } = {
        ui.text("@" .. agentName(agents, task.agent, "worker"), {
            size = 12,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 180,
        }),
        metaDot(),
        ui.badge({ text = "priority " .. tostring(task.priority or 0) }),
        ui.badge({ text = tostring(task.isolation or "shared") }),
        ui.badge({ text = tostring(task.autonomy or "assume") }),
    }
    if type(task.attempt) == "number" and task.attempt > 1 then
        table.insert(children, ui.badge({ text = "attempt " .. tostring(task.attempt) }))
    end
    if task.risk == "high" then
        table.insert(children, ui.text("high risk", { size = 11, color = "status-danger", noWrap = true }))
    end
    if task.waiting_reason then
        table.insert(children, ui.text(tostring(task.waiting_reason), {
            size = 11,
            color = "status-warning",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 180,
            help = tostring(task.waiting_reason),
        }))
    end
    return ui.row({ w = "full", align = "center", gap = 6, wrap = true }, children)
end

local function detailActions(env: any, v: View, task: any): UiNode?
    local actions: { UiNode } = {}
    if task.status == "waiting_lead" then
        table.insert(actions, ui.button({
            text = "Answer question",
            size = "small",
            variant = "primary",
            disabled = env.busy() ~= nil,
            onPress = v:Handler(function() env.answer(task) end),
        }))
    end
    if task.status == "failed" or task.status == "cancelled" or task.status == "done" then
        table.insert(actions, ui.button({
            text = "Retry",
            size = "small",
            variant = "neutral",
            disabled = env.busy() ~= nil,
            onPress = v:Handler(function() env.retry(task) end),
        }))
    end
    if task.status ~= "done" and task.status ~= "failed" and task.status ~= "cancelled" then
        table.insert(actions, ui.button({
            text = "Cancel task",
            size = "small",
            variant = "danger",
            disabled = env.busy() ~= nil,
            onPress = v:Handler(function() env.cancel(task) end),
        }))
    end
    if task.session then
        table.insert(actions, ui.button({
            text = "Open worker session",
            size = "small",
            variant = "ghost",
            onPress = v:Handler(function() env.openWorker(task) end),
        }))
    end
    if #actions == 0 then return nil end
    return ui.row({ w = "full", gap = 6, align = "center", wrap = true }, actions)
end

local function detailHeader(env: any, v: View, task: any, agents: { any }): UiNode
    local actions = detailActions(env, v, task)
    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 8, wrap = true }, {
            ui.text(tostring(task.id or ""), {
                mono = true,
                size = 12,
                color = "text-weaker",
                noWrap = true,
            }),
            statusPill(task.status),
            ui.spacer({ grow = 1 }),
            ui.text(plural(tonumber(task.attempt) or 1, "attempt"), {
                size = 11,
                color = "text-weaker",
                noWrap = true,
            }),
        }),
        ui.text(tostring(task.title or ""), {
            size = 16,
            weight = "semibold",
            color = "text-strong",
            wrap = true,
            selectable = true,
        }),
        detailMeta(agents, task),
    }
    if actions then table.insert(children, actions) end
    return ui.col({ w = "full", gap = 8 }, children)
end

local function progressSection(task: any): UiNode?
    local progress = taskProgress(task)
    if progress == nil then return nil end
    local percent = clampPercent(progress.percent)
    local trailing = if percent ~= nil then ui.text(tostring(percent) .. "%", {
        size = 12,
        weight = "semibold",
        color = "text-strong",
        tabular = true,
        noWrap = true,
    }) else nil
    local children: { UiNode } = { sectionLabel("Doing now", trailing) }
    local summary = asString(progress.summary)
    if summary ~= "" then
        table.insert(children, ui.text(summary, {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }))
    end
    if percent ~= nil then
        table.insert(children, ui.col({ w = "full", gap = 4 }, {
            progressBar(percent, 4),
            ui.text("Progress " .. tostring(percent) .. "%", {
                size = 11,
                color = "text-weaker",
                tabular = true,
            }),
        }))
    end
    if type(progress.step) == "string" and progress.step ~= "" then
        table.insert(children, infoRow("Step", progress.step))
    end
    if progress.updated_at ~= nil then
        table.insert(children, ui.text("Updated " .. formatTime(progress.updated_at), {
            size = 11,
            color = "text-weaker",
        }))
    end
    return ui.col({ w = "full", gap = 6 }, children)
end

local function questionSection(task: any): UiNode?
    local question = task.question
    if type(question) ~= "table" or type(question.text) ~= "string" then return nil end
    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 8 }, {
            text("Question", { size = 11, weight = "semibold", color = "status-warning", noWrap = true }),
            ui.spacer({ grow = 1 }),
            if task.status == "waiting_lead" then text("needs an answer", {
                size = 11,
                color = "status-warning",
            }) else nil,
        }),
        ui.text(question.text, {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }),
    }
    local options = stringList(question.options)
    if #options > 0 then
        local chips: { UiNode } = {}
        for _, option in ipairs(options) do
            table.insert(chips, ui.badge({ text = option }))
        end
        table.insert(children, ui.row({ w = "full", gap = 6, wrap = true }, chips))
    end
    if question.recommended then
        table.insert(children, ui.text("Recommended: " .. tostring(question.recommended), {
            size = 12,
            color = "text-weak",
            wrap = true,
        }))
    end
    return ui.col({
        w = "full",
        gap = 8,
        pad = 10,
        radius = 6,
        fill = "status-warning-bg",
        clip = true,
    }, children)
end

local function resultSection(task: any): UiNode?
    local result = task.result
    if type(result) ~= "table" then return nil end
    local children: { UiNode } = { sectionLabel("Result") }
    if type(result.digest) == "string" and result.digest ~= "" then
        table.insert(children, ui.text(result.digest, {
            size = 13,
            weight = "medium",
            color = "text-strong",
            wrap = true,
        }))
    end
    if type(result.summary) == "string" and result.summary ~= "" then
        table.insert(children, ui.text(result.summary, {
            size = 12,
            color = "text-weak",
            wrap = true,
            selectable = true,
        }))
    end

    local changes = result.changes
    if type(changes) == "table" and #changes > 0 then
        local rows: { UiNode } = {
            text("Changes", { size = 10, weight = "semibold", color = "text-weaker" }),
        }
        for _, change in ipairs(changes) do
            if type(change) == "table" then
                local op = asString(change.op)
                local path = asString(change.path)
                table.insert(rows, ui.text((if op ~= "" then op .. " " else "") .. path, {
                    size = 11,
                    mono = true,
                    color = "text-weak",
                    wrap = true,
                    selectable = true,
                }))
            end
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end

    local artifacts = stringList(result.artifacts)
    if #artifacts > 0 then
        local rows: { UiNode } = {
            text("Artifacts", { size = 10, weight = "semibold", color = "text-weaker" }),
        }
        for _, artifact in ipairs(artifacts) do
            table.insert(rows, ui.text(artifact, {
                size = 11,
                mono = true,
                color = "text-weak",
                wrap = true,
                selectable = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end

    local verification = result.verification
    if type(verification) == "table" and #verification > 0 then
        local rows: { UiNode } = {
            text("Verification", { size = 10, weight = "semibold", color = "text-weaker" }),
        }
        for _, check in ipairs(verification) do
            if type(check) == "table" then
                local ok = check.ok == true
                local line = (if ok then "[ok] " else "[x] ") .. asString(check.check)
                local output = asString(check.output_ref)
                table.insert(rows, ui.text(line, {
                    size = 12,
                    color = if ok then "status-success" else "status-danger",
                    wrap = true,
                    help = if output ~= "" then output else nil,
                }))
            end
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end

    local assumptions = stringList(result.assumptions)
    if #assumptions > 0 then
        local rows: { UiNode } = {
            text("Assumptions", { size = 10, weight = "semibold", color = "text-weaker" }),
        }
        for _, assumption in ipairs(assumptions) do
            table.insert(rows, ui.text("- " .. assumption, {
                size = 12,
                color = "text-weak",
                wrap = true,
                selectable = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end

    local followups = result.followups
    if type(followups) == "table" and #followups > 0 then
        local rows: { UiNode } = {
            text("Followups", { size = 10, weight = "semibold", color = "text-weaker" }),
        }
        for _, followup in ipairs(followups) do
            if type(followup) == "table" then
                table.insert(rows, ui.col({ w = "full", gap = 1 }, {
                    ui.text(asString(followup.title), {
                        size = 12,
                        weight = "medium",
                        color = "text-weak",
                        wrap = true,
                    }),
                    ui.text(asString(followup.why), {
                        size = 11,
                        color = "text-weaker",
                        wrap = true,
                    }),
                }))
            end
        end
        table.insert(children, ui.col({ w = "full", gap = 3 }, rows))
    end

    return ui.col({
        w = "full",
        gap = 6,
        pad = 10,
        radius = 6,
        fill = "surface-1",
        clip = true,
    }, children)
end

local function descriptionSection(task: any): UiNode?
    if type(task.description) ~= "string" or task.description == "" then return nil end
    return ui.col({ w = "full", gap = 4 }, {
        sectionLabel("Description"),
        ui.text(task.description, {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }),
    })
end

local function goalSection(task: any): UiNode
    return ui.col({ w = "full", gap = 4 }, {
        sectionLabel("Goal"),
        ui.text(tostring(task.goal or ""), {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }),
    })
end

local function agentSection(agents: { any }, task: any): UiNode
    local agent = findAgent(agents, task.agent)
    local name = agentName(agents, task.agent, "worker")
    local shownID = asString(task.agent)
    if agent ~= nil and type(agent.id) == "string" and agent.id ~= "" then shownID = agent.id end
    local mode = ""
    if agent ~= nil then mode = asString(agent.mode) end
    local model = ""
    if agent ~= nil then model = modelLabel(agent.model) end
    local description = ""
    if agent ~= nil then description = asString(agent.description) end
    return ui.col({ w = "full", gap = 4 }, {
        sectionLabel("Agent"),
        infoRow("Name", name),
        infoRow("Id", if shownID ~= "" then shownID else "-"),
        infoRow("Mode", if mode ~= "" then mode else "-"),
        infoRow("Model", if model ~= "" then model else "-"),
        infoRow("Description", if description ~= "" then description else "No description"),
    })
end

-- Locks may be an array of records or a map of path -> task id. Both shapes
-- are accepted; only locks that belong to this task (or are unowned) show.
local function taskLocks(board: any, task: any): { string }
    local out: { string } = {}
    local seen: { [string]: boolean } = {}
    if type(board) ~= "table" or type(board.locks) ~= "table" then return out end
    for key, lock in pairs(board.locks) do
        local path = ""
        local owner: any = nil
        if type(lock) == "table" then
            path = asString(lock.path or lock.pattern or lock.glob or lock.key or lock.name)
            owner = lock.task or lock.taskID or lock.taskId or lock.owner
        elseif type(lock) == "string" then
            owner = lock
            if type(key) == "string" then path = key end
        end
        local mine = owner == nil or owner == task.id
        if mine and type(key) == "string" and path == "" then path = key end
        if mine and path ~= "" and not seen[path] then
            seen[path] = true
            table.insert(out, path)
        end
    end
    return out
end

local function leaseText(task: any): string
    local lease = task.lease
    local session = ""
    local expires: number? = nil
    if type(lease) == "table" then
        session = asString(lease.session or lease.sessionID or lease.sessionId)
        expires = tonumber(lease.expires_at or lease.expiresAt or lease["until"])
    elseif type(lease) == "string" then
        session = lease
    end
    if expires == nil then
        expires = tonumber(task.lease_expires_at or task.leaseExpiresAt)
    end
    local parts: { string } = {}
    if session ~= "" then table.insert(parts, "session " .. shortID(session)) end
    if expires ~= nil then table.insert(parts, "until " .. formatTime(expires)) end
    if #parts == 0 then return "-" end
    return table.concat(parts, " . ")
end

local function budgetText(task: any): string
    local budget = task.budget
    local minutes: number? = nil
    local tokens: number? = nil
    if type(budget) == "number" then
        minutes = budget
    elseif type(budget) == "table" then
        minutes = tonumber(budget.max_minutes or budget.maxMinutes or budget.minutes)
        tokens = tonumber(budget.max_tokens or budget.tokens)
    end
    if minutes == nil then minutes = tonumber(task.budget_minutes or task.budgetMinutes) end
    if tokens == nil then tokens = tonumber(task.budget_tokens) end
    local parts: { string } = {}
    if minutes ~= nil then table.insert(parts, tostring(minutes) .. " min") end
    if tokens ~= nil and tokens > 0 then table.insert(parts, tostring(tokens) .. " tokens") end
    if #parts == 0 then return "-" end
    return table.concat(parts, " . ")
end

local function taskDuration(task: any): string
    local started = tonumber(task.started_at or task.startedAt)
    if started == nil then return "-" end
    local ended = tonumber(task.ended_at or task.endedAt)
    local stop = ended or (os.time() * 1000)
    return formatDuration(stop - started)
end

local function executionSection(env: any, task: any): UiNode
    local board = env.selectedBoard()
    local locks = taskLocks(board, task)
    local depends = joinList(task.depends_on)
    local updated = task.updated_at or (task.progress and task.progress.updated_at)
    local touches = task.touches
    local touchSummary = ""
    local touchHelp = ""
    if type(touches) == "table" then
        local reads = stringList(touches.read)
        local writes = stringList(touches.write)
        if #reads > 0 or #writes > 0 then
            touchSummary = tostring(#reads) .. " read . " .. tostring(#writes) .. " write"
            touchHelp = "read: " .. table.concat(reads, ", ") .. "\nwrite: " .. table.concat(writes, ", ")
        end
    end
    local session = asString(task.session)
    return ui.col({ w = "full", gap = 4 }, {
        sectionLabel("Execution"),
        infoRow("Dependencies", if depends ~= "" then depends else "-"),
        infoRow("Locks", if #locks > 0 then table.concat(locks, ", ") else (if task.isolation == "worktree" then "worktree (no project locks)" else "-")),
        infoRow("Lease", leaseText(task)),
        infoRow("Updated", if updated ~= nil then formatTime(updated) else "-"),
        infoRow("Budget", budgetText(task)),
        infoRow("Started", if task.started_at ~= nil then formatTime(task.started_at) else "-"),
        infoRow("Duration", taskDuration(task)),
        infoRow("Session", if session ~= "" then shortID(session) else "-", session),
        infoRow("Touches", touchSummary, touchHelp),
    })
end

local function eventList(env: any): UiNode
    local list = env.events()
    local children: { UiNode } = {
        sectionLabel("Recent events", ui.text(tostring(#list), {
            size = 11,
            color = "text-weaker",
            tabular = true,
            noWrap = true,
        })),
    }
    if #list == 0 then
        table.insert(children, text("No events yet.", { size = 12, color = "text-weaker" }))
        return ui.col({ w = "full", gap = 5 }, children)
    end
    local first = math.max(1, #list - (EVENT_LIMIT - 1))
    for index = #list, first, -1 do
        local event = list[index]
        local top: { UiNode } = {
            ui.text("#" .. tostring(event.seq or 0), {
                size = 10,
                color = "text-weaker",
                mono = true,
                noWrap = true,
            }),
            ui.badge({ text = tostring(event.type or "event") }),
        }
        if event.task then
            table.insert(top, ui.text(tostring(event.task), {
                size = 10,
                color = "text-weaker",
                mono = true,
                noWrap = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 2, py = 3 }, {
            ui.row({ w = "full", align = "center", gap = 6, wrap = true }, top),
            ui.text(tostring(event.text or ""), {
                size = 11,
                color = "text-weak",
                truncate = true,
                help = tostring(event.text or ""),
            }),
        }))
    end
    return ui.col({ w = "full", gap = 5 }, children)
end

local function emptyDetail(hasTasks: boolean): UiNode
    return ui.col({
        w = "full",
        gap = 7,
        pad = 24,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        center = true,
        minH = 220,
    }, {
        ui.icon("status", { size = 20, color = "icon-weaker" }),
        text(if hasTasks then "Select a task" else "No task selected", {
            size = 14,
            weight = "semibold",
            color = "text-strong",
        }),
        ui.text(
            if hasTasks
                then "Choose a task in the list to see its live progress, question, result and controls."
                else "Tasks delegated by the lead will appear here with their progress and results.",
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
    })
end

local function detailPane(env: any, v: View, task: any): { UiNode }
    local nodes: { UiNode } = {}
    if task then
        local agents = boardAgents(env)
        table.insert(nodes, detailHeader(env, v, task, agents))
        local progress = progressSection(task)
        if progress then table.insert(nodes, progress) end
        local question = questionSection(task)
        if question then table.insert(nodes, question) end
        local result = resultSection(task)
        if result then table.insert(nodes, result) end
        local description = descriptionSection(task)
        if description then table.insert(nodes, description) end
        table.insert(nodes, goalSection(task))
        table.insert(nodes, ui.divider({ w = "full" }))
        table.insert(nodes, agentSection(agents, task))
        table.insert(nodes, executionSection(env, task))
        table.insert(nodes, ui.divider({ w = "full" }))
    else
        table.insert(nodes, emptyDetail(#env.tasks() > 0))
    end
    table.insert(nodes, eventList(env))
    return nodes
end

-- ------------------------------------------------------------ body shells ---

-- Forward declaration: the body shells render the error box, but it is defined
-- with the other state boxes below. Without this, a board with a stale error
-- would resolve a global here and crash.
local errorBox: (any, any, string) -> UiNode

-- Wide: a 320 point task pane and a growing detail pane, each with its own
-- scroll. The panes are siblings of one non-scrolling row, so scrolling the
-- detail never moves the task list away.
local function splitBody(env: any, v: View, showCounts: boolean): UiNode
    local task = env.selectedTask()
    local detailNodes = detailPane(env, v, task)
    local detail: { UiNode } = {}
    if env.state.error then
        table.insert(detail, errorBox(env, v, env.state.error))
    end
    for _, node in ipairs(detailNodes) do
        table.insert(detail, node)
    end
    return ui.row({
        key = "split-body",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 14,
        px = 16,
        pb = 16,
        align = "stretch",
    }, {
        ui.col({
            key = "task-pane",
            w = 320,
            shrink = false,
            h = "full",
            minH = 0,
            gap = 0,
            scrollY = true,
            pb = 4,
        }, {
            taskList(env, v, showCounts),
        }),
        ui.divider({ vertical = true, h = "full" }),
        ui.col({
            key = "detail-pane",
            grow = 1,
            shrink = true,
            minW = 0,
            h = "full",
            minH = 0,
            gap = 0,
            scrollY = true,
            pb = 4,
        }, {
            ui.col({ w = "full", maxW = 760, gap = 14 }, detail),
        }),
    })
end

-- Narrow and mobile: one vertical scroll column, task list then detail. The
-- header stays compact and the counts move into the list header.
local function stackedBody(env: any, v: View, showCounts: boolean): UiNode
    local task = env.selectedTask()
    local children: { UiNode } = {}
    if env.state.error then
        table.insert(children, errorBox(env, v, env.state.error))
    end
    table.insert(children, taskList(env, v, showCounts))
    table.insert(children, ui.divider({ w = "full" }))
    for _, node in ipairs(detailPane(env, v, task)) do
        table.insert(children, node)
    end
    return ui.col({
        key = "stacked-body",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 0,
        px = 16,
        pb = 20,
        align = "center",
        scrollY = true,
    }, {
        ui.col({ w = "full", maxW = 560, gap = 14 }, children),
    })
end

-- ------------------------------------------------------------- states -----

local function loadingBox(): UiNode
    return ui.col({ w = "full", maxW = 460, gap = 8, pad = 24, center = true }, {
        ui.loader(),
        text("Loading AgentKaban...", { size = 12, color = "text-weak" }),
    })
end

function errorBox(env: any, v: View, message: string): UiNode
    return ui.col({
        w = "full",
        gap = 8,
        pad = 14,
        radius = 6,
        fill = "status-danger-bg",
        clip = true,
        role = "alert",
        label = "AgentKaban is unavailable",
    }, {
        text("AgentKaban is unavailable", { size = 13, weight = "semibold", color = "status-danger" }),
        ui.text(message, { size = 12, color = "status-danger", wrap = true, selectable = true }),
        ui.button({
            text = "Try again",
            size = "small",
            variant = "neutral",
            w = 140,
            onPress = v:Handler(function() env.refresh() end),
        }),
    })
end

local function emptyBox(env: any, v: View, mode: string, props: PanelProps): UiNode
    local boards = boardList(env)
    local otherBoards = mode == "session" and hasOtherBoards(env, props.sessionId)
    local title = "No session board selected"
    local guidance = "Choose a session in the header, or refresh to load the board list."
    if mode == "session" then
        title = "No board for this session"
        if otherBoards then
            guidance = "Other boards in this folder are available in the all-sessions view."
        else
            guidance = "Start this session's board with the kaban tools; it will appear here."
        end
    elseif #boards == 0 then
        title = "No AgentKaban boards in this folder"
        guidance = "Start a lead session and delegate work with the kaban tools; the board will appear here."
    end

    local actions: { UiNode } = {}
    if otherBoards then
        table.insert(actions, ui.button({
            text = "View all sessions",
            size = "small",
            variant = "primary",
            w = 160,
            onPress = v:Handler(function() env.setMode("all") end),
        }))
    end
    table.insert(actions, ui.button({
        text = "Refresh",
        size = "small",
        variant = "neutral",
        w = 140,
        onPress = v:Handler(function() env.refresh() end),
    }))

    return ui.col({
        w = "full",
        maxW = 520,
        gap = 10,
        pad = 28,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        center = true,
    }, {
        ui.icon("status", { size = 20, color = "icon-weaker" }),
        text(title, { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(guidance, { size = 12, color = "text-weak", wrap = true, textAlign = "center" }),
        ui.row({ align = "center", gap = 8, wrap = true }, actions),
    })
end

local function stateBody(node: UiNode): UiNode
    return ui.col({
        w = "full",
        grow = 1,
        minH = 0,
        center = true,
        px = 16,
        pb = 20,
    }, { node })
end

-- The all mode owns its whole body: the sessions strip, the five lanes and the
-- lane scrollers all live in kanban.luau. The panel only adds the usual error
-- box above it when the board RPC failed.
local function allBody(env: any, v: View, props: PanelProps): UiNode
    local children: { UiNode } = {}
    if env.state.error then
        table.insert(children, ui.col({ w = "full", px = 16, pt = 12 }, {
            errorBox(env, v, env.state.error),
        }))
    end
    table.insert(children, kanban.render(env, v, props))
    return ui.col({ key = "all-mode-body", w = "full", grow = 1, minH = 0, gap = 0 }, children)
end

-- ------------------------------------------------------------- render -----

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local mode = currentMode(env)
    local version = table.concat({
        tostring(env.changed:Version()),
        tostring(props.placement),
        tostring(props.sessionId),
        tostring(props.width),
        tostring(props.height),
        mode,
    }, ":")
    return v:Memo("agentkaban-panel", version, function()
        local board = if mode == "all" then nil else env.selectedBoard()
        local body: UiNode

        if not env.state.loaded and not env.state.error then
            body = stateBody(loadingBox())
        elseif mode == "all" then
            body = allBody(env, v, props)
        elseif env.state.loaded and not board and not env.state.error then
            body = stateBody(emptyBox(env, v, mode, props))
        elseif not board and env.state.error then
            body = stateBody(errorBox(env, v, env.state.error))
        else
            local showHeaderCounts = props.placement ~= "mobile" and props.width >= HEADER_COUNTS_MIN_WIDTH
            local split = props.placement ~= "mobile" and props.width >= SPLIT_MIN_WIDTH
            body = if split
                then splitBody(env, v, not showHeaderCounts)
                else stackedBody(env, v, not showHeaderCounts)
        end

        return ui.col({
            w = "full",
            h = "full",
            minH = 0,
            fill = "bg-base",
            clip = true,
        }, {
            header(env, v, props),
            body,
        })
    end)
end

return view
