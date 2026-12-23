--[[
  TCP bridge between Lightroom and the MCP server (see docs/protocol.md).

  - Two one-way LrSocket sockets on localhost: commands (mode "receive")
    and responses (mode "send"). The plugin listens, the server connects.
  - One JSON object per line. A new token is generated at each start and published in bridge.json.
  - Socket callbacks only set flags; a watch loop reopens the sockets when the client leaves,
    when an error occurs, or after 20 s of silence.
  - After "Reload Plug-in", the old loop sees that the instance id (plugin preferences)
    has changed and stops by itself, which frees the ports.

  Ideas taken from LrC-AVG (MIT, Jim Beebe): socket watch loop, rebinding both sockets
  after the client closes the connection.
]]

local LrDate = import 'LrDate'
local LrFileUtils = import 'LrFileUtils'
local LrFunctionContext = import 'LrFunctionContext'
local LrMD5 = import 'LrMD5'
local LrSocket = import 'LrSocket'
local LrTasks = import 'LrTasks'

local Config = require 'Config.lua'
local Dispatcher = require 'Dispatcher.lua'
local Log = require 'Log.lua'
local Queue = require 'Queue.lua'
local json = require 'json.lua'

local Bridge = {}

local MAX_OUTBOX = 200
local MAX_BUFFER = 16 * 1024 * 1024
local BIND_WAIT_SECONDS = 3
local FIXED_PORT_ATTEMPTS = 3

local state = {
  running = false, -- start requested
  loopActive = false, -- main loop running
  instanceId = nil,
  token = nil,
  startedAt = nil,
  startedAtIso = nil,
  ports = nil, -- ports actually open { receive, send }
  cycle = nil, -- sockets of the current cycle
  outbox = {},
  buffer = '',
  session = nil,
  client = nil,
  lastCommandAt = nil,
  lastError = nil,
}

local function now()
  return LrDate.currentTime()
end

--- pcall that fits the context: LrTasks.pcall when we can yield (inside a task), pcall otherwise.
local function safeCall(fn)
  if LrTasks.canYield() then
    return LrTasks.pcall(fn)
  end
  return pcall(fn)
end

local function toHex(data)
  if type(data) ~= 'string' then
    return ''
  end
  if #data == 32 and data:match('^%x+$') then
    return data:lower()
  end
  return (data:gsub('.', function(c) return string.format('%02x', c:byte()) end))
end

local function randomHex(label)
  local parts = {
    label,
    tostring(now()),
    tostring(os.clock()),
    tostring(os.time()),
    tostring({}),
    tostring(math.random()),
    tostring(_PLUGIN and _PLUGIN.path),
    tostring(math.random()),
  }
  return toHex(LrMD5.digest(table.concat(parts, '|')))
end

local function newToken()
  return randomHex('a') .. randomHex('b')
end

local function alive(id)
  return state.running and state.instanceId == id and Config.prefs().instanceId == id
end

local function sleepWhileAlive(id, seconds)
  local deadline = now() + seconds
  while alive(id) and now() < deadline do
    LrTasks.sleep(0.1)
  end
end

--------------------------------------------------------------------------------
-- bridge.json

local function writeBridge(running)
  local ports = state.ports or {}
  local info = {
    protocol = Config.PROTOCOL,
    receivePort = ports.receive,
    sendPort = ports.send,
    token = state.token,
    pluginVersion = Config.PLUGIN_VERSION,
    lrVersion = Config.lrVersion(),
    startedAt = state.startedAtIso,
    running = running,
  }
  local ok, err = safeCall(function()
    LrFileUtils.createAllDirectories(Config.home())
    local file, openErr = io.open(Config.bridgeFile(), 'wb')
    if not file then
      error(openErr or 'cannot open file', 0)
    end
    file:write(json.encode(info))
    file:close()
  end)
  if not ok then
    Log.error('cannot write bridge.json: %s', err)
  end
end

--------------------------------------------------------------------------------
-- Sending

local function sendLine(cycle, line)
  return safeCall(function() cycle.sender:send(line) end)
end

local function flushOutbox(cycle)
  while #state.outbox > 0 and state.cycle == cycle and cycle.senderConnected do
    local line = table.remove(state.outbox, 1)
    local ok, err = sendLine(cycle, line)
    if not ok then
      table.insert(state.outbox, 1, line)
      Log.warn('cannot send queued message: %s', err)
      return
    end
  end
end

