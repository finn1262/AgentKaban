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
        mode = "session" :: string,
        boardID = nil :: string?,
        specificBoardID = nil :: string?,
        detail = nil :: any,
        allDetails = {} :: { any },
        allFailures = 0 :: number,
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

    local function isArchived(board: any): boolean
        return type(board) == "table" and (board.status == "archived" or type(board.archivedAt) == "number")
    end

    -- Session mode is strict: only the board owned by this session, never a
    -- fallback. Specific mode may fall back to the session board, then the
    -- first live board, then the first board.
    local function chooseSessionBoard(list: { any }, sessionID: string?): string?
        local board = findBoard(list, sessionID)
        return if board then board.id else nil
    end

    local function chooseSpecificBoard(list: { any }, sessionID: string?): string?
        local current = findBoard(list, state.specificBoardID) or findBoard(list, state.boardID)
        if current then return current.id end
        local sessionBoard = findBoard(list, sessionID)
        if sessionBoard then return sessionBoard.id end
        for _, board in ipairs(list) do
            if not isArchived(board) then return board.id end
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

                if state.mode == "all" then
                    -- Aggregate every non-archived board in RPC order. A failure
                    -- only counts; it must not replace the boards that loaded.
                    state.detail = nil
                    local details = {}
                    local failures = 0
                    local live = 0
                    local firstError: any = nil
                    for _, board in ipairs(list) do
                        if not isArchived(board) then
                            live += 1
                            local detailOk, detail = pcall(api.board, Server, board.id)
                            if state.disposed or generation ~= state.generation then return end
                            if detailOk and type(detail) == "table" then
                                table.insert(details, detail)
                            else
                                failures += 1
                                if firstError == nil then firstError = detail end
                            end
                        end
                    end
                    state.allDetails = details
                    state.allFailures = failures
                    if live > 0 and #details == 0 then
                        state.error = tostring(firstError or "All session boards failed to load")
                    else
                        state.error = nil
                    end
                    state.loaded = true
                else
                    state.allDetails = {}
                    state.allFailures = 0
                    local id = state.boardID
                    if state.mode == "session" then
                        id = chooseSessionBoard(list, sessionID)
                    else
                        id = chooseSpecificBoard(list, sessionID)
                        state.specificBoardID = id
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
                end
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
            state.mode = "session"
            state.boardID = nil
            state.specificBoardID = nil
            state.detail = nil
            state.allDetails = {}
            state.allFailures = 0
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

    -- Invalidate any in-flight refresh, then let refresh pick a board for the
    -- current mode. No board data is mutated here; refresh owns every RPC read.
    local function resetView()
        state.generation += 1
        state.loading = false
        state.detail = nil
        state.loaded = false
        state.error = nil
    end

    local function setMode(mode: string)
        if mode ~= "session" and mode ~= "all" and mode ~= "specific" then return end
        if state.mode == mode then return end
        if mode == "specific" and state.boardID ~= nil and not findBoard(state.boards, state.boardID) then
            state.boardID = nil
        end
        state.mode = mode
        resetView()
        refresh(true)
        changed:Fire()
    end

    local function openBoard(boardID: string)
        state.mode = "specific"
        state.boardID = boardID
        state.specificBoardID = boardID
        state.selectedTask = nil
        resetView()
        refresh(true)
        changed:Fire()
    end

    local function openTask(boardID: string, taskID: string)
        state.mode = "specific"
        state.boardID = boardID
        state.specificBoardID = boardID
        state.selectedTask = taskID
        resetView()
        refresh(true)
        changed:Fire()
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
            api.action(Server, "halt", { boardID = board.id })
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
        mode = function() return state.mode end,
        allDetails = function() return state.allDetails end,
        allFailures = function() return state.allFailures end,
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
        setMode = setMode,
        openBoard = openBoard,
        openTask = openTask,
        selectBoard = function(id: string)
            if state.mode == "specific" and state.boardID == id then return end
            state.mode = "specific"
            state.boardID = id
            state.specificBoardID = id
            state.selectedTask = nil
            resetView()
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
