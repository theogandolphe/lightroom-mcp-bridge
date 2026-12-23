--[[
  Plugin log: %USERPROFILE%\.claude-lightroom-bridge\logs\plugin.log
  (rotated at 2 MB to plugin.log.1). "debug" level in developer mode, "info" otherwise.

  Usage: Log.info('port %d open', port)
]]

local LrFileUtils = import 'LrFileUtils'
local LrPathUtils = import 'LrPathUtils'

local Config = require 'Config.lua'

local Log = {}

local LEVELS = { debug = 10, info = 20, warn = 30, error = 40 }
local MAX_BYTES = 2 * 1024 * 1024
local writes = 0
local dirReady = false

function Log.path()
  return LrPathUtils.child(Config.logsDir(), 'plugin.log')
end

local function rotate(path)
  local attrs = LrFileUtils.fileAttributes(path)
  if attrs and attrs.fileSize and attrs.fileSize > MAX_BYTES then
    -- Only our own log file is replaced here.
    local old = path .. '.1'
    if LrFileUtils.exists(old) then
      LrFileUtils.delete(old)
    end
    LrFileUtils.move(path, old)
  end
end

local function render(fmt, ...)
  local count = select('#', ...)
  if count == 0 then
    return tostring(fmt)
  end
  local args = { ... }
  for i = 1, count do
    if type(args[i]) ~= 'number' then
      args[i] = tostring(args[i])
    end
  end
  local ok, text = pcall(string.format, tostring(fmt), unpack(args, 1, count))
  if ok then
    return text
  end
  local parts = { tostring(fmt) }
  for i = 1, count do
    parts[#parts + 1] = tostring(args[i])
  end
  return table.concat(parts, ' ')
end

local function write(level, fmt, ...)
  local threshold = Config.devMode() and LEVELS.debug or LEVELS.info
  if LEVELS[level] < threshold then
    return
  end
  local line = string.format('%s %-5s %s\n', os.date('%Y-%m-%d %H:%M:%S'), string.upper(level), render(fmt, ...))
  pcall(function()
    if not dirReady then
      LrFileUtils.createAllDirectories(Config.logsDir())
      dirReady = true
    end
    local path = Log.path()
    writes = writes + 1
    if writes % 200 == 1 then
      rotate(path)
    end
    local file = io.open(path, 'ab')
    if file then
      file:write(line)
      file:close()
    end
  end)
end

function Log.debug(fmt, ...)
  write('debug', fmt, ...)
end

function Log.info(fmt, ...)
  write('info', fmt, ...)
end

function Log.warn(fmt, ...)
  write('warn', fmt, ...)
end

function Log.error(fmt, ...)
  write('error', fmt, ...)
end

return Log
