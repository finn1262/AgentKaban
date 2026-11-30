--!strict
-- The AgentKaban panel: the board's counts and tasks, the selected task's question,
-- result and controls, and the recent event stream.

local ui = require("@opencode/ui")

local view = {}

local STATUS_LABEL = {
    pending = "Pending",
    ready = "Ready",
    running = "Running",
    waiting_lead = "Waiting for lead",
    done = "Done",
    failed = "Failed",
    cancelled = "Cancelled",
}

local STATUS_TONE = {
    running = "accent",
    waiting_lead = "warning",
    done = "success",
    failed = "danger",
    cancelled = "danger",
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

local function dirName(path: any): string
    local value = tostring(path or "")
    local name = ""
    for part in string.gmatch(value, "[^\\/]+") do
        name = part
    end
    return name
end

local function shortID(id: any): string
    local value = tostring(id or "")
    if #value <= 10 then return value end
    return string.sub(value, 1, 8)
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
-- updated_at are optional.
local function taskProgress(task: any): any?
    local progress = task.progress
    if type(progress) ~= "table" then return nil end
    return progress
end

local function shortText(value: any, maxLen: number): string
    local s = tostring(value or "")
    s = string.gsub(s, "%s+", " ")
    if #s > maxLen then return string.sub(s, 1, maxLen - 1) .. "…" end
    return s
end

local function clampPercent(value: any): number?
    local n = tonumber(value)
    if n == nil then return nil end
    if n ~= n then return nil end -- NaN
    if n < 0 then n = 0 end
    if n > 100 then n = 100 end
    return math.floor(n + 0.5)
end

-- TaskProgress.updated_at is epoch milliseconds (accept seconds defensively).
local function formatTime(value: any): string
    local n = tonumber(value)
    if n == nil then return tostring(value or "") end
    local seconds = n
    if math.abs(seconds) > 100000000000 then seconds = seconds / 1000 end
    local ok, out = pcall(function()
        return os.date("!%Y-%m-%d %H:%M:%S UTC", math.floor(seconds))
    end)
    if ok and type(out) == "string" and out ~= "" then return out end
    return tostring(value)
end

local function modelLabel(model: any): string
    if type(model) ~= "table" then return "" end
    local provider = tostring(model.providerID or model.provider or "")
    local id = tostring(model.id or model.model or "")
    local variant = tostring(model.variant or "")
    local base = ""
    if provider ~= "" and id ~= "" then
        base = provider .. "/" .. id
    elseif id ~= "" then
        base = id
    elseif provider ~= "" then
        base = provider
    end
    if variant ~= "" then base = base .. " · " .. variant end
    return base
end

local function infoRow(label: string, value: string): UiNode
    return ui.row({ w = "full", gap = 6, align = "start" }, {
        ui.text(label, { size = 11, color = "text-weaker", noWrap = true, w = 76 }),
        ui.text(value, { size = 12, color = "text-weak", wrap = true, grow = 1, shrink = true, minW = 0, selectable = true }),
    })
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

local function header(env: any, v: View): UiNode
    local board = env.selectedBoard()
    local top = {
        text("AgentKaban", { size = 15, weight = "semibold", color = "text-strong" }),
    }
    if board then
        table.insert(top, boardPill(board.status))
    end
    table.insert(top, ui.spacer({ grow = 1 }))
    table.insert(top, ui.button({
        text = "Refresh",
        size = "small",
        variant = "ghost",
        loading = env.loading(),
        onPress = v:Handler(function() env.refresh() end),
    }))
    if board then
        local paused = board.status == "paused"
        table.insert(top, ui.button({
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

    local bottom = {
        text(
            if board then boardName(board) else "No board in this folder",
            { size = 12, color = "text-weak", truncate = true, shrink = true, minW = 0, grow = 1 }
        ),
    }
    if board then
        table.insert(bottom, text("preset " .. tostring(board.preset), { size = 12, color = "text-weaker" }))
        if board.status == "paused" and type(board.pausedReason) == "string" and board.pausedReason ~= "" then
            table.insert(bottom, text("paused: " .. board.pausedReason, {
                size = 12,
                color = "status-warning",
                truncate = true,
                shrink = true,
                minW = 0,
            }))
        end
    end

    return ui.col({ w = "full", gap = 8, px = 16, pt = 14, pb = 10 }, {
        ui.row({ w = "full", align = "center", gap = 8 }, top),
        ui.row({ w = "full", align = "center", gap = 10 }, bottom),
        ui.divider({ w = "full" }),
    })
end

local function boardPicker(env: any, v: View): UiNode?
    local boards = env.boards()
    if #boards <= 1 then return nil end
    local options = {}
    for _, board in ipairs(boards) do
        table.insert(options, {
            value = tostring(board.id),
            label = boardName(board) .. " · " .. boardLabel(board.status) .. " · " .. shortID(board.id),
        })
    end
    return ui.select({
        key = "board-picker",
        w = "full",
        value = env.boardID(),
        options = options,
        onChange = v:Handler(function(event)
            if event.value then env.selectBoard(event.value) end
        end),
    })
end

local function counts(env: any, v: View): UiNode?
    local board = env.selectedBoard()
    if not board then return nil end
    local tasks = env.tasks()
    local items = {
        ui.badge({ text = tostring(#tasks) .. " tasks" }),
        ui.badge({ text = tostring(board.running or 0) .. " running" }),
        ui.badge({ text = tostring(board.waitingLead or 0) .. " waiting" }),
        ui.badge({ text = tostring(board.done or 0) .. " done" }),
        ui.badge({ text = tostring(board.failed or 0) .. " failed" }),
        ui.spacer({ grow = 1 }),
        ui.select({
            key = "preset",
            w = 150,
            value = board.preset,
            options = {
                { value = "strict", label = "Strict" },
                { value = "balanced", label = "Balanced" },
                { value = "autonomous", label = "Autonomous" },
            },
            onChange = v:Handler(function(event)
                if event.value then env.setPreset(event.value) end
            end),
        }),
    }
    return ui.row({ w = "full", gap = 6, wrap = true, align = "center" }, items)
end

local function taskRow(env: any, v: View, task: any): UiNode
    local selected = env.selectedTaskID() == task.id
    local top = {
        statusPill(task.status),
        ui.text(tostring(task.id or ""), { size = 12, color = "text-weaker", mono = true, noWrap = true }),
        ui.text(tostring(task.title or ""), {
            size = 13,
            weight = "medium",
            color = "text-strong",
            truncate = true,
            shrink = true,
            minW = 0,
            grow = 1,
        }),
    }
    if type(task.attempt) == "number" and task.attempt > 1 then
        table.insert(top, ui.badge({ text = "attempt " .. tostring(task.attempt) }))
    end
    if task.risk == "high" then
        table.insert(top, ui.badge({ text = "high risk" }))
    end

    local meta = {
        text(agentName(boardAgents(env), task.agent, "worker"), { size = 12, color = "text-weak" }),
    }
    if task.waiting_reason then
        table.insert(meta, text("· " .. tostring(task.waiting_reason), { size = 12, color = "status-warning" }))
    end
    if type(task.depends_on) == "table" and #task.depends_on > 0 then
        table.insert(meta, ui.text("after " .. table.concat(task.depends_on, ", "), {
            size = 12,
            color = "text-weaker",
            truncate = true,
            shrink = true,
            minW = 0,
        }))
    end

    local children = {
        ui.row({ w = "full", align = "center", gap = 8 }, top),
        ui.row({ w = "full", align = "center", gap = 8 }, meta),
    }

    -- Short live progress summary (task.progress) when the worker reports one.
    local progress = taskProgress(task)
    if progress ~= nil then
        local summary = shortText(progress.summary, 90)
        if summary ~= "" then
            local line = { text("· " .. summary, {
                size = 12,
                color = "text-weak",
                truncate = true,
                shrink = true,
                minW = 0,
                grow = 1,
            }) }
            local percent = clampPercent(progress.percent)
            if percent ~= nil then
                table.insert(line, ui.badge({ text = tostring(percent) .. "%" }))
            end
            if type(progress.step) == "string" and progress.step ~= "" then
                table.insert(line, text(shortText(progress.step, 40), { size = 11, color = "text-weaker", noWrap = true }))
            end
            table.insert(children, ui.row({ w = "full", align = "center", gap = 6 }, line))
        end
    end

    return ui.col({
        key = "task-" .. tostring(task.id),
        w = "full",
        gap = 5,
        pad = 10,
        radius = 6,
        fill = if selected then "surface-selected" else "surface-1",
        border = "border-weak",
        borderWidth = 1,
        hover = "surface-hover",
        role = "button",
        focusable = true,
        onPress = v:Handler(function() env.selectTask(task.id) end),
    }, children)
end

local function taskList(env: any, v: View): UiNode
    local tasks = env.tasks()
    local children = {
        text("Tasks", { size = 12, weight = "semibold", color = "text-weaker" }),
    }
    if #tasks == 0 then
        table.insert(children, text("No tasks delegated yet.", { size = 12, color = "text-weaker" }))
        return ui.col({ w = "full", gap = 6 }, children)
    end
    for _, task in ipairs(tasks) do
        table.insert(children, taskRow(env, v, task))
    end
    return ui.col({ w = "full", gap = 6 }, children)
end

local function resultCard(task: any): UiNode?
    local result = task.result
    if type(result) ~= "table" then return nil end
    local children = {
        text("Result", { size = 12, weight = "semibold", color = "text-weak" }),
    }
    if type(result.digest) == "string" and result.digest ~= "" then
        table.insert(children, ui.text(result.digest, { size = 13, color = "text-strong", wrap = true }))
    end
    if type(result.summary) == "string" and result.summary ~= "" then
        table.insert(children, ui.text(result.summary, {
            size = 12,
            color = "text-weak",
            wrap = true,
            selectable = true,
        }))
    end
    if type(result.changes) == "table" and #result.changes > 0 then
        local rows = {}
        for _, change in ipairs(result.changes) do
            table.insert(rows, ui.text(tostring(change.op or "") .. " " .. tostring(change.path or ""), {
                size = 12,
                mono = true,
                color = "text-weak",
                truncate = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end
    if type(result.verification) == "table" and #result.verification > 0 then
        local rows = {}
        for _, check in ipairs(result.verification) do
            table.insert(rows, ui.text((if check.ok then "✓ " else "✗ ") .. tostring(check.check or ""), {
                size = 12,
                color = if check.ok then "status-success" else "status-danger",
                wrap = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 2 }, rows))
    end
    return ui.col({
        w = "full",
        gap = 8,
        pad = 12,
        radius = 6,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, children)
end

local function questionCard(env: any, v: View, task: any): UiNode?
    local question = task.question
    if type(question) ~= "table" or type(question.text) ~= "string" then return nil end
    local children = {
        text("Question", { size = 12, weight = "semibold", color = "status-warning" }),
        ui.text(question.text, { size = 13, color = "text-base", wrap = true, selectable = true }),
    }
    if type(question.options) == "table" and #question.options > 0 then
        local options = {}
        for _, option in ipairs(question.options) do
            table.insert(options, ui.badge({ text = tostring(option) }))
        end
        table.insert(children, ui.row({ w = "full", gap = 6, wrap = true }, options))
    end
    if question.recommended then
        table.insert(children, text("Recommended: " .. tostring(question.recommended), {
            size = 12,
            color = "text-weak",
        }))
    end
    if task.status == "waiting_lead" then
        table.insert(children, ui.button({
            text = "Answer question",
            size = "small",
            variant = "primary",
            onPress = v:Handler(function() env.answer(task) end),
        }))
    end
    return ui.col({
        w = "full",
        gap = 8,
        pad = 12,
        radius = 6,
        fill = "status-warning-bg",
        border = "status-warning",
        borderWidth = 1,
    }, children)
end

-- Live progress card: "Doing now" with summary, step, percent and updated time.
local function progressCard(task: any): UiNode?
    local progress = taskProgress(task)
    if progress == nil then return nil end
    local children = {
        text("Doing now", { size = 12, weight = "semibold", color = "text-strong" }),
    }
    local summary = tostring(progress.summary or "")
    if summary ~= "" then
        table.insert(children, ui.text(summary, { size = 13, color = "text-base", wrap = true, selectable = true }))
    end
    local percent = clampPercent(progress.percent)
    if type(progress.step) == "string" and progress.step ~= "" then
        table.insert(children, infoRow("Step", progress.step))
    end
    if percent ~= nil then
        table.insert(children, infoRow("Percent", tostring(percent) .. "%"))
    end
    if progress.updated_at ~= nil then
        table.insert(children, ui.text("Updated " .. formatTime(progress.updated_at), {
            size = 11,
            color = "text-weaker",
        }))
    end
    return ui.col({
        w = "full",
        gap = 6,
        pad = 12,
        radius = 6,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, children)
end

-- Agent card: id / name / mode / model / description for the assigned agent,
-- resolved from the board.agents array with a fallback to task.agent.
local function agentCard(agents: { any }, task: any): UiNode
    local agentID = tostring(task.agent or "")
    local agent = findAgent(agents, task.agent)
    local name = agentName(agents, task.agent, "worker")
    local children = {
        text("Agent", { size = 12, weight = "semibold", color = "text-weak" }),
    }
    table.insert(children, infoRow("Name", name))
    local shownID = agentID
    if agent ~= nil and type(agent.id) == "string" and agent.id ~= "" then shownID = agent.id end
    table.insert(children, infoRow("Id", if shownID ~= "" then shownID else "—"))
    local mode = ""
    if agent ~= nil and type(agent.mode) == "string" then mode = agent.mode end
    table.insert(children, infoRow("Mode", if mode ~= "" then mode else "—"))
    local model = ""
    if agent ~= nil then model = modelLabel(agent.model) end
    table.insert(children, infoRow("Model", if model ~= "" then model else "—"))
    local description = ""
    if agent ~= nil and type(agent.description) == "string" then description = agent.description end
    table.insert(children, infoRow("Description", if description ~= "" then description else "No description"))
    return ui.col({
        w = "full",
        gap = 5,
        pad = 12,
        radius = 6,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, children)
end

-- Compact per-agent board summary: agent name plus running/done task counts.
local function agentSummary(env: any): UiNode?
    local agents = boardAgents(env)
    local tasks = env.tasks()
    local order = {}
    local rows = {}
    local function bucket(key: string, name: string)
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
    table.sort(order, function(a, b)
        local ra, rb = rows[a], rows[b]
        if ra.name == rb.name then return a < b end
        return ra.name < rb.name
    end)
    local children = {
        text("Agents", { size = 12, weight = "semibold", color = "text-weaker" }),
    }
    for _, key in ipairs(order) do
        local row = rows[key]
        table.insert(children, ui.row({ w = "full", align = "center", gap = 6 }, {
            text(row.name, { size = 12, color = "text-weak", truncate = true, shrink = true, minW = 0, grow = 1 }),
            ui.badge({ text = tostring(row.running) .. " running" }),
            ui.badge({ text = tostring(row.done) .. " done" }),
        }))
    end
    return ui.col({
        w = "full",
        gap = 5,
        pad = 10,
        radius = 6,
        fill = "surface-1",
        border = "border-weak",
        borderWidth = 1,
    }, children)
end

local function taskDetail(env: any, v: View, task: any): UiNode
    local agents = boardAgents(env)
    local children = {
        ui.row({ w = "full", align = "center", gap = 8 }, {
            ui.text(tostring(task.id or ""), { mono = true, size = 12, color = "text-weaker", noWrap = true }),
            ui.text(tostring(task.title or ""), {
                size = 14,
                weight = "semibold",
                color = "text-strong",
                grow = 1,
                shrink = true,
                minW = 0,
                wrap = true,
            }),
            statusPill(task.status),
        }),
    }
    -- Optional lead-facing task description, distinct from the goal.
    if type(task.description) == "string" and task.description ~= "" then
        table.insert(children, ui.col({ w = "full", gap = 2 }, {
            text("Description", { size = 11, weight = "semibold", color = "text-weaker" }),
            ui.text(task.description, { size = 13, color = "text-base", wrap = true, selectable = true }),
        }))
    end
    table.insert(children, ui.col({ w = "full", gap = 2 }, {
        text("Goal", { size = 11, weight = "semibold", color = "text-weaker" }),
        ui.text(tostring(task.goal or ""), {
            size = 13,
            color = "text-base",
            wrap = true,
            selectable = true,
        }),
    }))
    table.insert(children, ui.row({ w = "full", gap = 6, wrap = true }, {
        ui.badge({ text = "priority " .. tostring(task.priority or 0) }),
        ui.badge({ text = tostring(task.isolation or "shared") }),
        ui.badge({ text = tostring(task.autonomy or "assume") }),
        ui.badge({ text = "agent " .. agentName(agents, task.agent, "worker") }),
    }))
    if type(task.depends_on) == "table" and #task.depends_on > 0 then
        table.insert(children, text("Depends on: " .. table.concat(task.depends_on, ", "), {
            size = 12,
            color = "text-weak",
            wrap = true,
        }))
    end

    local progress = progressCard(task)
    if progress then table.insert(children, progress) end
    table.insert(children, agentCard(agents, task))

    local question = questionCard(env, v, task)
    if question then table.insert(children, question) end
    local result = resultCard(task)
    if result then table.insert(children, result) end

    local actions = {}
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
    if #actions > 0 then
        table.insert(children, ui.row({ w = "full", gap = 8, wrap = true }, actions))
    end

    return ui.col({
        w = "full",
        gap = 10,
        pad = 14,
        radius = 8,
        fill = "surface-2",
        border = "border-strong",
        borderWidth = 1,
    }, children)
end

local function eventList(env: any): UiNode
    local list = env.events()
    local children = {
        text("Recent events", { size = 12, weight = "semibold", color = "text-weaker" }),
    }
    if #list == 0 then
        table.insert(children, text("No events yet.", { size = 12, color = "text-weaker" }))
        return ui.col({ w = "full", gap = 6 }, children)
    end
    local first = math.max(1, #list - 9)
    for index = #list, first, -1 do
        local event = list[index]
        local top = {
            ui.text("#" .. tostring(event.seq or 0), {
                size = 11,
                color = "text-weaker",
                mono = true,
                noWrap = true,
            }),
            ui.badge({ text = tostring(event.type or "event") }),
        }
        if event.task then
            table.insert(top, ui.text(tostring(event.task), {
                size = 11,
                color = "text-weaker",
                mono = true,
                noWrap = true,
            }))
        end
        table.insert(children, ui.col({ w = "full", gap = 3, py = 3 }, {
            ui.row({ w = "full", align = "center", gap = 6 }, top),
            ui.text(tostring(event.text or ""), {
                size = 12,
                color = "text-weak",
                truncate = true,
                help = tostring(event.text or ""),
            }),
        }))
    end
    return ui.col({ w = "full", gap = 6 }, children)
end

local function loadingBox(): UiNode
    return ui.col({ w = "full", gap = 8, pad = 24, center = true }, {
        ui.loader(),
        text("Loading AgentKaban…", { size = 12, color = "text-weak" }),
    })
end

local function errorBox(env: any, v: View, message: string): UiNode
    return ui.col({
        w = "full",
        gap = 8,
        pad = 14,
        radius = 6,
        fill = "status-danger-bg",
        border = "status-danger",
        borderWidth = 1,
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

local function emptyBox(env: any, v: View): UiNode
    return ui.col({ w = "full", gap = 10, pad = 28, center = true }, {
        text("No AgentKaban board in this folder", { size = 14, weight = "semibold", color = "text-strong" }),
        ui.text(
            "Start a lead session and delegate work with the kaban tools; the board will appear here.",
            { size = 12, color = "text-weak", wrap = true, textAlign = "center" }
        ),
        ui.button({
            text = "Refresh",
            size = "small",
            variant = "neutral",
            w = 140,
            onPress = v:Handler(function() env.refresh() end),
        }),
    })
end

function view.render(env: any, v: View, props: PanelProps): UiNode?
    local version = tostring(env.changed:Version()) .. ":" .. tostring(props.placement) .. ":" .. tostring(props.sessionId)
    return v:Memo("agentkaban-panel", version, function()
        local body: { UiNode } = {}
        local board = env.selectedBoard()
        local task = env.selectedTask()

        if env.state.error then
            table.insert(body, errorBox(env, v, env.state.error))
        end
        if not env.state.loaded and not env.state.error then
            table.insert(body, loadingBox())
        end
        if env.state.loaded and not board and not env.state.error then
            table.insert(body, emptyBox(env, v))
        end
        if board then
            local picker = boardPicker(env, v)
            if picker then table.insert(body, picker) end
            local countRow = counts(env, v)
            if countRow then table.insert(body, countRow) end
            local agentsRow = agentSummary(env)
            if agentsRow then table.insert(body, agentsRow) end

            local list = taskList(env, v)
            local detail = if task then taskDetail(env, v, task) else nil
            local events = eventList(env)
            if detail and props.placement ~= "mobile" then
                table.insert(body, ui.row({ w = "full", gap = 12, align = "start" }, {
                    ui.col({ w = 300, shrink = false, gap = 8 }, { list }),
                    ui.col({ grow = 1, shrink = true, minW = 0, gap = 12 }, { detail, events }),
                }))
            else
                table.insert(body, list)
                if detail then table.insert(body, detail) end
                table.insert(body, events)
            end
        end

        return ui.col({ w = "full", h = "full", fill = "bg-base" }, {
            header(env, v),
            ui.col({ w = "full", grow = 1, minH = 0, gap = 12, px = 16, pb = 20, scrollY = true }, body),
        })
    end)
end

return view
