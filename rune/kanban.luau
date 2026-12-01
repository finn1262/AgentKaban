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
--   * wide: fixed 312 point lanes in one horizontal scroller, each lane with
--     its own vertical card scroller;
--   * narrow: the same lanes stacked in the single outer vertical scroller;
--   * every card opens its task in the specific (split) mode.

local ui = require("@opencode/ui")

local kanban = {}

local WIDE_MIN_WIDTH = 760
-- Fixed lane geometry. The 300 point token is the historical baseline; the
-- polished column never lays out below 312 points, so cards keep a readable
-- measure inside the 10 point lane padding.
local LANE_WIDTH = 300
local LANE_MIN_WIDTH = 312
local LANE_PAD = 10
local CARD_WIDTH = LANE_MIN_WIDTH - LANE_PAD * 2
local LANE_GAP = 14
local NARROW_MAX_WIDTH = 560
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

-- Fill tokens for the card's left rail and progress fill. Cancelled and
-- pending stay quiet so history does not compete with live work.
local STATUS_ACCENT = {
    pending = "surface-4",
    ready = "status-info",
    running = "accent",
    waiting_lead = "status-warning",
    done = "status-success",
    failed = "status-danger",
    cancelled = "surface-4",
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
        tint = "status-warning-bg",
        empty = "No decisions are waiting on the lead.",
        statuses = { waiting_lead = true },
        history = false,
    },
    {
        id = "running",
        key = "column-running",
        label = "Running",
        hint = "in flight",
        tone = "accent",
        tint = "accent-subtle",
        empty = "Nothing is in flight right now.",
        statuses = { running = true },
        history = false,
    },
    {
        id = "queued",
        key = "column-queued",
        label = "Queued",
        hint = "ready to start",
        tone = "status-info",
        tint = "status-info-bg",
        empty = "No queued or ready work.",
        statuses = { ready = true, pending = true },
        history = false,
    },
    {
        id = "done",
        key = "column-done",
        label = "Done",
        hint = "shipped",
        tone = "status-success",
        tint = "status-success-bg",
        empty = "No finished tasks yet.",
        statuses = { done = true },
        history = true,
    },
    {
        id = "failed",
        key = "column-failed",
        label = "Failed",
        hint = "needs attention",
        tone = "status-danger",
        tint = "status-danger-bg",
        empty = "No failures to review.",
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

local function statusAccent(status: any): string
    local key = asString(status)
    return STATUS_ACCENT[key] or "surface-4"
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

local function shortName(value: any, maxLen: number): string
    local s = asString(value)
    if #s <= maxLen then return s end
    return string.sub(s, 1, maxLen - 3) .. "..."
end

local function sessionLabel(board: any): string
    local parts: { string } = { shortName(boardName(board), 26) }
    local running = boardRunning(board)
    local waiting = boardWaiting(board)
    if running > 0 then table.insert(parts, tostring(running) .. " running") end
    if waiting > 0 then table.insert(parts, tostring(waiting) .. " waiting") end
    table.insert(parts, plural(boardTaskCount(board), "task"))
    return table.concat(parts, " . ")
end

-- ------------------------------------------------------------- blocks ---

local function boardTone(board: any): string
    local status = asString(board.status)
    if status == "paused" then return "status-warning" end
    if status == "archived" then return "status-danger" end
    if status == "active" then return "status-success" end
    return "surface-4"
end

local function boardChip(board: any): UiNode
    return ui.row({
        align = "center",
        gap = 4,
        px = 6,
        py = 2,
        radius = 4,
        fill = "surface-3",
        shrink = true,
        minW = 0,
        help = boardLabel(board) .. " board for " .. asString(board.directory),
    }, {
        ui.box({ w = 5, minW = 5, h = 5, radius = 3, fill = boardTone(board) }),
        ui.text(boardName(board), {
            size = 10,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 100,
        }),
        ui.text(shortID(board.id), {
            size = 9,
            color = "text-weaker",
            mono = true,
            noWrap = true,
        }),
    })
end

local function card(env: any, v: View, entry: any, wide: boolean): UiNode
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
    local accent = statusAccent(status)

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

    local meta: { UiNode } = {
        ui.box({ w = 5, minW = 5, h = 5, radius = 3, fill = accent }),
        ui.text(statusWord(status), {
            size = 11,
            weight = "medium",
            color = statusColor(status),
            noWrap = true,
        }),
        ui.text("@" .. agentName(agents, task.agent), {
            size = 11,
            color = "text-weak",
            truncate = true,
            shrink = true,
            minW = 0,
            maxW = 140,
        }),
    }
    local attempt = tonumber(task.attempt)
    if attempt ~= nil and attempt > 1 then
        table.insert(meta, ui.badge({ text = "attempt " .. tostring(attempt) }))
    end
    if task.risk == "high" then
        table.insert(meta, ui.text("high risk", {
            size = 10,
            weight = "medium",
            color = "status-danger",
            noWrap = true,
        }))
    end

    local children: { UiNode } = {
        ui.row({ w = "full", align = "center", gap = 6, wrap = false }, top),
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
        local progressChildren: { UiNode } = {}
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
            table.insert(progressChildren, ui.row({ w = "full", align = "center", gap = 6 }, summaryRow))
        end
        if percent ~= nil then
            table.insert(progressChildren, progressBar(percent, 3))
        end
        if #progressChildren > 0 then
            table.insert(children, ui.col({ w = "full", gap = 4 }, progressChildren))
        end
    end

    table.insert(children, ui.divider({ w = "full" }))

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
            grow = 1,
            help = "Depends on " .. joined,
        }))
    else
        table.insert(footer, ui.spacer({ grow = 1, minW = 4 }))
    end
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
    table.insert(footer, ui.text("Open", {
        size = 10,
        weight = "medium",
        color = "text-weaker",
        hoverGroupColor = "text-interactive",
        noWrap = true,
        help = "Open this task in the specific session view",
    }))
    table.insert(children, ui.row({ w = "full", align = "center", gap = 6, wrap = false }, footer))

    local label = taskID .. " " .. title .. ", " .. statusWord(status) .. ", " .. boardName(board)
    return ui.row({
        key = "kanban-" .. boardID .. "-" .. taskID,
        w = if wide then CARD_WIDTH else "full",
        align = "stretch",
        gap = 0,
        radius = 6,
        fill = "surface-2",
        border = "border-weak",
        borderWidth = 1,
        hover = "surface-hover",
        press = "surface-press",
        hoverGroup = true,
        clip = true,
        cursor = "pointer",
        role = "button",
        focusable = true,
        label = label,
        help = title,
        onPress = v:Handler(function()
            env.openTask(boardID, taskID)
        end),
    }, {
        ui.box({ w = 3, minW = 3, h = "full", fill = accent }),
        ui.col({ grow = 1, shrink = true, minW = 0, gap = 8, pad = 10 }, children),
    })
