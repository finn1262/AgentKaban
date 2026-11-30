--!strict
-- OpenKaban for OpenCode Rune.
-- This half only draws the board; the OpenKaban server plugin owns .openkaban.
-- All reads and writes go through the server plugin's RPC.

local plugin = require("@opencode/plugin")
local ui = require("@opencode/ui")

local RPC_ID = "openkaban.board"
local DRAG_GROUP = "openkaban.cards"
local ALL_PROJECTS = "__all"
local PROJECTS_ERROR_KEY = "__projects"

type Column = { id: string, title: string, border: string?, fill: string? }

-- Mirrors the "user" transitions in src/core/state.ts. The move RPC does not
-- accept needs_review or in_progress as destinations, so those are excluded.
local ALLOWED_MOVES: { [string]: { [string]: boolean } } = {
    inbox = { ready = true, done = true, cancelled = true },
    ready = { blocked = true, done = true, cancelled = true },
    in_progress = { cancelled = true },
    needs_review = { ready = true, done = true, blocked = true, cancelled = true },
    blocked = { ready = true, done = true, cancelled = true },
    done = { ready = true, cancelled = true },
    cancelled = { ready = true, inbox = true, done = true },
}

local function canMove(from: string, to: string): boolean
    if from == to then return true end
    local moves = ALLOWED_MOVES[from]
    if moves == nil then return false end
    return moves[to] == true
end

