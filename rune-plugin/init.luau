--!strict
-- OpenKaban for OpenCode Rune.
-- This half only draws the board; the OpenKaban server plugin owns .openkaban.
-- All reads and writes go through the server plugin's RPC.

local plugin = require("@opencode/plugin")
local ui = require("@opencode/ui")

local RPC_ID = "openkaban.board"
local DRAG_GROUP = "openkaban.cards"

type Column = { id: string, title: string, border: string?, fill: string? }

local COLUMNS: { Column } = {
    { id = "needs_review", title = "Needs Review", border = "status-warning" },
    { id = "inbox", title = "Inbox" },
    { id = "ready", title = "Ready" },
    { id = "in_progress", title = "In Progress" },
    { id = "blocked", title = "Blocked", border = "status-danger" },
    { id = "done", title = "Done" },
}

local function short(value: string?, max: number): string
    if not value or value == "" then return "" end
    if #value > max then return value:sub(1, max - 1) .. "…" end
    return value
end

local function trim(value: string): string
    return value:match("^%s*(.-)%s*$") or value
end

local function priorityColor(priority: number): string
    if priority == 0 then return "status-danger" end
    if priority == 1 then return "status-warning" end
    if priority == 3 then return "text-weak" end
    return "text-base"
end

return plugin.defineWindow(function(ctx)
    local Sessions = ctx:GetService("Sessions")
    local Server = ctx:GetService("Server")
    local Dialog = ctx:GetService("Dialog")
    local Layout = ctx:GetService("Layout")
    local Toast = ctx:GetService("Toast")

    local changed = ctx:CreateSignal()
    local boards: { [string]: any } = {}
    local loading: { [string]: boolean } = {}
    local pending: { [string]: boolean } = {}
    local errors: { [string]: string? } = {}
    local lastTry: { [string]: number } = {}
    local currentDir = ""
    local alive = true

    ctx.Disposing:Connect(function()
        alive = false
    end)

    local function responseError(res: any): string?
        if res.error and res.error ~= "" then return res.error end
        local body = res.json
        if type(body) == "table" then
            if body.message then return tostring(body.message) end
            if body._tag then return tostring(body._tag) end
        end
        if res.text and res.text ~= "" then return short(res.text, 300) end
        return "OpenKaban RPC failed (HTTP " .. tostring(res.status) .. ")"
    end

    local function call(directory: string, method: string, input: any): (any, string?)
        local ok, res = pcall(function()
            return Server:RpcAsync(RPC_ID, method, { input = input }, { directory = directory, timeout = 30 })
        end)
        if not ok then
            return nil, "OpenKaban RPC is unavailable. Restart Rune or check that the server plugin is installed."
        end
        if not res.ok then
            return nil, responseError(res)
        end
        local body = res.json
        if type(body) == "table" and body.output ~= nil then
            return body.output
        end
        return body
    end

    local function refresh(directory: string)
        if directory == "" then return end
        if loading[directory] then
            pending[directory] = true
            return
        end
        loading[directory] = true
        changed:Fire()
        task.spawn(function()
            local board, err = call(directory, "board", { directory = directory })
            if board then
                boards[directory] = board
                errors[directory] = nil
            else
                errors[directory] = err or "Could not load this board."
            end
            loading[directory] = false
            lastTry[directory] = os.time()
            changed:Fire()
            if pending[directory] then
                pending[directory] = false
                refresh(directory)
            end
        end)
    end

    local function ensure(directory: string)
        if directory == "" or boards[directory] or loading[directory] then return end
        local last = lastTry[directory] or 0
        if os.time() - last < 3 then return end
        lastTry[directory] = os.time()
        task.spawn(function() refresh(directory) end)
    end

    local function perform(method: string, input: any): any
        local result, err = call(input.directory, method, input)
        if err then
            Toast:Error("OpenKaban", err)
            return nil
        end
        refresh(input.directory)
        return result
    end

    local function routedDirectory(): string
        local session = Sessions:Routed()
        if session and session.directory then return session.directory end
        return currentDir
    end

    local function needsFor(directory: string): number
        local board = boards[directory]
        if board and board.counts then return board.counts.needs_review or 0 end
        return 0
    end

    local function enable(directory: string)
        local result = perform("enable", { directory = directory })
        if result then Toast:Success("OpenKaban", "Enabled for this project.") end
    end

    local function addTask(directory: string)
        local title = Dialog:PromptAsync({
            title = "New OpenKaban task",
            body = "It lands in Inbox. The planner will triage it.",
            placeholder = "What needs doing?",
            confirmLabel = "Add",
        })
        if not title then return end
        local value = trim(title)
        if value == "" then return end
        local result = perform("create", { directory = directory, title = value })
        if result then Toast:Success("OpenKaban", "Task added to Inbox.") end
    end

    local function triage(directory: string)
        local result = perform("triage", { directory = directory })
        if result then
            if result.started then
                Toast:Success("OpenKaban", "Planner session started.")
            else
                Toast:Info("OpenKaban", "A planner is already running.")
            end
        end
    end

    local function togglePause(directory: string)
        local board = boards[directory]
        if not board then return end
        local paused = not board.paused
        local result = perform("pause", { directory = directory, paused = paused })
        if result then
            Toast:Info("OpenKaban", if paused then "Paused." else "Resumed.")
        end
    end

    local function moveTask(directory: string, id: string, status: string)
        perform("move", { directory = directory, id = id, status = status })
    end

    local function startTask(directory: string, id: string)
        perform("run", { directory = directory, id = id })
    end

    local function answerTask(directory: string, task: any)
        local review = task.review
        local value: string? = nil
        local body = if review and review.question then tostring(review.question) else ""
        local options = if review and type(review.options) == "table" then review.options else {}
        if #options > 0 then
            local choices: { any } = {}
            for _, option in options do
                table.insert(choices, { value = tostring(option), label = tostring(option) })
            end
            table.insert(choices, { value = "__other", label = "Write another answer" })
            local initial: string? = if review and review.default then tostring(review.default) else nil
            value = Dialog:SelectAsync({
                title = "Review " .. tostring(task.id),
                body = body,
                options = choices,
                value = initial,
            })
            if value == "__other" then
                value = Dialog:PromptAsync({
                    title = "Answer " .. tostring(task.id),
                    body = body,
                    initial = initial or "",
                    placeholder = "Type an answer…",
                    confirmLabel = "Send",
                })
            end
        else
            value = Dialog:PromptAsync({
                title = "Review " .. tostring(task.id),
                body = body,
                initial = if review and review.default then tostring(review.default) else "",
                placeholder = "Type an answer…",
                confirmLabel = "Send",
            })
        end
        if not value then return end
        local answer = trim(value)
        if answer == "" then return end
        local result = perform("answer", { directory = directory, id = task.id, answer = answer })
        if result then Toast:Success("OpenKaban", "Answer sent.") end
    end

    local function viewTask(task: any)
        Dialog:AlertAsync({
            title = tostring(task.id) .. " · " .. tostring(task.title),
            body = tostring(task.body or task.goal or ""),
            okLabel = "Close",
        })
    end

    local function columnNode(view: any, directory: string, column: any, items: { any }): any
        local children: { any } = {
            ui.row({ w = "full", justify = "between", gap = 6 }, {
                ui.text(column.title, { size = 10, weight = "semibold", wrap = true, color = column.border or "text-base" }),
                ui.text(tostring(#items), { size = 10, color = "text-weak" }),
            }),
        }
        for _, task in items do
            local cardChildren: { any } = {
                ui.row({ w = "full", justify = "between", gap = 4 }, {
                    ui.text(tostring(task.id), { size = 9, color = "text-weak", mono = true }),
                    ui.text("P" .. tostring(task.priority), {
                        size = 9,
                        weight = "medium",
                        color = priorityColor(task.priority or 2),
                    }),
                }),
                ui.text(tostring(task.title), { size = 11, weight = "medium", wrap = true }),
            }
            if task.status == "needs_review" and task.review and task.review.question then
                table.insert(cardChildren, ui.text(tostring(task.review.question), {
                    size = 11,
                    color = "status-warning",
                    wrap = true,
                }))
            end
            if task.status == "in_progress" then
                table.insert(cardChildren, ui.text("Running", { size = 10, color = "accent" }))
            end
            if task.status == "done" and task.result then
                table.insert(cardChildren, ui.text(short(tostring(task.result), 110), {
                    size = 10,
                    color = "text-weak",
                    wrap = true,
                }))
            end
            if task.labels and #task.labels > 0 then
                table.insert(cardChildren, ui.text(table.concat(task.labels, ", "), {
                    size = 10,
                    color = "text-weak",
                    truncate = true,
                }))
            end
            if task.assignee and task.assignee ~= "" then
                table.insert(cardChildren, ui.text(tostring(task.assignee), { size = 10, color = "text-weak" }))
            end

            local actions: { any } = {}
            if task.status == "needs_review" then
                table.insert(actions, ui.button({
                    text = "Answer",
                    size = "small",
                    variant = "primary",
                    onPress = view:Handler(function() answerTask(directory, task) end),
                }))
            elseif task.status == "ready" then
                table.insert(actions, ui.button({
                    text = "Start",
                    size = "small",
                    variant = "primary",
                    onPress = view:Handler(function() startTask(directory, task.id) end),
                }))
            elseif task.status == "inbox" or task.status == "blocked" then
                table.insert(actions, ui.button({
                    text = "Ready",
                    size = "small",
                    onPress = view:Handler(function() moveTask(directory, task.id, "ready") end),
                }))
            elseif task.status == "done" then
                table.insert(actions, ui.button({
                    text = "Reopen",
                    size = "small",
                    onPress = view:Handler(function() moveTask(directory, task.id, "ready") end),
                }))
            end
            table.insert(actions, ui.button({
                text = "View",
                size = "small",
                onPress = view:Handler(function() viewTask(task) end),
            }))
            table.insert(cardChildren, ui.row({ gap = 4, wrap = true, w = "full" }, actions))

            local card = ui.col({
                w = "full",
                gap = 5,
                pad = 7,
                fill = "surface-2",
                border = if task.status == "needs_review" then "status-warning" elseif task.status == "in_progress" then "accent" else "surface-3",
                radius = 6,
            }, cardChildren)

            if ui.dragItem and task.status ~= "in_progress" then
                card = ui.dragItem({
                    group = DRAG_GROUP,
                    data = tostring(task.id),
                    label = tostring(task.title),
                }, { card })
            end
            table.insert(children, card)
        end
        if #items == 0 then
            table.insert(children, ui.text("Empty", { size = 11, color = "text-weak" }))
        end

        local node = ui.col({
            w = 120,
            minW = 112,
            maxW = 190,
            minH = 0,
            grow = 1,
            gap = 5,
            pad = 6,
            fill = column.fill or "surface-1",
            border = column.border or "surface-3",
            radius = 8,
            scrollY = true,
        }, children)

        if ui.dropZone then
            node = ui.dropZone({
                group = DRAG_GROUP,
                onDrop = view:Handler(function(event)
                    if event.data then
                        moveTask(directory, event.data, column.id)
                    end
                end),
            }, { node })
        end
        return node
    end

    local function boardView(view: any, directory: string, board: any): any
        local header = ui.row({ w = "full", justify = "between", gap = 8, align = "center" }, {
            ui.col({ gap = 2, shrink = true }, {
                ui.row({ gap = 6, align = "center" }, {
                    ui.text("OpenKaban", { size = 13, weight = "semibold" }),
                    if (board.counts and board.counts.needs_review or 0) > 0
                        then ui.text(tostring(board.counts.needs_review) .. " need you", {
                            size = 11,
                            weight = "medium",
                            color = "status-warning",
                        })
                        else ui.text("", { size = 1 }),
                }),
                ui.text(short(directory, 64), { size = 10, color = "text-weak", truncate = true }),
            }),
            ui.row({ gap = 4, wrap = true, justify = "end" }, {
                ui.button({ text = "+ Task", size = "small", variant = "primary", onPress = view:Handler(function() addTask(directory) end) }),
                ui.button({ text = "Plan", size = "small", onPress = view:Handler(function() triage(directory) end) }),
                ui.button({ text = if board.paused then "Resume" else "Pause", size = "small", onPress = view:Handler(function() togglePause(directory) end) }),
                ui.button({ text = "Refresh", size = "small", onPress = view:Handler(function() refresh(directory) end) }),
            }),
        })

        local stats = ui.row({ w = "full", gap = 10, wrap = true }, {
            ui.text(tostring(board.counts.ready or 0) .. " ready", { size = 10, color = "text-weak" }),
            ui.text(tostring(board.counts.in_progress or 0) .. " running", { size = 10, color = "text-weak" }),
            ui.text(tostring(board.counts.done or 0) .. " done", { size = 10, color = "text-weak" }),
            if board.paused then ui.text("PAUSED", { size = 10, weight = "semibold", color = "status-danger" }) else ui.text("", { size = 1 }),
        })

        local columns: { any } = {}
        for _, column in COLUMNS do
            local items: { any } = {}
            for _, task in board.tasks do
                if task.status == column.id then table.insert(items, task) end
            end
            table.sort(items, function(a, b)
                local ap = a.priority or 2
                local bp = b.priority or 2
                if ap ~= bp then return ap < bp end
                return tostring(a.created) < tostring(b.created)
            end)
            table.insert(columns, columnNode(view, directory, column, items))
        end

        return ui.col({ w = "full", h = "full", gap = 7, pad = 8, fill = "bg-base" }, {
            header,
            stats,
            ui.row({ w = "full", grow = 1, minH = 0, gap = 6, scrollX = true }, columns),
        })
    end

    ctx:AddPanel({
        id = "board",
        title = "OpenKaban",
        description = "Agent-managed Kanban board",
        icon = "task",
        order = 50,
        width = 900,
        wide = true,
        fallback = true,
        mobile = { title = "OpenKaban", order = 50, kind = "tab" },
        render = function(view, props)
            local directory = props.directory
            if directory == nil or directory == "" then directory = routedDirectory() end
            currentDir = directory
            ensure(directory)

            local board = boards[directory]
            local errorText = errors[directory]
            local version = tostring(changed:Version()) .. ":" .. tostring(board and board.revision or "") .. ":" .. tostring(directory) .. ":" .. tostring(props.width)
            return view:Memo("openkaban-board", version, function()
                if board == nil then
                    if errorText then
                        return ui.col({ w = "full", h = "full", gap = 8, pad = 18, align = "center", justify = "center" }, {
                            ui.text("OpenKaban", { size = 13, weight = "semibold" }),
                            ui.text(errorText, { size = 12, color = "status-danger", textAlign = "center" }),
                            ui.button({ text = "Retry", size = "small", onPress = view:Handler(function() refresh(directory) end) }),
                        })
                    end
                    return ui.col({ w = "full", h = "full", align = "center", justify = "center", gap = 8 }, {
                        ui.loader({ size = 18 }),
                        ui.text("Loading OpenKaban…", { size = 11, color = "text-weak" }),
                    })
                end

                if not board.exists then
                    return ui.col({ w = "full", h = "full", align = "center", justify = "center", gap = 10, pad = 18 }, {
                        ui.text("OpenKaban", { size = 14, weight = "semibold" }),
                        ui.text("Enable OpenKaban for this project to create .openkaban/ and start the agent workflow.", {
                            size = 12,
                            color = "text-weak",
                            textAlign = "center",
                        }),
                        ui.button({
                            text = "Enable OpenKaban",
                            variant = "primary",
                            onPress = view:Handler(function() enable(directory) end),
                        }),
                    })
                end

                return boardView(view, directory, board)
            end)
        end,
    })

    ctx:AddSlot({
        id = "sidebar",
        at = "sidebar.section",
        order = 0,
        render = function(view, props)
            local directory = props.directory
            if directory == nil or directory == "" then directory = routedDirectory() end
            if directory ~= "" then ensure(directory) end
            local count = needsFor(directory)
            local children: { any } = {
                ui.icon("task", { size = 14, color = "icon-weak" }),
                ui.text("OpenKaban", { size = 12, weight = "medium", color = "text-chrome" }),
            }
            if count > 0 then
                table.insert(children, ui.spacer())
                table.insert(children, ui.pill({ text = tostring(count), tone = "warning" }))
            end
            return ui.row({
                key = "openkaban-sidebar",
                w = "full",
                h = 28,
                gap = 8,
                px = 8,
                radius = 6,
                align = "center",
                hover = "surface-hover",
                cursor = "pointer",
                onPress = view:Handler(function()
                    local session = Sessions:Routed()
                    if session then
                        Layout:OpenPanel("board")
                    else
                        Toast:Info("OpenKaban", "Open a project session first.")
                    end
                end),
            }, children)
        end,
    })

    ctx:AddTitlebarItem({
        id = "review",
        show = function()
            local directory = routedDirectory()
            local count = needsFor(directory)
            if count > 0 then
                return { label = tostring(count) .. " need you", title = "OpenKaban Needs Review", icon = "task" }
            end
            return { label = "OpenKaban", title = "Open OpenKaban", icon = "task" }
        end,
        run = function()
            local session = Sessions:Routed()
            if session then Layout:OpenPanel("board") end
        end,
    })

    ctx:AddCommand({
        id = "open",
        title = "OpenKaban: open board",
        description = "Show the agent-managed Kanban board",
        keywords = "kanban board tasks agents openkaban",
        section = "navigation",
        bind = "mod+shift+o",
        requiresSession = true,
        run = function()
            Layout:OpenPanel("board")
        end,
    })

    ctx:AddCommand({
        id = "add",
        title = "OpenKaban: add task",
        description = "Add a task to Inbox",
        keywords = "kanban add task openkaban",
        section = "general",
        bind = "mod+shift+alt+n",
        requiresSession = true,
        run = function()
            local directory = routedDirectory()
            if directory ~= "" then addTask(directory) end
        end,
    })

    ctx:AddCommand({
        id = "triage",
        title = "OpenKaban: triage inbox",
        description = "Start a planner session on Inbox",
        keywords = "kanban plan triage inbox openkaban",
        section = "general",
        bind = "mod+shift+alt+t",
        requiresSession = true,
        run = function()
            local directory = routedDirectory()
            if directory ~= "" then triage(directory) end
        end,
    })

    Sessions.RoutedChanged:Connect(function(session)
        if session and session.directory then
            currentDir = session.directory
            refresh(session.directory)
        end
        changed:Fire()
    end)

    Sessions.Changed:Connect(function()
        changed:Fire()
    end)

    Server.Connected:Connect(function()
        local directory = routedDirectory()
        if directory ~= "" then refresh(directory) end
    end)

    Server:OnEvent("rpc.openkaban.board.changed"):Connect(function(event)
        local data: any = event.data
        local directory = if data and data.directory then tostring(data.directory) else routedDirectory()
        if directory ~= "" then refresh(directory) end
    end)

    task.spawn(function()
        local directory = routedDirectory()
        if directory ~= "" then refresh(directory) end
        while alive do
            task.wait(8)
            if not alive then break end
            local dir = currentDir
            if dir == "" then dir = routedDirectory() end
            if dir ~= "" then refresh(dir) end
        end
    end)
end)
