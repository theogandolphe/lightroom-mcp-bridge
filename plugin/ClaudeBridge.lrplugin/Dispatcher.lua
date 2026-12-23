--[[
  Routing of the commands received from the MCP server.

  - Checks the format and the token.
  - hello / ping / bye / status answer right away (dedicated task);
    the others go through the lanes (Queue.lua): reads, renders, writes and Develop-module commands
    run side by side where Lightroom allows it. A command file names the lane of each of its commands
    in `commands._lanes = { name = 'read' | 'render' | 'write' | 'ui' | 'alone' }`; a command without
    a lane runs alone.
  - Business commands live in commands/*.lua: every file whose name does not start with "_"
    is loaded (no list to maintain). Each file receives a context (`...`) and returns a table
    name → function(payload, message). In developer mode, the files are read again on every
    call (hot reload, no Lightroom restart), so a new command file needs no Reload Plug-in.
  - Helper files (commands/_*.lua) are loaded on demand with ctx.use('_name') and return
    any table. ctx.state survives hot reloads (not a plugin reload).
]]

local LrDate = import 'LrDate'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrTasks = import 'LrTasks'

local Config = require 'Config.lua'
local Errors = require 'Errors.lua'
local Log = require 'Log.lua'
local Queue = require 'Queue.lua'
local json = require 'json.lua'

local Dispatcher = {}

--- Commands handled outside the lanes.
local FAST = { hello = true, ping = true, bye = true, status = true }

-- Functions provided by Bridge.lua (avoids a circular dependency).
local hooks = {
  send = function() return false end,
  token = function() return nil end,
  runtime = function() return {} end,
  onHello = function() end,
  onBye = function() end,
}

function Dispatcher.init(newHooks)
  for key, fn in pairs(newHooks) do
    hooks[key] = fn
  end
end

--------------------------------------------------------------------------------
-- Loading command files

local registry = nil
--- Command name → lane, from the `_lanes` table of each command file.
local lanes = {}

--- Data kept between commands and across hot reloads (photo index…).
local store = {}

local function commandsDir()
  return LrPathUtils.child(_PLUGIN.path, 'commands')
end

--- Names (without extension) of the command files: commands/*.lua, helpers (_*.lua) excluded.
local function commandFiles()
  local names = {}
  for path in LrFileUtils.files(commandsDir()) do
    local leaf = LrPathUtils.leafName(path)
    local name = leaf:match('^([%w][%w_%-]*)%.lua$')
    if name then
      names[#names + 1] = name
    end
  end
  table.sort(names)
  return names
end

local function loadModule(file, context)
  local path = LrPathUtils.child(commandsDir(), file .. '.lua')
  local source = LrFileUtils.readFile(path)
  if type(source) ~= 'string' then
    Errors.raise('INTERNAL', 'Command file not found: ' .. path)
  end
  source = source:gsub('^\239\187\191', '') -- optional UTF-8 BOM
  local chunk, err = loadstring(source, '=commands/' .. file .. '.lua')
  if not chunk then
    Errors.raise('INTERNAL', 'Syntax error in commands/' .. file .. '.lua: ' .. tostring(err))
  end
  local module = chunk(context)
  if type(module) ~= 'table' then
    Errors.raise('INTERNAL', 'commands/' .. file .. '.lua must return a table.')
  end
  return module
end

local function commandContext()
  local shared = {}
  local context = {
    import = function(name) return import(name) end,
    json = json,
    log = Log,
    errors = Errors,
    config = Config,
    state = store,
    -- the plugin object, for its metadata fields (photo:setPropertyForPlugin needs it)
    plugin = _PLUGIN,
    runtime = function() return hooks.runtime() end,
  }
  --- Loads a helper file once per (re)load of the commands.
  function context.use(name)
    if shared[name] == nil then
      shared[name] = loadModule(name, context)
    end
    return shared[name]
  end
  return context
end

local function loadAll()
  local fresh, origin, freshLanes = {}, {}, {}
  local context = commandContext()
  for _, file in ipairs(commandFiles()) do
    local module = loadModule(file, context)
    if type(module._lanes) == 'table' then
      for name, lane in pairs(module._lanes) do
        freshLanes[name] = lane
      end
    end
    for name, fn in pairs(module) do
      if type(fn) == 'function' then
        if origin[name] then
          Errors.raise('INTERNAL', 'Command "' .. name .. '" is defined in both commands/' .. origin[name]
            .. '.lua and commands/' .. file .. '.lua.')
        end
        origin[name] = file
        fresh[name] = fn
      end
    end
  end
  registry = fresh
  lanes = freshLanes
end

local function resolve(name)
  if registry == nil or Config.devMode() then
    loadAll()
  end
  return registry[name]
end

--------------------------------------------------------------------------------
-- Built-in commands (session related)

local builtins = {}

function builtins.hello(payload, message)
  hooks.onHello(message.session, payload)
  return {
    session = message.session,
    pluginVersion = Config.PLUGIN_VERSION,
    lrVersion = Config.lrVersion(),
    protocol = Config.PROTOCOL,
  }
end

function builtins.ping()
  return { pong = true }
end

function builtins.bye(payload, message)
  hooks.onBye(message.session, payload.reason)
  return { bye = true }
end

--------------------------------------------------------------------------------
-- Execution

local function reply(message, ok, value)
  if ok then
    if value == nil then
      value = { done = true }
    end
    hooks.send { type = 'res', id = message.id, ok = true, result = value }
    return
  end
  local code, text = Errors.parse(value)
  if code == 'INTERNAL' then
    Log.error('%s (%s): internal error: %s', message.name, message.id, text)
  else
    Log.info('%s (%s): %s %s', message.name, message.id, code, text)
  end
  hooks.send {
    type = 'res',
    id = message.id,
    ok = false,
    error = { code = code, message = text, recoverable = code ~= 'INTERNAL' and code ~= 'BAD_TOKEN' },
  }
end

--- `job`: the lane job of the command (nil for the fast commands); it holds the handler found when the lane
--- was chosen, so the command files are read once per command.
local function run(message, job)
  local started = LrDate.currentTime()
  local payload = type(message.payload) == 'table' and message.payload or {}
  local ok, value = LrTasks.pcall(function()
    local handler = builtins[message.name] or (job and job.handler) or resolve(message.name)
    if not handler then
      Errors.raise('UNKNOWN_COMMAND', 'Unknown plugin command: "' .. message.name .. '".')
    end
    return handler(payload, message)
  end)
  reply(message, ok, value)
  if message.name ~= 'ping' then
    if job then
      Log.debug('%s (%s) handled in %d ms (%s lane, waited %d ms)', message.name, message.id,
        (LrDate.currentTime() - started) * 1000, tostring(job.lane), (started - job.arrivedAt) * 1000)
    else
      Log.debug('%s (%s) handled in %d ms', message.name, message.id, (LrDate.currentTime() - started) * 1000)
    end
  end
end

--- The photos a command names (`id`, `ids`, `items[].id`, `from`, `snapshotIds`), as a set of text keys.
--- Two commands that name one photo keep their arrival order when one of them changes it (Queue.lua).
local function photosOf(payload)
  local keys = {}
  local function add(id)
    if type(id) == 'number' then
      keys[string.format('%.0f', id)] = true
    elseif type(id) == 'string' and id ~= '' then
      keys[id] = true
    end
  end
  add(payload.id)
  add(payload.from)
  for _, field in ipairs { 'ids', 'snapshotIds' } do
    if type(payload[field]) == 'table' then
      for _, id in ipairs(payload[field]) do
        add(id)
      end
    end
  end
  if type(payload.items) == 'table' then
    for _, item in ipairs(payload.items) do
      if type(item) == 'table' then
        add(item.id)
      end
    end
  end
  return keys
end

--- Entry point: called for every decoded message (from the socket callback).
function Dispatcher.accept(message)
  if type(message) ~= 'table' or message.type ~= 'cmd' or type(message.id) ~= 'string'
      or type(message.name) ~= 'string' then
    Log.warn('message ignored (unexpected format)')
    return
  end
  if message.token == nil or message.token ~= hooks.token() then
    Log.warn('command %s rejected: missing or wrong token', message.name)
    LrTasks.startAsyncTask(function()
      reply(message, false, 'CLB:BAD_TOKEN:Token rejected by the Lightroom plugin.')
    end, 'ClaudeBridge.token')
    return
  end
  if message.name ~= 'ping' then
    Log.debug('← %s (%s)', message.name, message.id)
  end
  if FAST[message.name] then
    LrTasks.startAsyncTask(function() run(message) end, 'ClaudeBridge.' .. message.name)
  else
    local job = { name = message.name, arrivedAt = LrDate.currentTime() }
    -- Runs in a task, once: reads the command files (again at each command in developer mode).
    job.classify = function()
      Queue.setSerial(Config.serial())
      job.handler = resolve(message.name)
      local payload = type(message.payload) == 'table' and message.payload or {}
      local lane = lanes[message.name]
      if type(lane) == 'function' then
        lane = lane(payload)
      end
      return lane, photosOf(payload)
    end
    job.fn = function() run(message, job) end
    Queue.push(job)
  end
end

--- Clears the command cache (next call reads the files again).
function Dispatcher.reload()
  registry = nil
end

return Dispatcher
