--[[
  Bridge configuration: constants, shared folders, plugin preferences.

  Folder shared with the MCP server: %USERPROFILE%\.claude-lightroom-bridge\
  (outside AppData: the Claude app, installed as MSIX, virtualizes AppData for its processes).
]]

local LrApplication = import 'LrApplication'
local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'
local LrPrefs = import 'LrPrefs'

local Config = {
  PLUGIN_VERSION = '0.12.1',
  PROTOCOL = 1,
  DEFAULT_RECEIVE_PORT = 47621,
  DEFAULT_SEND_PORT = 47622,
  -- With no message from the server for this long (it pings every 2 s), the sockets are reopened.
  WATCHDOG_SECONDS = 20,
}

-- Developer mode by default when a `.devmode` file sits in the plugin folder
-- (the repository loaded as-is). Can be changed in the Plug-in Manager.
local devMarker = false
do
  local ok, exists = pcall(function()
    return LrFileUtils.exists(LrPathUtils.child(_PLUGIN.path, '.devmode'))
  end)
  devMarker = ok and exists and true or false
end

--- An empty file named ".serial" in the plugin folder puts every command back in one queue (as before the
--- lanes of 0.11): for a problem in the field, without a code change. Read at each call.
function Config.serial()
  local ok, exists = pcall(function()
    return LrFileUtils.exists(LrPathUtils.child(_PLUGIN.path, '.serial'))
  end)
  return ok and exists and true or false
end

function Config.prefs()
  return LrPrefs.prefsForPlugin()
end

function Config.home()
  return LrPathUtils.child(LrPathUtils.getStandardFilePath('home'), '.claude-lightroom-bridge')
end

function Config.logsDir()
  return LrPathUtils.child(Config.home(), 'logs')
end

function Config.bridgeFile()
  return LrPathUtils.child(Config.home(), 'bridge.json')
end

function Config.devMode()
  local value = Config.prefs().devMode
  if value == nil then
    return devMarker
  end
  return value == true
end

local function validPort(value)
  local port = tonumber(value)
  if port and port >= 1024 and port <= 65535 and port == math.floor(port) then
    return port
  end
  return nil
end

--- Configured ports (preferences, otherwise defaults).
function Config.ports()
  local prefs = Config.prefs()
  local receive = validPort(prefs.receivePort) or Config.DEFAULT_RECEIVE_PORT
  local send = validPort(prefs.sendPort) or Config.DEFAULT_SEND_PORT
  if receive == send then
    receive, send = Config.DEFAULT_RECEIVE_PORT, Config.DEFAULT_SEND_PORT
  end
  return { receive = receive, send = send }
end

Config.validPort = validPort

--- Lightroom version as "15.6" (or "15.6.1").
function Config.lrVersion()
  local ok, v = pcall(LrApplication.versionTable)
  if ok and type(v) == 'table' and type(v.major) == 'number' then
    local text = string.format('%d.%d', v.major, v.minor or 0)
    if type(v.revision) == 'number' and v.revision > 0 then
      text = text .. '.' .. string.format('%d', v.revision)
    end
    return text
  end
  return tostring(LrApplication.versionString())
end

function Config.lrBuild()
  local ok, v = pcall(LrApplication.versionTable)
  if ok and type(v) == 'table' and v.build_version then
    return tostring(v.build_version)
  end
  return nil
end

return Config