end

local function laneCount(count: number, lane: any): UiNode
    local active = count > 0
    return ui.row({
        align = "center",
        justify = "center",
        minW = 20,
        px = 6,
        py = 1,
        radius = 4,
        fill = if active then lane.tint else "surface-2",
        shrink = true,
    }, {
        ui.text(tostring(count), {
            size = 10,
            weight = "semibold",
            color = if active then lane.tone else "text-weaker",
            tabular = true,
            noWrap = true,
        }),
    })
end

local function laneHeader(lane: any, count: number): UiNode
    return ui.row({ w = "full", align = "center", gap = 8 }, {
        ui.text(lane.label, {
            size = 13,
            weight = "semibold",
            color = "text-strong",
            noWrap = true,
        }),
        laneCount(count, lane),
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

-- The lane has no dashed border token, so a short run of quiet dashes states
-- the empty frame without adding noise.
local function dashRule(): UiNode
    local dashes: { UiNode } = {}
    for _ = 1, 7 do
        table.insert(dashes, ui.box({
            w = 10,
            minW = 10,
            h = 2,
            minH = 2,
            radius = 1,
            fill = "surface-4",
        }))
    end
    return ui.row({ w = "full", align = "center", justify = "center", gap = 4 }, dashes)
end

-- A dim inset callout instead of a bare line: the lane keeps its frame and
-- reads as intentionally empty rather than broken.
local function emptyLane(lane: any): UiNode
    return ui.col({
        w = "full",
        gap = 5,
        pad = 10,
        radius = 6,
        fill = "surface-2",
        border = "border-weak",
        borderWidth = 1,
        center = true,
    }, {
        dashRule(),
        ui.text("Nothing here", {
            size = 11,
            weight = "medium",
            color = "text-weak",
        }),
        ui.text(lane.empty, {
            size = 10,
            color = "text-weaker",
            wrap = true,
            textAlign = "center",
        }),
    })
end

local function laneNode(lane: any, entries: { any }, env: any, v: View, wide: boolean): UiNode
    local count = #entries
    local shown = entries
    local more = 0
    if lane.history and count > HISTORY_LIMIT then
        shown = {}
        local first = count - HISTORY_LIMIT + 1
        for index = first, count do
            table.insert(shown, entries[index])
        end
        more = count - HISTORY_LIMIT
    end

    local cards: { UiNode } = {}
    if count == 0 then
        table.insert(cards, emptyLane(lane))
    else
        for _, entry in ipairs(shown) do
            table.insert(cards, card(env, v, entry, wide))
        end
        if more > 0 then
            table.insert(cards, ui.text("+" .. tostring(more) .. " more in session boards", {
                size = 10,
                color = "text-weaker",
            }))
        end
    end

    local header = ui.col({
        w = "full",
        gap = 8,
        px = LANE_PAD,
        pt = 9,
        pb = 8,
    }, {
        laneHeader(lane, count),
        ui.box({ w = "full", h = 1, minH = 1, fill = "border-weak" }),
    })

    local list = ui.col({
        w = "full",
        gap = 8,
        grow = if wide then 1 else nil,
        shrink = true,
        minH = 0,
        scrollY = wide,
        px = LANE_PAD,
        pt = 8,
        pb = 10,
    }, cards)

    return ui.col({
        key = lane.key,
        w = if wide then LANE_WIDTH else "full",
        minW = if wide then LANE_MIN_WIDTH else nil,
        maxW = if wide then nil else NARROW_MAX_WIDTH,
        shrink = if wide then false else true,
        h = if wide then "full" else nil,
        minH = 0,
        gap = 0,
        radius = 8,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
        clip = true,
    }, {
        ui.box({ w = "full", h = 3, minH = 3, fill = lane.tone }),
        header,
        list,
    })
end

local function sessionsStrip(boards: { any }, env: any, v: View, narrow: boolean, sessionID: any): UiNode
    local currentID = asString(sessionID)
    local children: { UiNode } = {
        ui.text("Sessions", {
            size = 11,
            weight = "semibold",
            color = "text-weak",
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
        local current = currentID ~= "" and boardID == currentID
        local label = sessionLabel(board)
        if current then label = "current . " .. label end
        local help = boardLabel(board) .. " board for " .. asString(board.directory)
        if current then help = "This session's board. " .. help end
        table.insert(children, ui.button({
            key = "session-chip-" .. boardID,
            text = label,
            size = "small",
            variant = if current then "outline" else "ghost",
            pressed = current,
            help = help,
            onPress = v:Handler(function()
                env.openBoard(boardID)
            end),
        }))
    end
    return ui.row({
        key = "sessions-strip",
        w = "full",
        align = "center",
        gap = 8,
        px = 16,
        pt = 12,
        pb = 2,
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
    return ui.col({ w = "full", px = 16 }, {
        ui.row({
            w = "full",
            align = "center",
            gap = 8,
            px = 10,
            py = 8,
            radius = 6,
            fill = "status-warning-bg",
        }, {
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
        ui.col({
            w = "full",
            maxW = 480,
            gap = 8,
            pad = 28,
            radius = 8,
            fill = "surface-1",
            border = "border-weak",
            borderWidth = 1,
            center = true,
        }, {
            ui.icon("status", { size = 20, color = "icon-weaker" }),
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
                maxW = 420,
            }),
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

    local nodes: { UiNode } = { sessionsStrip(boards, env, v, not wide, props.sessionId) }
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
            gap = LANE_GAP,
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
        align = "center",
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
