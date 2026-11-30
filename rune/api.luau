--!strict
-- AgentKaban's server RPC, called over the OpenCode server's plugin RPC route.
local api = {}

local RPC = "agentkaban.board"

local function errorMessage(res: any, method: string): string
    if type(res) == "table" then
        if type(res.error) == "string" and res.error ~= "" then
            return res.error
        end
        local body = res.json
        if type(body) == "table" then
            if type(body.message) == "string" and body.message ~= "" then
                return body.message
            end
            if type(body._tag) == "string" then
                return body._tag
            end
            if type(body.error) == "table" and type(body.error.message) == "string" then
                return body.error.message
            end
        end
    end
    return "AgentKaban RPC " .. method .. " failed"
end

local function invalidInput(res: any): boolean
    if type(res) ~= "table" then return false end
    local body = res.json
    if type(body) == "table" and body.type == "rpc.invalid_input" then return true end
    if type(res.text) == "string" then
        if string.find(res.text, "rpc.invalid_input", 1, true) then return true end
        if string.find(res.text, "Expected object", 1, true) then return true end
    end
    if type(res.error) == "string" then
        if string.find(res.error, "rpc.invalid_input", 1, true) then return true end
        if string.find(res.error, "Expected object", 1, true) then return true end
    end
    return false
end

local function attempt(server: any, method: string, payload: any): (boolean, any)
    return pcall(function()
        return server:RpcAsync(RPC, method, payload)
    end)
end

-- Rune 1.0 sends the input table as the request body; the OpenCode server's
-- RPC route expects { input = ... }. Discover which shape this host wants on
-- the first call, then keep using it. A newer host that wraps the input itself
-- succeeds on the raw shape, so it stays on that path.
local envelope: boolean? = nil

function api.call(server: any, method: string, input: any?): any
    local payload = input or {}
    local ok, res
    if envelope == true then
        ok, res = attempt(server, method, { input = payload })
    else
        ok, res = attempt(server, method, payload)
        if envelope == nil and (not ok or invalidInput(res)) then
            local retryOk, retryRes = attempt(server, method, { input = payload })
            if retryOk then
                envelope = true
            end
            ok, res = retryOk, retryRes
        elseif envelope == nil and ok then
            envelope = false
        end
    end
    if not ok then
        error(tostring(res), 0)
    end
    if not res.ok then
        error(errorMessage(res, method), 0)
    end
    local body = res.json
    if type(body) == "table" then
        if body.output ~= nil then
            return body.output
        end
        if body.error ~= nil then
            local detail = body.error
            if type(detail) == "string" and detail ~= "" then
                error(detail, 0)
            end
            if type(detail) == "table" and type(detail.message) == "string" and detail.message ~= "" then
                error(detail.message, 0)
            end
            error("AgentKaban RPC " .. method .. " failed", 0)
        end
        if body._tag == "RpcError" or body._tag == "Failed" then
            error(if type(body.message) == "string" and body.message ~= "" then body.message else body._tag, 0)
        end
    end
    return body
end

function api.boards(server: any, directory: string): { any }
    local out = api.call(server, "boards", { directory = directory })
    if type(out) == "table" and type(out.boards) == "table" then
        return out.boards
    end
    return {}
end

function api.board(server: any, boardID: string): any
    return api.call(server, "board", { boardID = boardID })
end

function api.summary(server: any, directory: string): any
    return api.call(server, "summary", { directory = directory })
end

function api.action(server: any, method: string, input: any): any
    return api.call(server, method, input)
end

return api