local COLUMNS: { Column } = {
    { id = "needs_review", title = "Needs Review", border = "status-warning" },
    { id = "inbox", title = "Inbox" },
    { id = "ready", title = "Ready" },
    { id = "in_progress", title = "In Progress" },
    { id = "blocked", title = "Blocked", border = "status-danger" },
    { id = "done", title = "Done" },
    { id = "cancelled", title = "Cancelled" },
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
    local Store = ctx:GetService("Store")
    local Toast = ctx:GetService("Toast")

    local changed = ctx:CreateSignal()
    local scopeStore = Store:Value("scope", ALL_PROJECTS)
    local scope: string = scopeStore:Get()
    if scope == "" then scope = ALL_PROJECTS end
    local boards: { [string]: any } = {}
    local projects: { any } = {}
    local loading: { [string]: boolean } = {}
    local pending: { [string]: boolean } = {}
    local errors: { [string]: string? } = {}
    local lastTry: { [string]: number } = {}
    local currentDir = ""
    local alive = true
    local refreshingProjects = false
    local projectsLoaded = false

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

    local function projectName(directory: string): string
        for _, project in projects do
            if project.directory == directory then return tostring(project.name) end
        end
        local name = directory:gsub("[\\/]+$", ""):match("[^\\/]+$")
        return name or directory
    end

    local function routedDirectory(): string
        local session = Sessions:Routed()
        if session and session.directory then return session.directory end
        return currentDir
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

    local function collectDirectories(): { string }
        local set: { [string]: boolean } = {}
        local routed = routedDirectory()
        if routed ~= "" then set[routed] = true end
        local ok, list = pcall(function()
            return Sessions:List({ server = "*" })
        end)
        if ok and list then
            for _, session in list do
                if session.directory and session.directory ~= "" then set[session.directory] = true end
            end
        end
        for directory in boards do set[directory] = true end
        local result: { string } = {}
        for directory in set do table.insert(result, directory) end
        table.sort(result)
        return result
    end

    local function applyProjects(result: any)
        if result and type(result.projects) == "table" then
            projects = result.projects
            table.sort(projects, function(a, b)
                return tostring(a.name):lower() < tostring(b.name):lower()
            end)
            for _, project in projects do
                if project.exists then refresh(project.directory) end
            end
        end
        projectsLoaded = true
        changed:Fire()
    end

    local function refreshProjects()
        if refreshingProjects then return end
        refreshingProjects = true
        task.spawn(function()
            local directories = collectDirectories()
            if #directories == 0 then
                projects = {}
                projectsLoaded = true
                errors[PROJECTS_ERROR_KEY] = nil
                refreshingProjects = false
                changed:Fire()
                return
            end
            local result, err = call(directories[1], "projects", { directories = directories })
            if result then
                errors[PROJECTS_ERROR_KEY] = nil
                applyProjects(result)
            else
                errors[PROJECTS_ERROR_KEY] = err or "Could not load the project list."
                projectsLoaded = true
            end
            refreshingProjects = false
            changed:Fire()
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
        refreshProjects()
        return result
    end

    local function currentScope(): string
        if scope == "" or scope == ALL_PROJECTS then return "" end
        for _, project in projects do
            if project.directory == scope then
                if project.exists then return scope end
                return ""
            end
        end
        return scope
    end

    local function targetDirectory(): string
        local active = currentScope()
        if active ~= "" then return active end
        local routed = routedDirectory()
        if routed ~= "" then return routed end
        for _, project in projects do
            if project.exists then return project.directory end
        end
        return ""
    end

    local function refreshScope()
        local active = currentScope()
        if active ~= "" then
            refresh(active)
            return
        end
        for _, project in projects do
            if project.exists then refresh(project.directory) end
        end
        refreshProjects()
    end

    local function scopeBoards(): { any }
        local result: { any } = {}
        local active = currentScope()
        if active ~= "" then
            if boards[active] then table.insert(result, boards[active]) end
            return result
        end
        for _, project in projects do
            if project.exists and boards[project.directory] then
                table.insert(result, boards[project.directory])
            end
        end
        return result
    end

    local function aggregateCounts(list: { any }): any
        local counts = { inbox = 0, ready = 0, in_progress = 0, needs_review = 0, blocked = 0, done = 0, cancelled = 0 }
        for _, board in list do
            if board.counts then
                for key, value in board.counts do counts[key] = (counts[key] or 0) + (value or 0) end
            end
        end
        return counts
    end

    local function needsAll(): number
        local total = 0
        for _, project in projects do
            if project.exists then total += project.needsReview or 0 end
        end
        return total
    end

    local function enable(directory: string)
        local result = perform("enable", { directory = directory })
        if result then Toast:Success("OpenKaban", "Enabled for this project.") end
    end

    local function chooseProject(title: string): string
        local options: { any } = {}
        for _, project in projects do
            if project.exists then
                table.insert(options, { value = project.directory, label = tostring(project.name) })
            end
        end
        if #options == 1 then return tostring(options[1].value) end
        if #options == 0 then return "" end
        local value = Dialog:SelectAsync({ title = title, body = "Choose the project board.", options = options })
        return if value then tostring(value) else ""
    end

    local function addTask(directory: string)
        local target = directory
        if target == "" or currentScope() == "" then
            local chosen = chooseProject("New OpenKaban task")
            if chosen ~= "" then target = chosen end
        end
        if target == "" then
            Toast:Info("OpenKaban", "Enable a project first.")
            return
        end
        local title = Dialog:PromptAsync({
            title = "New OpenKaban task",
            body = "It lands in Inbox on " .. projectName(target) .. ". The planner will triage it.",
            placeholder = "What needs doing?",
            confirmLabel = "Add",
        })
        if not title then return end
        local value = trim(title)
        if value == "" then return end
        local result = perform("create", { directory = target, title = value })
        if result then Toast:Success("OpenKaban", "Task added to Inbox.") end
    end

    local function triage(directory: string)
        local target = if directory ~= "" then directory else targetDirectory()
        if target == "" then return end
        local result = perform("triage", { directory = target })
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

    local function findTask(directory: string, id: string): any
        local board = boards[directory]
        if not board or type(board.tasks) ~= "table" then return nil end
        for _, candidate in board.tasks do
            if tostring(candidate.id) == id then return candidate end
        end
        return nil
    end

    local function moveTask(directory: string, id: string, status: string)
        if directory == "" or id == "" then return end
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
        local result = perform("answer", { directory = directory, id = task.id, answer = answer, revision = task.revision })
        if result then Toast:Success("OpenKaban", "Answer sent.") end
    end

    local function viewTask(task: any, directory: string)
        local extra = projectName(directory)
        Dialog:AlertAsync({
            title = tostring(task.id) .. " · " .. tostring(task.title),
            body = extra .. "\n\n" .. tostring(task.body or task.goal or ""),
            okLabel = "Close",
        })
    end

    local function columnNode(view: any, column: any, items: { any }): any
        local children: { any } = {
            ui.row({ w = "full", justify = "between", gap = 6 }, {
                ui.text(column.title, { size = 10, weight = "semibold", wrap = true, color = column.border or "text-base" }),
                ui.text(tostring(#items), { size = 10, color = "text-weak" }),
            }),
        }
        for _, item in items do
            local task = item.task
            local directory = item.directory
            local cardChildren: { any } = {
                ui.row({ w = "full", justify = "between", gap = 4 }, {
                    ui.text(tostring(task.id), { size = 9, color = "text-weak", mono = true }),
                    ui.text("P" .. tostring(task.priority), {
                        size = 9,
                        weight = "medium",
                        color = priorityColor(task.priority or 2),
                    }),
                }),
            }
            if currentScope() == "" then
                table.insert(cardChildren, ui.text(tostring(item.project), { size = 9, color = "text-weak", truncate = true }))
            end
            table.insert(cardChildren, ui.text(tostring(task.title), { size = 11, weight = "medium", wrap = true }))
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
            if task.attachments and #task.attachments > 0 then
                table.insert(cardChildren, ui.text("📎 " .. tostring(#task.attachments), { size = 10, color = "text-weak" }))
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
            elseif task.status == "done" or task.status == "cancelled" then
                table.insert(actions, ui.button({
                    text = "Reopen",
                    size = "small",
                    onPress = view:Handler(function() moveTask(directory, task.id, "ready") end),
                }))
            end
            table.insert(actions, ui.button({
                text = "View",
                size = "small",
                onPress = view:Handler(function() viewTask(task, directory) end),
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

            if ui.dragItem then
                card = ui.dragItem({
                    group = DRAG_GROUP,
                    data = directory .. "\n" .. tostring(task.id),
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
                    if not event.data then return end
                    local rawDirectory, rawId = string.match(tostring(event.data), "^(.-)\n(.+)$")
                    local directory = ""
                    local id = ""
                    if rawDirectory and rawDirectory ~= "" and rawId and rawId ~= "" then
                        directory = rawDirectory
                        id = rawId
                    else
                        directory = targetDirectory()
                        id = tostring(event.data)
                    end
                    if directory == "" or id == "" then return end
                    local cardTask = findTask(directory, id)
                    if not cardTask then
                        Toast:Info("OpenKaban", "That task is no longer available.")
                        return
                    end
                    local from = tostring(cardTask.status)
                    if from == column.id then return end
                    if not canMove(from, column.id) then
                        Toast:Info("OpenKaban", "That move is not allowed.")
                        return
                    end
                    moveTask(directory, id, column.id)
                end),
            }, { node })
        end
        return node
    end

    local function scopeOptions(): { any }
        local options: { any } = { { value = ALL_PROJECTS, label = "All projects" } }
        for _, project in projects do
            if project.exists then
                local badge = if (project.needsReview or 0) > 0 then " · " .. tostring(project.needsReview) .. " need you" else ""
                table.insert(options, { value = project.directory, label = tostring(project.name) .. badge })
            end
        end
        return options
    end

    local function boardView(view: any, boardsList: { any }): any
        local counts = aggregateCounts(boardsList)
        local active = currentScope()
        local scopedBoard = if active ~= "" then boards[active] else nil
        local paused = scopedBoard and scopedBoard.paused or false
        local target = targetDirectory()

        local header = ui.row({ w = "full", justify = "between", gap = 8, align = "center" }, {
            ui.col({ gap = 2, shrink = true }, {
                ui.row({ gap = 6, align = "center" }, {
                    ui.text("OpenKaban", { size = 13, weight = "semibold" }),
                    if counts.needs_review > 0
                        then ui.text(tostring(counts.needs_review) .. " need you", {
                            size = 11,
                            weight = "medium",
                            color = "status-warning",
                        })
                        else ui.text("", { size = 1 }),
                }),
                ui.text(
                    if active ~= "" then short(active, 64) else tostring(#boardsList) .. " projects · " .. tostring(#projects) .. " known",
                    { size = 10, color = "text-weak", truncate = true }
                ),
            }),
            ui.row({ gap = 4, wrap = true, justify = "end" }, {
                ui.select({
                    key = "scope",
                    label = "Project scope",
                    w = 180,
                    value = if active == "" then ALL_PROJECTS else active,
                    options = scopeOptions(),
                    onChange = view:Handler(function(event)
                        local selected = tostring(event.value or ALL_PROJECTS)
                        scope = if selected == ALL_PROJECTS then ALL_PROJECTS else selected
                        scopeStore:Set(scope)
                        refreshScope()
                        changed:Fire()
                    end),
                }),
                ui.button({ text = "+ Task", size = "small", variant = "primary", onPress = view:Handler(function() addTask(target) end) }),
                if active ~= "" then ui.button({ text = "Plan", size = "small", onPress = view:Handler(function() triage(active) end) }) else ui.text("", { size = 1 }),
                if active ~= "" and scopedBoard then ui.button({ text = if paused then "Resume" else "Pause", size = "small", onPress = view:Handler(function() togglePause(active) end) }) else ui.text("", { size = 1 }),
                ui.button({ text = "Refresh", size = "small", onPress = view:Handler(function() refreshProjects() end) }),
            }),
        })

        local stats = ui.row({ w = "full", gap = 10, wrap = true }, {
            ui.text(tostring(#boardsList) .. " boards", { size = 10, color = "text-weak" }),
            ui.text(tostring(counts.ready) .. " ready", { size = 10, color = "text-weak" }),
            ui.text(tostring(counts.in_progress) .. " running", { size = 10, color = "text-weak" }),
            ui.text(tostring(counts.done) .. " done", { size = 10, color = "text-weak" }),
            ui.text(tostring(counts.cancelled) .. " cancelled", { size = 10, color = "text-weak" }),
            if paused then ui.text("PAUSED", { size = 10, weight = "semibold", color = "status-danger" }) else ui.text("", { size = 1 }),
        })

        local columns: { any } = {}
        for _, column in COLUMNS do
            local items: { any } = {}
            for _, board in boardsList do
                for _, task in board.tasks do
                    if task.status == column.id then
                        table.insert(items, { task = task, directory = board.directory, project = board.name })
                    end
                end
            end
            table.sort(items, function(a, b)
                local ap = a.task.priority or 2
                local bp = b.task.priority or 2
                if ap ~= bp then return ap < bp end
                return tostring(a.task.created) < tostring(b.task.created)
            end)
            table.insert(columns, columnNode(view, column, items))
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
            if not projectsLoaded and not refreshingProjects then refreshProjects() end

            local active = currentScope()
            if active ~= "" then ensure(active) end
            local boardsList = scopeBoards()
            local errorKey = if active ~= "" then active else directory
            local errorText = errors[errorKey] or errors[PROJECTS_ERROR_KEY]
            local versionParts = { tostring(changed:Version()), tostring(active), tostring(props.width), tostring(#projects) }
            for _, board in boardsList do
                table.insert(versionParts, tostring(board.revision))
            end
            local version = table.concat(versionParts, ":")

            return view:Memo("openkaban-board", version, function()
                if #boardsList == 0 then
                    local selectedExists = false
                    local anyEnabled = false
                    local anyError = false
                    for _, project in projects do
                        if project.exists then
                            anyEnabled = true
                            if project.directory == active then selectedExists = true end
                            if errors[project.directory] then anyError = true end
                        end
                    end
                    if errorText or anyError then
                        return ui.col({ w = "full", h = "full", gap = 8, pad = 18, align = "center", justify = "center" }, {
                            ui.text("OpenKaban", { size = 13, weight = "semibold" }),
                            ui.text(errorText or "Could not load the project boards.", { size = 12, color = "status-danger", textAlign = "center" }),
                            ui.button({ text = "Retry", size = "small", onPress = view:Handler(function() refreshProjects() end) }),
                        })
                    end
                    if not projectsLoaded or selectedExists or (active == "" and anyEnabled) then
                        return ui.col({ w = "full", h = "full", align = "center", justify = "center", gap = 8 }, {
                            ui.loader({ size = 18 }),
                            ui.text("Loading OpenKaban…", { size = 11, color = "text-weak" }),
                        })
                    end
                    local enableButtons: { any } = {}
                    for _, project in projects do
                        if not project.exists then
                            table.insert(enableButtons, ui.button({
                                text = "Enable " .. tostring(project.name),
                                size = "small",
                                onPress = view:Handler(function() enable(project.directory) end),
                            }))
                        end
                    end
                    return ui.col({ w = "full", h = "full", align = "center", justify = "center", gap = 10, pad = 18 }, {
                        ui.text("OpenKaban", { size = 14, weight = "semibold" }),
                        ui.text("No project boards yet. Enable OpenKaban in a project folder to create .openkaban/ and start the agent workflow.", {
                            size = 12,
                            color = "text-weak",
                            textAlign = "center",
                        }),
                        ui.row({ gap = 5, wrap = true, justify = "center" }, enableButtons),
                    })
                end

                return boardView(view, boardsList)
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
            local count = if projectsLoaded then needsAll() else (boards[directory] and boards[directory].counts.needs_review or 0)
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
            local count = if projectsLoaded then needsAll() else 0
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
            addTask(targetDirectory())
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
            triage(targetDirectory())
        end,
    })

    scopeStore.Changed:Connect(function(value)
        local selected = tostring(value or ALL_PROJECTS)
        selected = if selected == "" or selected == ALL_PROJECTS then ALL_PROJECTS else selected
        if selected == scope then return end
        scope = selected
        changed:Fire()
        refreshScope()
    end)

    Sessions.RoutedChanged:Connect(function(session)
        if session and session.directory then
            currentDir = session.directory
            refresh(session.directory)
        end
        changed:Fire()
        refreshProjects()
    end)

    Sessions.Changed:Connect(function()
        changed:Fire()
        refreshProjects()
    end)

    Server.Connected:Connect(function()
        refreshProjects()
    end)

    Server:OnEvent("rpc.openkaban.board.changed"):Connect(function(event)
        local data: any = event.data
        local directory = if data and data.directory then tostring(data.directory) else ""
        if directory ~= "" then refresh(directory) end
        refreshProjects()
    end)

    task.spawn(function()
        refreshProjects()
        while alive do
            task.wait(10)
            if not alive then break end
            refreshProjects()
        end
    end)
end)