--- Sends a message to the server (response or event). Queued if the channel is not ready.
function Bridge.send(message)
  local ok, line = pcall(json.encode, message)
  if not ok then
    Log.error('cannot encode message as JSON (%s): %s', message and message.id, line)
    if type(message) == 'table' and message.type == 'res' and message.id then
      line = json.encode {
        type = 'res',
        id = message.id,
        ok = false,
        error = {
          code = 'INTERNAL',
          message = 'The plugin response could not be encoded as JSON: ' .. tostring(line),
          recoverable = false,
        },
      }
    else
      return false
    end
  end
  line = line .. '\n'
  local cycle = state.cycle
  if cycle and cycle.sender and cycle.senderConnected then
    local sent, err = sendLine(cycle, line)
    if sent then
      return true
    end
    Log.warn('send failed, message queued: %s', err)
  end
  if #state.outbox >= MAX_OUTBOX then
    table.remove(state.outbox, 1)
  end
  state.outbox[#state.outbox + 1] = line
  return false
end

--------------------------------------------------------------------------------
-- Receiving

local function acceptMessage(message)
  if type(message) == 'table' and message.name ~= 'ping' then
    state.lastCommandAt = now()
  end
  Dispatcher.accept(message)
end

local function handleLine(line)
  if line:match('^%s*$') then
    return
  end
  local ok, message = pcall(json.decode, line)
  if not ok then
    Log.warn('unreadable line ignored: %s', line:sub(1, 200))
    return
  end
  acceptMessage(message)
end

--- Splits the incoming stream into JSON lines. LrSocket may deliver one line per call, without "\n",
--- or several lines at once: a leftover that forms complete JSON is treated as a message.
local function feed(chunk)
  if type(chunk) ~= 'string' or chunk == '' then
    return
  end
  state.buffer = state.buffer .. chunk
  while true do
    local index = state.buffer:find('\n', 1, true)
    if not index then
      break
    end
    local line = state.buffer:sub(1, index - 1):gsub('\r$', '')
    state.buffer = state.buffer:sub(index + 1)
    handleLine(line)
  end
  if state.buffer ~= '' then
    local ok, message = pcall(json.decode, state.buffer)
    if ok and type(message) == 'table' then
      state.buffer = ''
      acceptMessage(message)
    elseif #state.buffer > MAX_BUFFER then
      Log.error('incoming message too long (%d bytes): ignored', #state.buffer)
      state.buffer = ''
    end
  end
end

--------------------------------------------------------------------------------
-- Socket cycle

local function onSocketError(cycle, socket, err, label)
  if err == 'timeout' then
    -- No client during the listen period: listen again (as in the SDK sample).
    safeCall(function() socket:reconnect() end)
    return
  end
  Log.warn('%s socket error: %s', label, err)
  if not (cycle.receivePort and cycle.sendPort) then
    cycle.failure = tostring(err)
  else
    cycle.rebind = true
  end
end

--- Opens both sockets, waits for a client, and returns when they must be reopened.
--- Returns 'stopped', 'rebind' or 'bindFailed'.
local function runCycle(id, ports)
  local outcome = 'stopped'
  LrFunctionContext.callWithContext('ClaudeBridge.sockets', function(context)
    local cycle = {
      receivePort = nil,
      sendPort = nil,
      failure = nil,
      rebind = false,
      receiverConnected = false,
      senderConnected = false,
      lastIn = now(),
      staleSince = nil,
    }
    state.cycle = cycle
    state.buffer = ''
    state.outbox = {}

    local function current()
      return state.cycle == cycle
    end

    local okSend, sender = LrTasks.pcall(LrSocket.bind, {
      functionContext = context,
      plugin = _PLUGIN,
      name = 'ClaudeBridge responses',
      address = 'localhost',
      port = ports.send,
      mode = 'send',
      onConnecting = function(_, port)
        cycle.sendPort = port
      end,
      onConnected = function()
        cycle.senderConnected = true
        if current() then
          Log.info('response channel connected')
          flushOutbox(cycle)
        end
      end,
      onMessage = function()
        -- outgoing channel: nothing to read
      end,
      onClosed = function()
        if cycle.senderConnected and current() then
          Log.info('response channel closed')
        end
        cycle.senderConnected = false
        cycle.rebind = true
      end,
      onError = function(socket, err)
        onSocketError(cycle, socket, err, 'response')
      end,
    })
    cycle.sender = okSend and sender or nil

    local okReceive, receiver = LrTasks.pcall(LrSocket.bind, {
      functionContext = context,
      plugin = _PLUGIN,
      name = 'ClaudeBridge commands',
      address = 'localhost',
      port = ports.receive,
      mode = 'receive',
      onConnecting = function(_, port)
        cycle.receivePort = port
      end,
      onConnected = function()
        cycle.receiverConnected = true
        cycle.lastIn = now()
        if current() then
          Log.info('client connected to the command channel')
        end
      end,
      onMessage = function(_, message)
        cycle.lastIn = now()
        if current() then
          feed(message)
        end
      end,
      onClosed = function()
        if cycle.receiverConnected and current() then
          Log.info('client disconnected')
        end
        cycle.receiverConnected = false
        cycle.rebind = true
      end,
      onError = function(socket, err)
        onSocketError(cycle, socket, err, 'command')
      end,
    })
    cycle.receiver = okReceive and receiver or nil

    if not okSend then
      cycle.failure = tostring(sender)
    elseif not okReceive then
      cycle.failure = tostring(receiver)
    end

    local waitStart = now()
    while not cycle.failure and not (cycle.receivePort and cycle.sendPort)
        and now() - waitStart < BIND_WAIT_SECONDS and alive(id) do
      LrTasks.sleep(0.1)
    end

    if alive(id) and (cycle.failure or not (cycle.receivePort and cycle.sendPort)) then
      outcome = 'bindFailed'
      state.lastError = cycle.failure or 'ports not obtained'
    elseif alive(id) then
      state.ports = { receive = cycle.receivePort, send = cycle.sendPort }
      state.lastError = nil
      writeBridge(true)
      Log.info('listening on localhost: commands %d, responses %d', cycle.receivePort, cycle.sendPort)

      while alive(id) and not cycle.rebind do
        LrTasks.sleep(0.25)
        if cycle.receivePort ~= state.ports.receive or cycle.sendPort ~= state.ports.send then
          state.ports = { receive = cycle.receivePort, send = cycle.sendPort }
          writeBridge(true)
          Log.info('ports changed: commands %d, responses %d', cycle.receivePort, cycle.sendPort)
        end
        -- Watchdog: the server sends a ping every 2 s while connected.
        -- The silence must last 2 more seconds so that late messages get through
        -- after Lightroom was blocked.
        if cycle.receiverConnected and now() - cycle.lastIn > Config.WATCHDOG_SECONDS then
          cycle.staleSince = cycle.staleSince or now()
          if now() - cycle.staleSince > 2 then
            Log.warn('no message for %d s: reopening the sockets', Config.WATCHDOG_SECONDS)
            cycle.rebind = true
          end
        else
          cycle.staleSince = nil
        end
      end
      outcome = alive(id) and 'rebind' or 'stopped'
    end

    state.cycle = nil
    state.session = nil
    state.client = nil
    if cycle.sender then
      safeCall(function() cycle.sender:close() end)
    end
    if cycle.receiver then
      safeCall(function() cycle.receiver:close() end)
    end
  end)
  return outcome
end

local function mainLoop(id)
  local ports = Config.ports()
  local failures = 0
  while alive(id) do
    local started = now()
    local outcome = runCycle(id, ports)
    if outcome == 'bindFailed' then
      failures = failures + 1
      Log.warn('cannot open ports %d/%d (attempt %d): %s',
        ports.receive, ports.send, failures, state.lastError)
      if failures >= FIXED_PORT_ATTEMPTS and ports.receive ~= 0 then
        Log.warn('ports in use: falling back to system-chosen ports (published in bridge.json)')
        ports = { receive = 0, send = 0 }
      end
      sleepWhileAlive(id, math.min(5, 0.5 * failures))
    elseif outcome == 'rebind' then
      failures = 0
      if state.ports then
        ports = { receive = state.ports.receive, send = state.ports.send }
      end
      if now() - started < 1 then
        sleepWhileAlive(id, 1)
      else
        sleepWhileAlive(id, 0.2)
      end
    end
  end
end

--------------------------------------------------------------------------------
-- Start / stop

local function launch()
  state.running = true
  state.loopActive = true
  local id = randomHex('instance'):sub(1, 16)
  state.instanceId = id
  Config.prefs().instanceId = id
  state.token = newToken()
  state.startedAt = now()
  state.startedAtIso = os.date('!%Y-%m-%dT%H:%M:%SZ')
  state.ports = nil
  state.session = nil
  state.client = nil

  local token = state.token

  --- Does bridge.json still belong to this instance? (a newer instance may have rewritten it)
  local function bridgeFileIsOurs()
    local ok, content = safeCall(function() return LrFileUtils.readFile(Config.bridgeFile()) end)
    if not ok or type(content) ~= 'string' then
      return true
    end
    local decoded, info = pcall(json.decode, content)
    if not decoded or type(info) ~= 'table' then
      return true
    end
    return info.token == token
  end

  LrTasks.startAsyncTask(function()
    Log.info('starting Claude Bridge %s (Lightroom %s, plugin %s, developer mode %s)',
      Config.PLUGIN_VERSION, Config.lrVersion(), _PLUGIN.path, tostring(Config.devMode()))
    Log.debug('number check: %s / %s', json.encode(0.5), tostring(json.decode('0.5')))
    while alive(id) do
      local ok, err = LrTasks.pcall(mainLoop, id)
      if not ok then
        Log.error('bridge loop interrupted: %s', err)
        state.lastError = tostring(err)
        sleepWhileAlive(id, 2)
      end
    end
    -- Preferences are not enough: after a reload, the old instance may still read its own id
    -- there. The token in bridge.json, however, changes as soon as the new instance listens.
    if Config.prefs().instanceId == id and bridgeFileIsOurs() then
      writeBridge(false)
      Log.info('bridge stopped')
    else
      Log.info('old bridge instance stopped (plug-in reloaded), bridge.json left to the new one')
    end
    if state.instanceId == id then
      state.loopActive = false
    end
  end, 'ClaudeBridge')
end

local pendingLaunch = false

--- Starts the loop again once the previous one has released the ports (5 s at most).
local function launchWhenStopped()
  if pendingLaunch then
    return
  end
  pendingLaunch = true
  LrTasks.startAsyncTask(function()
    local deadline = now() + 5
    while state.loopActive and now() < deadline do
      LrTasks.sleep(0.1)
    end
    pendingLaunch = false
    launch()
  end, 'ClaudeBridge.restart')
end

--- Starts the bridge. Returns false if it is already running.
function Bridge.start()
  if state.loopActive and state.running then
    return false
  end
  if state.loopActive then
    launchWhenStopped() -- stop in progress
  else
    launch()
  end
  return true
end

--- Requests a stop (the loop closes the sockets and sets running=false in bridge.json).
function Bridge.stop()
  state.running = false
end

function Bridge.isStopped()
  return not state.loopActive
end

--- Stops then starts the bridge again (new token). Useful after a port change.
function Bridge.restart()
  Bridge.stop()
  launchWhenStopped()
end

--- Runtime information (status command).
function Bridge.runtime()
  return {
    pluginVersion = Config.PLUGIN_VERSION,
    devMode = Config.devMode(),
    queueLength = Queue.length(),
    lanes = Queue.describe(),
    uptimeSeconds = state.startedAt and math.floor(now() - state.startedAt) or 0,
  }
end

--- Readable summary for the "Bridge status" menu and the Plug-in Manager.
function Bridge.describe()
  local cycle = state.cycle
  local lines = {}
  local summary
  if not state.running then
    summary = 'stopped'
  elseif cycle and cycle.receiverConnected and cycle.senderConnected then
    summary = 'connected' .. (state.client and (' (' .. state.client .. ')') or '')
  elseif state.ports then
    summary = 'waiting for the Claude server'
  else
    summary = 'opening ports…'
  end
  lines[#lines + 1] = 'Status: ' .. summary
  if state.ports then
    lines[#lines + 1] = string.format('Ports: commands %d, responses %d (localhost)', state.ports.receive, state.ports.send)
  end
  if state.lastCommandAt then
    lines[#lines + 1] = 'Last command: ' .. string.format('%d', now() - state.lastCommandAt) .. ' s ago'
  end
  local lanes = Queue.describe()
  lines[#lines + 1] = 'Commands running: ' .. string.format('%d', #lanes.running) .. ', waiting: '
    .. string.format('%d', lanes.waiting) .. (lanes.serial and ' (one at a time: ".serial" file present)' or '')
  lines[#lines + 1] = 'Developer mode: ' .. (Config.devMode() and 'on' or 'off')
  if state.lastError then
    lines[#lines + 1] = 'Last error: ' .. tostring(state.lastError)
  end
  lines[#lines + 1] = 'Log: ' .. Log.path()
  return { summary = summary, text = table.concat(lines, '\n') }
end

Dispatcher.init {
  send = Bridge.send,
  token = function() return state.token end,
  runtime = Bridge.runtime,
  onHello = function(session, payload)
    state.session = session
    local client = type(payload.client) == 'string' and payload.client or 'unknown client'
    if type(payload.clientVersion) == 'string' then
      client = client .. ' ' .. payload.clientVersion
    end
    state.client = client
    Log.info('session opened by %s', client)
  end,
  onBye = function(_, reason)
    Log.info('session closed by the server (%s)', reason or 'no reason given')
    state.session = nil
    state.client = nil
  end,
}

return Bridge
