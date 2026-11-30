--!strict
-- AgentKaban for OpenCode (Rune): a native board panel over the existing
-- agentkaban.board server RPC. The server plugin still owns the board; this
-- half only reads it and sends the same actions the Electron GUI sends.

local plugin = require("@opencode/plugin")
local api = require("@self/api")
local view = require("@self/view")

return plugin.defineWindow(function(ctx)
    local Server = ctx:GetService("Server")
    local Sessions = ctx:GetService("Sessions")
    local Layout = ctx:GetService("Layout")
    local Tabs = ctx:GetService("Tabs")
    local Dialog = ctx:GetService("Dialog")
    local Toast = ctx:GetService("Toast")

    local changed = ctx:CreateSignal()
    local state = {
        disposed = false,
        generation = 0,
        loading = false,
        loaded = false,
        busy = nil :: string?,
        error = nil :: string?,
        directory = nil :: string?,
        sessionID = nil :: string?,
        boards = {} :: { any },
        boardID = nil :: string?,
        detail = nil :: any,
        selectedTask = nil :: string?,
        summary = { boards = 0, running = 0, waitingLead = 0, done = 0, failed = 0 },
    }
    local titlebar: any = nil

    local function findBoard(list: { any }, id: string?): any?
        if not id then return nil end
        for _, board in ipairs(list) do
            if board.id == id then return board end
        end
        return nil
    end

    local function findTask(list: { any }, id: string?): any?
        if not id then return nil end
        for _, task in ipairs(list) do
            if task.id == id then return task end
        end
        return nil
    end

    local function chooseBoard(list: { any }, sessionID: string?): string?
        for _, board in ipairs(list) do
            if board.id == sessionID then return board.id end
        end
        return if list[1] then list[1].id else nil
    end

    local function pickTask(list: { any }): string?
        for _, task in ipairs(list) do
            if task.status == "waiting_lead" then return task.id end
        end
        for _, task in ipairs(list) do
            if task.status == "running" then return task.id end
        end
        for _, task in ipairs(list) do
            if task.status ~= "done" and task.status ~= "cancelled" then return task.id end
        end
        return if list[1] then list[1].id else nil
    end

    local function tasks(): { any }
        if type(state.detail) == "table" and type(state.detail.tasks) == "table" then
            return state.detail.tasks
        end
        return {}
    end

    local function events(): { any }
        if type(state.detail) == "table" and type(state.detail.events) == "table" then
            return state.detail.events
        end
        return {}
    end

    local function agents(): { any }
        if type(state.detail) == "table" and type(state.detail.agents) == "table" then
            return state.detail.agents
        end
        return {}
    end

    local function selectedBoard(): any?
        return findBoard(state.boards, state.boardID)
    end

    local function selectedTask(): any?
        return findTask(tasks(), state.selectedTask)
    end

    local function refresh(quiet: boolean?)
        if state.disposed or state.loading then return end
        if not state.directory or not state.sessionID then return end
        state.loading = true
        if not quiet then changed:Fire() end
        local generation = state.generation
        local directory = state.directory
        local sessionID = state.sessionID

        task.spawn(function()
            local ok, err = pcall(function()
                local list = api.boards(Server, directory)
                if state.disposed or generation ~= state.generation then return end
                state.boards = list

                local id = state.boardID
                if not id or not findBoard(list, id) then
                    id = chooseBoard(list, sessionID)
                end
                state.boardID = id

                if id then
                    local detail = api.board(Server, id)
                    if state.disposed or generation ~= state.generation then return end
                    state.detail = detail
                    local current = tasks()
                    if state.selectedTask and not findTask(current, state.selectedTask) then
                        state.selectedTask = nil
                    end
                    if not state.selectedTask then
                        state.selectedTask = pickTask(current)
                    end
                else
                    state.detail = nil
                    state.selectedTask = nil
                end

                state.loaded = true
                state.error = nil
            end)

            if generation == state.generation then
                if not ok then
                    state.error = tostring(err)
                end
                state.loading = false
                changed:Fire()
            end
        end)
    end

    local function ensure(props: PanelProps)
        if state.directory ~= props.directory or state.sessionID ~= props.sessionId then
            state.generation += 1
            state.directory = props.directory
            state.sessionID = props.sessionId
            state.boardID = nil
            state.detail = nil
            state.selectedTask = nil
            state.boards = {}
            state.loaded = false
            state.error = nil
            state.loading = false
            refresh(true)
        elseif not state.loaded and not state.loading and not state.error then
            refresh(true)
        end
    end

    local summaryLoading = false
    local function refreshSummary()
        local routed = Sessions:Routed()
        if routed == nil then
            state.summary = { boards = 0, running = 0, waitingLead = 0, done = 0, failed = 0 }
            if titlebar then titlebar:Refresh() end
            return
        end
        if summaryLoading then return end
        summaryLoading = true
        task.spawn(function()
            local ok, out = pcall(function()
                return api.summary(Server, routed.directory)
            end)
            if ok and type(out) == "table" then
                state.summary = out
            end
            summaryLoading = false
            if titlebar then titlebar:Refresh() end
        end)
    end

    local function act(name: string, work: () -> ())
        if state.busy then return end
        state.busy = name
        changed:Fire()
        task.spawn(function()
            local ok, err = pcall(work)
            state.busy = nil
            if ok then
                Toast:Success("AgentKaban", "Updated.")
            else
                Toast:Error("AgentKaban", tostring(err))
            end
            changed:Fire()
            refresh(true)
        end)
    end

    local function halt()
        local board = selectedBoard()
        if not board then return end
        act("halt", function()
            api.action(Server, "halt", { boardID = board.id, keep_results = true })
        end)
    end

    local function resume()
        local board = selectedBoard()
        if not board then return end
        act("resume", function()
            api.action(Server, "resume", { boardID = board.id })
        end)
    end

    local function setPreset(preset: string)
        local board = selectedBoard()
        if not board or board.preset == preset then return end
        act("preset", function()
            api.action(Server, "setPreset", { boardID = board.id, preset = preset })
        end)
    end

    local function answer(task: any)
        local question = task.question
        local text: string? = nil
        if type(question) == "table" and type(question.options) == "table" and #question.options > 0 then
            local options = {}
            for _, option in ipairs(question.options) do
                table.insert(options, { value = tostring(option), label = tostring(option) })
            end
            local initial: string? = nil
            if type(question.recommended) == "string" then
                for _, option in ipairs(options) do
                    if option.value == question.recommended then
                        initial = question.recommended
                        break
                    end
                end
            end
            text = Dialog:SelectAsync({
                title = "Answer " .. tostring(task.id),
                body = if type(question.text) == "string" then question.text else nil,
                options = options,
                value = initial,
                placeholder = "Choose an answer",
            })
        else
            text = Dialog:PromptAsync({
                title = "Answer " .. tostring(task.id),
                body = if type(question) == "table" and type(question.text) == "string" then question.text else nil,
                placeholder = "Your answer",
                confirmLabel = "Send",
            })
        end
        if text == nil then return end
        act("answer", function()
            api.action(Server, "answer", {
                boardID = state.boardID,
                taskID = task.id,
                answer = text,
            })
        end)
    end

    local function retry(task: any)
        local note = Dialog:PromptAsync({
            title = "Retry " .. tostring(task.id),
            body = tostring(task.title or ""),
            placeholder = "Optional note for the worker",
            confirmLabel = "Retry",
        })
        if note == nil then return end
        act("retry", function()
            api.action(Server, "retry", {
                boardID = state.boardID,
                taskID = task.id,
                note = note,
            })
        end)
    end

    local function cancel(task: any)
        local confirmed = Dialog:ConfirmAsync({
            title = "Cancel " .. tostring(task.id),
            body = tostring(task.title or ""),
            confirmLabel = "Cancel task",
            cancelLabel = "Keep",
        })
        if not confirmed then return end
        act("cancel", function()
            api.action(Server, "cancel", { boardID = state.boardID, taskID = task.id })
        end)
    end

    local function openWorker(task: any)
        if not task.session then return end
        local session = Sessions:Get(task.session)
        if session then
            Tabs:Open({ server = session.serverId, sessionId = session.id, focus = true })
        end
    end

    local env = {
        state = state,
        changed = changed,
        boards = function() return state.boards end,
        boardID = function() return state.boardID end,
        tasks = tasks,
        events = events,
        agents = agents,
        selectedBoard = selectedBoard,
        selectedTask = selectedTask,
        selectedTaskID = function() return state.selectedTask end,
        loading = function() return state.loading end,
        busy = function() return state.busy end,
        refresh = function() refresh(false) end,
        selectBoard = function(id: string)
            if state.boardID == id then return end
            state.boardID = id
            state.selectedTask = nil
            state.detail = nil
            state.loaded = false
            state.error = nil
            state.generation += 1
            state.loading = false
            refresh(true)
            changed:Fire()
        end,
        selectTask = function(id: string)
            if state.selectedTask == id then return end
            state.selectedTask = id
            changed:Fire()
        end,
        halt = halt,
        resume = resume,
        setPreset = setPreset,
        answer = answer,
        retry = retry,
        cancel = cancel,
        openWorker = openWorker,
    }

    ctx:AddCommand({
        id = "open",
        title = "AgentKaban: open board",
        description = "Open the delegation board for this session",
        group = "AgentKaban",
        section = "navigation",
        bind = "mod+shift+k",
        slash = { name = "kaban" },
        run = function()
            Layout:OpenPanel("main")
        end,
    })

    titlebar = ctx:AddTitlebarItem({
        id = "summary",
        show = function()
            local summary = state.summary
            local label = "AgentKaban"
            if summary and summary.waitingLead > 0 then
                label = "AgentKaban · " .. tostring(summary.waitingLead) .. " waiting"
            elseif summary and summary.running > 0 then
                label = "AgentKaban · " .. tostring(summary.running) .. " running"
            end
            return {
                label = label,
                title = "Open the AgentKaban board",
                icon = "status",
            }
        end,
        run = function()
            Layout:OpenPanel("main")
        end,
    })

    ctx:AddPanel({
        id = "main",
        title = "AgentKaban",
        description = "Session-scoped delegation board",
        icon = "status",
        width = 820,
        launcher = true,
        fallback = true,
        mobile = { title = "AgentKaban", order = 42, kind = "menu", icon = "status" },
        render = function(v, props)
            ensure(props)
            return view.render(env, v, props)
        end,
    })

    ctx.Disposing:Connect(function()
        state.disposed = true
    end)

    refreshSummary()

    Sessions.RoutedChanged:Connect(function()
        refreshSummary()
        if state.sessionID and state.directory then
            state.generation += 1
            state.loaded = false
            state.error = nil
            state.loading = false
            refresh(true)
        end
    end)

    task.spawn(function()
        while not state.disposed do
            task.wait(15)
            if state.disposed then break end
            refreshSummary()
        end
    end)

    task.spawn(function()
        while not state.disposed do
            task.wait(5)
            if state.disposed then break end
            if state.directory and state.sessionID and not state.loading then
                local panelState = Layout:PanelState("main", state.sessionID)
                if panelState == "selected" or panelState == "visible" then
                    refresh(true)
                end
            end
        end
    end)
end)
