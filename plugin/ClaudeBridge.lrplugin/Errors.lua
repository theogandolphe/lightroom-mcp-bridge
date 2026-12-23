--[[
  Protocol errors (see docs/protocol.md, "Error codes").

  A command reports an expected error with Errors.raise('NOT_FOUND', 'Photo 42 not found.').
  Any other Lua error becomes INTERNAL.
]]

local Errors = {}

Errors.CODES = {
  BAD_TOKEN = true,
  BUSY = true,
  UNKNOWN_COMMAND = true,
  INVALID_PARAMS = true,
  NOT_FOUND = true,
  NOT_DEVELOP = true,
  FILE_MISSING = true,
  CATALOG_BUSY = true,
  RELOAD_NEEDED = true,
  TIMEOUT = true,
  LR_ERROR = true,
  UNSUPPORTED = true,
  INTERNAL = true,
}

--- Raises a protocol error. The message is passed through by the server as is.
function Errors.raise(code, message)
  error('CLB:' .. tostring(code) .. ':' .. tostring(message or code), 0)
end

--- Turns a caught error into (code, message).
function Errors.parse(err)
  if type(err) == 'table' and type(err.code) == 'string' then
    return err.code, tostring(err.message or err.code)
  end
  local text = tostring(err)
  local code, message = text:match('CLB:([%u_]+):(.*)$')
  if code and Errors.CODES[code] then
    return code, message
  end
  return 'INTERNAL', text
end

return Errors
