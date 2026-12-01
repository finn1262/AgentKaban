--!strict
-- Dev-only preview half for the Rune panel. scripts/preview-rune-panel.mjs
-- copies this folder plus rune/view.luau into a temporary plugin and points the
-- Rune desktop at it. It never talks to the OpenCode server.
local plugin = require("@opencode/plugin")
local view = require("@self/view")
local data = require("@self/data")

return plugin.defineWindow(function(ctx)
    local Layout = ctx:GetService("Layout")
    local width = tonumber(data.width) or 1000

    local function noop() end

    local function selectedTask(): any?
        for _, task in ipairs(data.tasks) do
            if task.id == data.selectedTaskID then return task end
        end
        return nil
    end

    local env = {
        state = { loaded = true, error = nil },
        changed = { Version = function() return 1 end },
        boards = function() return { data.board } end,
        boardID = function() return data.board.id end,
        tasks = function() return data.tasks end,
        events = function() return data.events end,
        agents = function() return data.agents end,
        selectedBoard = function() return data.board end,
        selectedTask = selectedTask,
        selectedTaskID = function() return data.selectedTaskID end,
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
        selectBoard = noop,
        selectTask = noop,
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
