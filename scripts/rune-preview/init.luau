--!strict
-- Dev-only preview half for the Rune panel. scripts/preview-rune-panel.mjs
-- copies this folder plus rune/view.luau and rune/kanban.luau into a temporary
-- plugin and points the Rune desktop at it. It never talks to the OpenCode
-- server.
local plugin = require("@opencode/plugin")
local view = require("@self/view")
local data = require("@self/data")

return plugin.defineWindow(function(ctx)
    local Layout = ctx:GetService("Layout")
    local width = tonumber(data.width) or 1000
    local boards: { any } = data.boards or { data.board }
    local details: { any } = data.allDetails or {}
    local mode = data.mode or "session"
    local selectedBoardID = data.board.id
    local selectedTaskID: string? = data.selectedTaskID
    local version = 1

    local function noop() end

    local function findBoard(boardID: string): any?
        for _, item in ipairs(boards) do
            if type(item) == "table" and item.id == boardID then return item end
        end
        return nil
    end

    local function findDetail(boardID: string): any?
        for _, item in ipairs(details) do
            if type(item) == "table" and type(item.board) == "table" and item.board.id == boardID then
                return item
            end
        end
        return nil
    end

    local function activeBoard(): any
        return findBoard(selectedBoardID) or data.board
    end

    local function activeTasks(): { any }
        local detail = findDetail(selectedBoardID)
        if detail ~= nil and type(detail.tasks) == "table" then return detail.tasks end
        if selectedBoardID == data.board.id then return data.tasks end
        return {}
    end

    local function selectedTask(): any?
        for _, task in ipairs(activeTasks()) do
            if task.id == selectedTaskID then return task end
        end
        return nil
    end

    local function resetTask()
        local tasks = activeTasks()
        selectedTaskID = if #tasks > 0 then tasks[1].id else nil
    end

    local function selectBoard(boardID: string)
        if findBoard(boardID) == nil then return end
        selectedBoardID = boardID
        mode = "specific"
        resetTask()
        version += 1
    end

    local function selectTask(taskID: string)
        selectedTaskID = taskID
        version += 1
    end

    local function setMode(nextMode: string)
        if nextMode ~= "session" and nextMode ~= "all" and nextMode ~= "specific" then return end
        if nextMode == mode then return end
        mode = nextMode
        if nextMode == "specific" and findBoard(selectedBoardID) == nil then
            selectedBoardID = data.board.id
        end
        version += 1
    end

    local function openBoard(boardID: string)
        if findBoard(boardID) == nil then return end
        mode = "specific"
        selectedBoardID = boardID
        resetTask()
        version += 1
    end

    local function openTask(boardID: string, taskID: string)
        if findBoard(boardID) == nil then return end
        mode = "specific"
        selectedBoardID = boardID
        selectedTaskID = taskID
        version += 1
    end

    local env = {
        state = { loaded = true, error = nil },
        changed = { Version = function() return version end },
        mode = function() return mode end,
        boards = function() return boards end,
        boardID = function() return selectedBoardID end,
        allDetails = function() return details end,
        allFailures = function() return data.allFailures or 0 end,
        tasks = activeTasks,
        events = function()
            local detail = findDetail(selectedBoardID)
            if detail ~= nil and type(detail.events) == "table" then return detail.events end
            return data.events
        end,
        agents = function()
            local detail = findDetail(selectedBoardID)
            if detail ~= nil and type(detail.agents) == "table" then return detail.agents end
            return data.agents
        end,
        selectedBoard = activeBoard,
        selectedTask = selectedTask,
        selectedTaskID = function() return selectedTaskID end,
        loading = function() return false end,
        busy = function() return nil end,
        refresh = noop,
        halt = noop,
        resume = noop,
        setPreset = noop,
        answer = noop,
        retry = noop,
        cancel = noop,
        openWorker = noop,
        selectBoard = selectBoard,
        selectTask = selectTask,
        setMode = setMode,
        openBoard = openBoard,
        openTask = openTask,
    }

    ctx:AddTitlebarItem({
        id = "summary",
        show = function()
            return { label = "AgentKaban preview", title = "Open the AgentKaban preview", icon = "status" }
        end,
        run = function()
            Layout:ResizeSide(width)
            Layout:OpenPanel("main")
        end,
    })

    ctx:AddPanel({
        id = "main",
        title = "AgentKaban preview",
        description = "Headless preview of the Rune AgentKaban panel",
        icon = "status",
        width = width,
        launcher = true,
        fallback = true,
        render = function(v, props)
            return view.render(env, v, props)
        end,
    })
end)
