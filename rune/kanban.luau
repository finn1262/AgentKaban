--!strict
-- AgentKaban on OpenCode (Rune): the aggregate all-sessions kanban body.
--
-- This module renders the complete "all" mode body; the panel header stays in
-- view.luau. It is self-contained by design because view.luau requires it, so
-- it must not require view.luau back.
--
-- Layout contract:
--   * a sessions strip with one small board button per non-archived board;
--   * five status lanes (Needs you, Running, Queued, Done, Failed);
--   * wide: fixed 300 point lanes in one horizontal scroller, each lane with
--     its own vertical card scroller;
--   * narrow: the same lanes stacked in the single outer vertical scroller;
--   * every card opens its task in the specific (split) mode.

local ui = require("@opencode/ui")

local kanban = {}

local WIDE_MIN_WIDTH = 760
local LANE_WIDTH = 300
local HISTORY_LIMIT = 40

local STATUS_WORD = {
    pending = "pending",
    ready = "ready",
    running = "running",
    waiting_lead = "waiting",
    done = "done",
    failed = "failed",
    cancelled = "cancelled",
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

-- Lane order and status membership are part of the panel contract. The keys
-- are explicit so preview and test hooks can find column-waiting_lead etc.
local LANES: { any } = {
    {
        id = "waiting_lead",
        key = "column-waiting_lead",
        label = "Needs you",
        hint = "waiting on you",
        tone = "status-warning",
        statuses = { waiting_lead = true },
        history = false,
    },
    {
        id = "running",
        key = "column-running",
        label = "Running",
        hint = "in flight",
        tone = "accent",
        statuses = { running = true },
        history = false,
    },
    {
        id = "queued",
        key = "column-queued",
        label = "Queued",
        hint = "ready to start",
        tone = "status-info",
        statuses = { ready = true, pending = true },
        history = false,
    },
    {
        id = "done",
        key = "column-done",
        label = "Done",
        hint = "shipped",
        tone = "status-success",
        statuses = { done = true },
        history = true,
    },
    {
        id = "failed",
        key = "column-failed",
        label = "Failed",
        hint = "needs attention",
        tone = "status-danger",
        statuses = { failed = true, cancelled = true },
        history = true,
    },
}

-- ------------------------------------------------------------- helpers ---

local function asString(value: any): string
    if value == nil then return "" end
    if type(value) == "string" then return value end
    if type(value) == "number" or type(value) == "boolean" then return tostring(value) end
    return ""
end

local function oneLine(value: any): string
    local s = asString(value)
    return (string.gsub(s, "%s+", " "))
end

local function plural(count: number, singular: string): string
    if count == 1 then return tostring(count) .. " " .. singular end
    return tostring(count) .. " " .. singular .. "s"
end

local function dirName(path: any): string
    local name = ""
    for part in string.gmatch(asString(path), "[^\\/]+") do
        name = part
    end
    return name
end

local function shortID(id: any): string
    local value = asString(id)
    if #value <= 8 then return value end
    return string.sub(value, 1, 8)
end

local function boardName(board: any): string
    if type(board) ~= "table" then return "Board" end
    local project = asString(board.project)
    if project ~= "" then return project end
    local name = dirName(board.directory)
    if name ~= "" then return name end
    local id = shortID(board.id)
    if id ~= "" then return id end
    return "Board"
end

local function boardLabel(board: any): string
    if type(board) ~= "table" then return "unknown" end
    local status = asString(board.status)
    if status == "" then return "unknown" end
    return status
end

local function isArchivedBoard(board: any): boolean
    return type(board) == "table"
        and (board.status == "archived" or type(board.archivedAt) == "number")
end

local function statusWord(status: any): string
    local key = asString(status)
    return STATUS_WORD[key] or key
end

local function statusColor(status: any): string
    local key = asString(status)
    return STATUS_COLOR[key] or "text-weaker"
end

local function countStatus(board: any, status: string): number
    if type(board) ~= "table" or type(board.counts) ~= "table" then return 0 end
    return tonumber(board.counts[status]) or 0
end

local function boardRunning(board: any): number
    if type(board) == "table" then
        local value = tonumber(board.running)
        if value ~= nil then return value end
    end
    return countStatus(board, "running")
end

local function boardWaiting(board: any): number
    if type(board) == "table" then
        local value = tonumber(board.waitingLead)
        if value ~= nil then return value end
    end
    return countStatus(board, "waiting_lead")
end

local function boardTaskCount(board: any): number
    if type(board) ~= "table" then return 0 end
    if type(board.counts) == "table" then
        local total = 0
        for _, value in pairs(board.counts) do
            local n = tonumber(value)
            if n ~= nil then total += n end
        end
        return total
    end
    local total = 0
    for _, key in ipairs({ "running", "waitingLead", "pending", "done", "failed" }) do
        total += tonumber(board[key]) or 0
    end
    return total
end

local function envList(fn: any): { any }
    if type(fn) ~= "function" then return {} end
    local ok, value = pcall(fn)
    if ok and type(value) == "table" then return value end
    return {}
end

local function envNumber(fn: any): number
    if type(fn) ~= "function" then return 0 end
    local ok, value = pcall(fn)
    if ok and type(value) == "number" then return value end
    return 0
end

local function stringList(value: any): { string }
    local out: { string } = {}
    if type(value) == "string" then
        if value ~= "" then table.insert(out, value) end
        return out
    end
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

local function clampPercent(value: any): number?
    local n = tonumber(value)
    if n == nil then return nil end
    if n ~= n then return nil end
    if n < 0 then n = 0 end
    if n > 100 then n = 100 end
    return math.floor(n + 0.5)
end

local function epochSeconds(value: any): number?
    local n = tonumber(value)
    if n == nil then return nil end
    local seconds = n
    if math.abs(seconds) > 100000000000 then seconds = seconds / 1000 end
    return math.floor(seconds)
end

local function absoluteTime(value: any): string
    local seconds = epochSeconds(value)
    if seconds == nil then return asString(value) end
    local ok, out = pcall(function()
        return os.date("!%Y-%m-%d %H:%M UTC", seconds)
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return asString(value)
end

local function relativeTime(value: any): string
    local seconds = epochSeconds(value)
    if seconds == nil then return asString(value) end
    local delta = os.time() - seconds
    if delta < 0 then delta = 0 end
    if delta < 60 then return "just now" end
    if delta < 3600 then return tostring(math.floor(delta / 60)) .. "m ago" end
    if delta < 86400 then return tostring(math.floor(delta / 3600)) .. "h ago" end
    if delta < 86400 * 7 then return tostring(math.floor(delta / 86400)) .. "d ago" end
    local ok, out = pcall(function()
        return os.date("!%Y-%m-%d", seconds)
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return "earlier"
end

local function progressBar(percent: number, thickness: number): UiNode
    local value = clampPercent(percent) or 0
    local rest = 100 - value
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

local function agentName(agents: any, agentID: any): string
    local id = asString(agentID)
    if type(agents) == "table" then
        for _, agent in ipairs(agents) do
            if type(agent) == "table" and asString(agent.id) == id then
                local name = asString(agent.name)
                if name ~= "" then return name end
            end
        end
    end
    if id ~= "" then return id end
    return "worker"
end

local function compareEntries(a: any, b: any): boolean
    local pa = tonumber(a.task.priority) or 0
    local pb = tonumber(b.task.priority) or 0
    if pa ~= pb then return pa < pb end
    local ca = tonumber(a.task.created_at) or 0
    local cb = tonumber(b.task.created_at) or 0
    if ca ~= cb then return ca < cb end
    local ia = asString(a.task.id)
    local ib = asString(b.task.id)
    if ia ~= ib then return ia < ib end
    return asString(a.board.id) < asString(b.board.id)
end

local function sessionLabel(board: any): string
    local parts: { string } = { boardName(board) }
    local running = boardRunning(board)
    local waiting = boardWaiting(board)
    if running > 0 then table.insert(parts, tostring(running) .. " running") end
    if waiting > 0 then table.insert(parts, tostring(waiting) .. " waiting") end
    table.insert(parts, plural(boardTaskCount(board), "task"))
    return table.concat(parts, " . ")
end

-- ------------------------------------------------------------- blocks ---

local function boardChip(board: any): UiNode
    return ui.row({
        align = "center",
        gap = 4,
        px = 5,
        py = 1,
        radius = 4,
        fill = "surface-3",
        shrink = true,
        minW = 0,
        help = asString(board.directory),
    }, {
        ui.text(boardName(board), {
            size = 10,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 110,
        }),
        ui.text(shortID(board.id), {
            size = 9,
            color = "text-weaker",
            mono = true,
            noWrap = true,
        }),
    })
end

local function card(env: any, v: View, entry: any): UiNode
    local board = entry.board
    local task = entry.task
    local agents = entry.agents
    local boardID = asString(board.id)
    local taskID = asString(task.id)
    local status = asString(task.status)
    local title = asString(task.title)
    local priority = tonumber(task.priority) or 0
    local progress = task.progress
    local dim = status == "done" or status == "cancelled"

    local top: { UiNode } = {
        ui.text(taskID, {
            size = 11,
            color = "text-weaker",
            mono = true,
            noWrap = true,
        }),
        boardChip(board),
        ui.spacer({ grow = 1, minW = 4 }),
    }
    if priority > 0 then
        table.insert(top, ui.badge({ text = "priority " .. tostring(priority) }))
    end
    if task.risk == "high" then
        table.insert(top, ui.text("high risk", {
            size = 10,
            color = "status-danger",
            noWrap = true,
        }))
    end

    local meta: { UiNode } = {
        ui.text("@" .. agentName(agents, task.agent), {
            size = 11,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 150,
        }),
        ui.text(statusWord(status), {
            size = 11,
            weight = "medium",
            color = statusColor(status),
            noWrap = true,
        }),
    }
    local attempt = tonumber(task.attempt)
    if attempt ~= nil and attempt > 1 then
        table.insert(meta, ui.badge({ text = "attempt " .. tostring(attempt) }))
    end

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, top),
        ui.text(title, {
            size = 13,
            weight = "semibold",
            color = if dim then "text-weak" else "text-strong",
            wrap = true,
            selectable = true,
        }),
        ui.row({ w = "full", align = "center", gap = 6, wrap = true }, meta),
    }

    local waiting = asString(task.waiting_reason)
    if waiting ~= "" then
        table.insert(children, ui.text(waiting, {
            size = 11,
            color = "status-warning",
            wrap = true,
            selectable = true,
        }))
    end

    if type(progress) == "table" then
        local percent = clampPercent(progress.percent)
        local summary = asString(progress.summary)
        if summary ~= "" then
            local summaryRow: { UiNode } = {
                ui.text(summary, {
                    size = 11,
                    color = "text-weak",
                    truncate = true,
                    shrink = true,
                    minW = 0,
                    grow = 1,
                    help = oneLine(summary),
                }),
            }
            if percent ~= nil then
                table.insert(summaryRow, ui.text(tostring(percent) .. "%", {
                    size = 10,
                    color = "text-weaker",
                    tabular = true,
                    noWrap = true,
                }))
            end
            table.insert(children, ui.row({ w = "full", align = "center", gap = 6 }, summaryRow))
        end
        if percent ~= nil then
            table.insert(children, progressBar(percent, 3))
        end
    end

    local footer: { UiNode } = {}
    local deps = stringList(task.depends_on)
    if #deps > 0 then
        local joined = table.concat(deps, ", ")
        table.insert(footer, ui.text("after " .. joined, {
            size = 10,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
            help = "Depends on " .. joined,
        }))
    end
    table.insert(footer, ui.spacer({ grow = 1, minW = 4 }))
    local updated = task.updated_at
    if updated == nil and type(progress) == "table" then updated = progress.updated_at end
    if updated == nil then updated = task.created_at end
    table.insert(footer, ui.text(
        if updated ~= nil then "updated " .. relativeTime(updated) else "no timestamp",
        {
            size = 10,
            color = "text-weaker",
            noWrap = true,
            help = if updated ~= nil then absoluteTime(updated) else nil,
        }
    ))
    table.insert(children, ui.row({ w = "full", align = "center", gap = 6, wrap = false }, footer))

    local label = taskID .. " " .. title .. ", " .. statusWord(status)
    return ui.col({
        key = "kanban-" .. boardID .. "-" .. taskID,
        w = "full",
        gap = 6,
        pad = 10,
        radius = 6,
        fill = "surface-2",
        border = "border-weak",
        borderWidth = 1,
        hover = "surface-hover",
        clip = true,
        role = "button",
        focusable = true,
        label = label,
        help = title,
        onPress = v:Handler(function()
            env.openTask(boardID, taskID)
        end),
    }, children)
end

local function laneHeader(lane: any, count: number): UiNode
    return ui.row({ w = "full", align = "center", gap = 6 }, {
        ui.box({
            w = 3,
            minW = 3,
            h = 16,
            fill = lane.tone,
            radius = 2,
        }),
        ui.text(lane.label, {
            size = 12,
            weight = "semibold",
            color = "text-strong",
            noWrap = true,
        }),
        ui.badge({ text = tostring(count) }),
        ui.spacer({ grow = 1, minW = 4 }),
        ui.text(lane.hint, {
            size = 10,
            color = "text-weaker",
            noWrap = true,
            truncate = true,
            shrink = true,
            minW = 0,
        }),
    })
end

local function laneNode(lane: any, entries: { any }, env: any, v: View, wide: boolean): UiNode
    local count = #entries
    local shown = entries
    local more = 0
    if lane.history and count > HISTORY_LIMIT then
        shown = {}
        for index = 1, HISTORY_LIMIT do
            shown[index] = entries[index]
        end
        more = count - HISTORY_LIMIT
    end

    local cards: { UiNode } = {}
    if count == 0 then
        table.insert(cards, ui.text("Nothing here", {
            size = 11,
            color = "text-weaker",
        }))
    else
        for _, entry in ipairs(shown) do
            table.insert(cards, card(env, v, entry))
        end
        if more > 0 then
            table.insert(cards, ui.text("+" .. tostring(more) .. " more in session boards", {
                size = 10,
                color = "text-weaker",
            }))
        end
    end

    local list = ui.col({
        w = "full",
        gap = 8,
        grow = if wide then 1 else nil,
        shrink = true,
        minH = 0,
        scrollY = wide,
        pb = if wide then 4 else nil,
    }, cards)

    return ui.col({
        key = lane.key,
        w = if wide then LANE_WIDTH else "full",
        shrink = if wide then false else true,
        h = if wide then "full" else nil,
        minH = 0,
        gap = 8,
        pad = 10,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        clip = true,
    }, {
        laneHeader(lane, count),
        list,
    })
end

local function sessionsStrip(boards: { any }, env: any, v: View, narrow: boolean): UiNode
    local children: { UiNode } = {
        ui.text("Sessions", {
            size = 11,
            weight = "semibold",
            color = "text-weaker",
            noWrap = true,
        }),
        ui.text(plural(#boards, "board"), {
            size = 10,
            color = "text-weaker",
            noWrap = true,
        }),
    }
    for _, board in ipairs(boards) do
        local boardID = asString(board.id)
        table.insert(children, ui.button({
            key = "session-chip-" .. boardID,
            text = sessionLabel(board),
            size = "small",
            variant = "ghost",
            help = boardLabel(board) .. " board for " .. asString(board.directory),
            onPress = v:Handler(function()
                env.openBoard(boardID)
            end),
        }))
    end
    return ui.row({
        key = "sessions-strip",
        w = "full",
        align = "center",
        gap = 6,
        px = 16,
        pt = 12,
        wrap = narrow,
        scrollX = not narrow,
    }, children)
end

local function failureLine(count: number): UiNode
    local message
    if count == 1 then
        message = "1 session board could not be read."
    else
        message = tostring(count) .. " session boards could not be read."
    end
    return ui.row({ w = "full", align = "center", gap = 6, px = 16 }, {
        ui.box({
            w = 3,
            minW = 3,
            h = 14,
            fill = "status-warning",
            radius = 2,
        }),
        ui.text(message, {
            size = 11,
            color = "status-warning",
            wrap = true,
        }),
    })
end

local function emptyState(archivedCount: number): UiNode
    local guidance = "Start a lead session and delegate work with the kaban tools; its board will appear here."
    if archivedCount > 0 then
        guidance = "All boards in this folder are archived. Unarchive a board to see it here."
    end
    return ui.col({
        key = "kanban-all",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 12,
        center = true,
        px = 16,
        pb = 20,
    }, {
        ui.text("No sessions on the board", {
            size = 14,
            weight = "semibold",
            color = "text-strong",
        }),
        ui.text(guidance, {
            size = 12,
            color = "text-weak",
            wrap = true,
            textAlign = "center",
            maxW = 460,
        }),
    })
end

-- ------------------------------------------------------------- render ---

function kanban.render(env: any, v: View, props: PanelProps): UiNode
    local width = tonumber(props.width) or 0
    local wide = props.placement ~= "mobile" and width >= WIDE_MIN_WIDTH

    local allBoards = envList(env.boards)
    local boards: { any } = {}
    local archived = 0
    for _, board in ipairs(allBoards) do
        if type(board) == "table" then
            if isArchivedBoard(board) then
                archived += 1
            else
                table.insert(boards, board)
            end
        end
    end

    if #allBoards == 0 then return emptyState(0) end
    if #boards == 0 then return emptyState(archived) end

    local details = envList(env.allDetails)
    local entries: { any } = {}
    for _, detail in ipairs(details) do
        if type(detail) == "table" and type(detail.board) == "table" and type(detail.tasks) == "table" then
            local board = detail.board
            if not isArchivedBoard(board) then
                for _, task in ipairs(detail.tasks) do
                    if type(task) == "table" and asString(task.id) ~= "" then
                        table.insert(entries, {
                            board = board,
                            task = task,
                            agents = detail.agents,
                        })
                    end
                end
            end
        end
    end

    local grouped: { [string]: { any } } = {}
    for _, lane in ipairs(LANES) do grouped[lane.id] = {} end
    for _, entry in ipairs(entries) do
        local status = asString(entry.task.status)
        for _, lane in ipairs(LANES) do
            if lane.statuses[status] then
                table.insert(grouped[lane.id], entry)
                break
            end
        end
    end
    for _, lane in ipairs(LANES) do
        table.sort(grouped[lane.id], compareEntries)
    end

    local nodes: { UiNode } = { sessionsStrip(boards, env, v, not wide) }
    local failures = envNumber(env.allFailures)
    if failures > 0 then
        table.insert(nodes, failureLine(failures))
    end

    if wide then
        local lanes: { UiNode } = {}
        for _, lane in ipairs(LANES) do
            table.insert(lanes, laneNode(lane, grouped[lane.id], env, v, true))
        end
        table.insert(nodes, ui.row({
            key = "kanban-lanes",
            w = "full",
            grow = 1,
            minH = 0,
            gap = 12,
            px = 16,
            pb = 16,
            scrollX = true,
            wrap = false,
            align = "stretch",
        }, lanes))
        return ui.col({
            key = "kanban-all",
            w = "full",
            grow = 1,
            minH = 0,
            gap = 12,
        }, nodes)
    end

    local lanes: { UiNode } = {}
    for _, lane in ipairs(LANES) do
        table.insert(lanes, laneNode(lane, grouped[lane.id], env, v, false))
    end
    table.insert(nodes, ui.col({
        key = "kanban-lanes",
        w = "full",
        gap = 12,
        px = 16,
        pb = 20,
    }, lanes))
    return ui.col({
        key = "kanban-all",
        w = "full",
        grow = 1,
        minH = 0,
        gap = 12,
        scrollY = true,
    }, nodes)
end

return kanban
