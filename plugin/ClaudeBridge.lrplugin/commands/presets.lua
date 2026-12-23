--[[
  Develop presets: list, read, apply, and write a new preset file.

  - Presets come from LrApplication.developPresetFolders() (the Presets panel, Adobe's included).
  - apply_preset never passes the 4th argument of applyDevelopPreset (updateAISettings): it can hang
    Lightroom on a modal dialog.
  - write_preset_file writes an .xmp built by the server into the user's Camera Raw "Settings" folder
    (the folder of the user's own presets). It never replaces a file; Lightroom shows the new preset
    after a restart. The plugin writes it because the server, under the Claude app (MSIX), cannot
    reach the real AppData folder.
]]

local ctx = ...
local LrApplication = ctx.import 'LrApplication'
local LrDate = ctx.import 'LrDate'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_LIST = 1000
local MAX_PHOTOS = 50

local function eachPreset(fn)
  for _, folder in ipairs(LrApplication.developPresetFolders() or {}) do
    local folderName = folder:getName()
    for _, preset in ipairs(folder:getDevelopPresets() or {}) do
      if fn(preset, folderName, folder) == false then
        return
      end
    end
  end
end

local function describe(preset, folderName)
  local ok, file = LrTasks.pcall(function() return preset:getFile() end)
  return {
    uuid = preset:getUuid(),
    name = preset:getName(),
    folder = folderName,
    file = ok and file or nil,
  }
end

--- Finds a preset by uuid, or by exact name (case ignored when no exact match). Raises NOT_FOUND / INVALID_PARAMS.
local function findPreset(wanted)
  if type(wanted) ~= 'string' or wanted == '' then
    ctx.errors.raise('INVALID_PARAMS', 'A preset uuid or name is required.')
  end
  local byUuid = LrApplication.developPresetByUuid(wanted)
  if byUuid then
    local parent = byUuid:getParent()
    return byUuid, parent and parent:getName() or nil
  end
  local exact, loose = {}, {}
  local lower = wanted:lower()
  eachPreset(function(preset, folderName)
    local name = preset:getName()
    if name == wanted then
      exact[#exact + 1] = { preset = preset, folder = folderName }
    elseif name:lower() == lower then
      loose[#loose + 1] = { preset = preset, folder = folderName }
    end
  end)
  local found = #exact > 0 and exact or loose
  if #found == 0 then
    ctx.errors.raise('NOT_FOUND', 'No develop preset named "' .. wanted .. '". Use list_presets to see the names.')
  end
  if #found > 1 then
    local where = {}
    for _, entry in ipairs(found) do
      where[#where + 1] = '"' .. entry.folder .. '" (uuid ' .. entry.preset:getUuid() .. ')'
    end
    ctx.errors.raise('INVALID_PARAMS', 'Several presets are named "' .. wanted .. '": in ' .. table.concat(where, ', ')
      .. '. Give the uuid.')
  end
  return found[1].preset, found[1].folder
end

--- The user's Camera Raw "Settings" folder, found from the files of the user's own presets.
local function userPresetDir()
  local counts, best, bestCount = {}, nil, 0
  eachPreset(function(preset)
    local ok, file = LrTasks.pcall(function() return preset:getFile() end)
    if ok and type(file) == 'string' then
      local dir = LrPathUtils.parent(file)
      local parent = dir and LrPathUtils.parent(dir)
      if dir and parent and LrPathUtils.leafName(dir):lower() == 'settings'
          and LrPathUtils.leafName(parent):lower() == 'cameraraw' then
        counts[dir] = (counts[dir] or 0) + 1
        if counts[dir] > bestCount then
          best, bestCount = dir, counts[dir]
        end
      end
    end
  end)
  return best
end

--------------------------------------------------------------------------------

--- payload: { filter? (text in the name or folder) }
function commands.list_presets(payload)
  local filter = type(payload.filter) == 'string' and payload.filter ~= '' and payload.filter:lower() or nil
  local userDir = userPresetDir()
  local rows, total, truncated = {}, 0, false
  eachPreset(function(preset, folderName)
    local name = preset:getName()
    if not filter or name:lower():find(filter, 1, true) or folderName:lower():find(filter, 1, true) then
      total = total + 1
      if #rows < MAX_LIST then
        local row = { uuid = preset:getUuid(), name = name, folder = folderName }
        local ok, file = LrTasks.pcall(function() return preset:getFile() end)
        if userDir and ok and type(file) == 'string' and LrPathUtils.parent(file) == userDir then
          row.user = true
        end
        rows[#rows + 1] = row
      else
        truncated = true
      end
    end
  end)
  return { presets = rows, total = total, truncated = truncated, userDir = userDir }
end

--- payload: { preset = uuid or name, includeFile? }
function commands.get_preset(payload)
  local preset, folderName = findPreset(payload.preset)
  local result = describe(preset, folderName)
  result.settings = Develop.plain(preset:getSetting() or {})
  if payload.includeFile and type(result.file) == 'string' then
    local content = LrFileUtils.readFile(result.file)
    if type(content) == 'string' and #content < 2000000 then
      result.content = content
    end
  end
  return result
end

--- payload: { ids (≤ 50), preset = uuid or name, amount? (0–200), keys (settings to read back),
---            historyName, snapshotIds?, snapshotName? }
function commands.apply_preset(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end
  local preset, folderName = findPreset(payload.preset)
  local amount = payload.amount
  if amount ~= nil and (type(amount) ~= 'number' or amount < 0 or amount > 200) then
    ctx.errors.raise('INVALID_PARAMS', 'amount must be a number from 0 to 200.')
  end
  -- Settings read back: the ones the preset sets (plain values only), unless the server names them.
  local keys = type(payload.keys) == 'table' and #payload.keys > 0 and payload.keys or nil
  if not keys then
    keys = {}
    for key, value in pairs(preset:getSetting() or {}) do
      if type(key) == 'string' and type(value) ~= 'table' then
        keys[#keys + 1] = key
      end
    end
  end

  local before = {}
  for i, photo in ipairs(photos) do
    if photo:getRawMetadata('isVideo') then
      ctx.errors.raise('INVALID_PARAMS', 'Photo ' .. tostring(photo.localIdentifier) .. ' is a video.')
    end
    before[i] = photo:getDevelopSettings()
  end
  Write.guard(photos)
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)

  local name = preset:getName()
  local historyName = type(payload.historyName) == 'string' and payload.historyName or ('Claude – preset ' .. name)
  Write.run(catalog, historyName, function()
    for _, photo in ipairs(photos) do
      if amount ~= nil then
        photo:applyDevelopPreset(preset, nil, amount)
      else
        photo:applyDevelopPreset(preset)
      end
    end
  end)

  -- Let Lightroom finish before reading back.
  local started = LrDate.currentTime()
  LrTasks.sleep(0.3)
  local rows = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    local after = photo:getDevelopSettings()
    local b, a = {}, {}
    for _, key in ipairs(keys) do
      b[key] = Develop.plain(before[i][key])
      a[key] = Develop.plain(after[key])
    end
    rows[i].before = b
    rows[i].applied = a
  end
  return {
    photos = rows,
    preset = { uuid = preset:getUuid(), name = name, folder = folderName },
    amount = amount,
    snapshots = snapshots,
    historyName = historyName,
    waitedMs = math.floor((LrDate.currentTime() - started) * 1000),
  }
end

--- payload: { fileName ("Name.xmp"), content, presetName }
function commands.write_preset_file(payload)
  local fileName, content, presetName = payload.fileName, payload.content, payload.presetName
  if type(fileName) ~= 'string' or not fileName:match('^[%w][%w %-_&%(%)%.,\']*%.xmp$') or fileName:find('..', 1, true) then
    ctx.errors.raise('INVALID_PARAMS', 'fileName must be a plain name ending in .xmp (letters, digits, spaces, - _ & ( ) . , \').')
  end
  if type(content) ~= 'string' or not content:find('crs:', 1, true) or #content > 500000 then
    ctx.errors.raise('INVALID_PARAMS', 'content must be a Camera Raw preset (.xmp text).')
  end
  if type(presetName) ~= 'string' or presetName == '' then
    ctx.errors.raise('INVALID_PARAMS', 'presetName is required.')
  end

  -- Never two presets with the same name, never over an existing file.
  local lower = presetName:lower()
  eachPreset(function(preset, folderName)
    if preset:getName():lower() == lower then
      ctx.errors.raise('INVALID_PARAMS', 'A preset named "' .. preset:getName() .. '" already exists (folder "'
        .. folderName .. '"). Choose another name: existing presets are never replaced.')
    end
  end)
  local dir = userPresetDir()
  if not dir then
    ctx.errors.raise('NOT_FOUND', 'Could not find the Camera Raw Settings folder of your own presets.')
  end
  local path = LrPathUtils.child(dir, fileName)
  if LrFileUtils.exists(path) then
    ctx.errors.raise('INVALID_PARAMS', 'The file "' .. fileName .. '" already exists in ' .. dir .. '. It is never replaced.')
  end

  local file, err = io.open(path, 'wb')
  if not file then
    ctx.errors.raise('INTERNAL', 'Cannot write ' .. path .. ': ' .. tostring(err))
  end
  file:write(content)
  file:close()
  ctx.log.info('preset file written: %s (%d bytes)', path, #content)
  return { path = path, bytes = #content }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  list_presets = 'read', get_preset = 'read', apply_preset = 'write', write_preset_file = 'write',
}

return commands
