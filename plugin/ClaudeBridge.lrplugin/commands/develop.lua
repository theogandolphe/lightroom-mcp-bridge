--[[
  Develop commands: read and write develop settings.

  Writes go through commands/_write.lua (one undo entry, named history step, readback).
  dump_param_ranges is a developer command used once to build the server's parameter table.
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_READ = 20
local MAX_WRITE = 50

--- Keys never written through apply_settings: a masks table would replace every mask of the photo.
local FORBIDDEN_KEYS = { MaskGroupBasedCorrections = true }

local function pick(settings, keys, includeMasks)
  local out = {}
  if type(keys) == 'table' and #keys > 0 then
    for _, key in ipairs(keys) do
      if type(key) == 'string' and (includeMasks or not FORBIDDEN_KEYS[key]) then
        out[key] = Develop.plain(settings[key])
      end
    end
    return out
  end
  for key, value in pairs(settings) do
    if type(key) == 'string' and (includeMasks or not FORBIDDEN_KEYS[key]) then
      out[key] = Develop.plain(value)
    end
  end
  return out
end

--------------------------------------------------------------------------------
-- Reading

function commands.get_develop_settings(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_READ then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_READ .. ' photos per call.')
  end
  local rows = Photos.rows(catalog, photos)
  local result = {}
  for i, photo in ipairs(photos) do
    local settings = photo:getDevelopSettings()
    local row = rows[i]
    row.masks = Develop.maskCount(settings)
    row.settings = pick(settings, payload.keys, payload.includeMasks == true)
    result[i] = row
  end
  return { photos = result }
end

--------------------------------------------------------------------------------
-- Writing

local function countKeys(settings)
  local count = 0
  for _ in pairs(settings) do
    count = count + 1
  end
  return count
end

--- payload: { items = [{ id, settings }], historyName, snapshotIds?, snapshotName? }
function commands.apply_settings(payload)
  local catalog = Photos.catalog()
  if type(payload.items) ~= 'table' or #payload.items == 0 then
    ctx.errors.raise('INVALID_PARAMS', 'At least one photo with settings is required.')
  end
  if #payload.items > MAX_WRITE then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_WRITE .. ' photos per call.')
  end
  local historyName = type(payload.historyName) == 'string' and payload.historyName ~= '' and payload.historyName
    or 'Claude – settings'

  local ids = {}
  for i, entry in ipairs(payload.items) do
    if type(entry) ~= 'table' or type(entry.settings) ~= 'table' or countKeys(entry.settings) == 0 then
      ctx.errors.raise('INVALID_PARAMS', 'Each item needs an id and a non-empty settings table.')
    end
    for key in pairs(entry.settings) do
      if type(key) ~= 'string' or FORBIDDEN_KEYS[key] then
        ctx.errors.raise('INVALID_PARAMS', 'Setting "' .. tostring(key) .. '" cannot be written with this command.')
      end
    end
    ids[i] = entry.id
  end
  local photos = Photos.resolve(catalog, ids)

  local items = {}
  for i, photo in ipairs(photos) do
    if photo:getRawMetadata('isVideo') then
      ctx.errors.raise('INVALID_PARAMS', 'Photo ' .. tostring(photo.localIdentifier) .. ' is a video: develop settings do not apply.')
    end
    local settings = payload.items[i].settings
    local before = photo:getDevelopSettings()
    local keys = {}
    for key in pairs(settings) do
      keys[#keys + 1] = key
    end
    items[i] = { photo = photo, settings = settings, keys = keys, before = pick(before, keys, false) }
  end

  Write.guard(photos)
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)

  local outcome = Write.applySettings(catalog, items, historyName, historyName)

  local rows = Photos.rows(catalog, photos)
  local result = {}
  for i, item in ipairs(items) do
    local row = rows[i]
    row.before = item.before
    row.applied = pick(item.photo:getDevelopSettings(), item.keys, false)
    result[i] = row
  end
  return {
    photos = result,
    historyName = historyName,
    snapshots = snapshots,
    settled = outcome.settled,
    waitedMs = outcome.waitedMs,
  }
end

--------------------------------------------------------------------------------
-- Develop controller: automatic settings and full reset (Develop module, one photo at a time)

local MAX_CONTROLLER = 5

--- Settings watched to tell when an automatic adjustment is finished.
local WATCHED = {
  tone = { 'Exposure2012', 'Contrast2012', 'Highlights2012', 'Shadows2012', 'Whites2012', 'Blacks2012', 'Vibrance', 'Saturation' },
  whiteBalance = { 'WhiteBalance', 'Temperature', 'Tint' },
}

local function differs(a, b, keys)
  for _, key in ipairs(keys) do
    local x, y = a[key], b[key]
    if type(x) == 'number' and type(y) == 'number' then
      if math.abs(x - y) > 0.0005 then
        return true
      end
    elseif x ~= y then
      return true
    end
  end
  return false
end

--- Waits until the watched settings have changed and then stayed the same for 1 s
--- (at least 2 s, at most 8 s: the automatic functions return nothing). Returns changed, seconds.
local function waitStable(photo, before, keys)
  local elapsed, stableFor, changed = 0, 0, false
  local last = before
  while elapsed < 8 do
    LrTasks.sleep(0.25)
    elapsed = elapsed + 0.25
    local now = photo:getDevelopSettings()
    if differs(now, last, keys) then
      changed = true
      stableFor = 0
    else
      stableFor = stableFor + 0.25
    end
    last = now
    if elapsed >= 2 and stableFor >= 1 then
      break
    end
  end
  return changed or differs(last, before, keys), elapsed
end

local function controllerPhotos(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_CONTROLLER then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_CONTROLLER .. ' photos per call (each one is opened in Develop).')
  end
  return catalog, photos
end

--- payload: { ids (≤ 5), kind = 'tone' | 'whiteBalance', snapshotIds?, snapshotName? }
function commands.auto_adjust(payload)
  local keys = WATCHED[payload.kind]
  if not keys then
    ctx.errors.raise('INVALID_PARAMS', 'kind must be "tone" or "whiteBalance".')
  end
  local catalog, photos = controllerPhotos(payload)
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
  local rows = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    Develop.ensure(catalog, photo)
    local before = photo:getDevelopSettings()
    Develop.check(catalog, photo)
    if payload.kind == 'tone' then
      LrDevelopController.setAutoTone()
    else
      LrDevelopController.setAutoWhiteBalance()
    end
    local changed, seconds = waitStable(photo, before, keys)
    rows[i].before = pick(before, keys, false)
    rows[i].applied = pick(photo:getDevelopSettings(), keys, false)
    rows[i].changed = changed
    rows[i].waitedMs = math.floor(seconds * 1000)
  end
  return { photos = rows, snapshots = snapshots }
end

--- payload: { ids (≤ 5), keys = settings to report, snapshotIds?, snapshotName? }
--- Resets every Develop adjustment of each photo (same as the Reset button).
function commands.reset_all(payload)
  local catalog, photos = controllerPhotos(payload)
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
  local keys = type(payload.keys) == 'table' and payload.keys or {}
  local rows = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    Develop.ensure(catalog, photo)
    local before = photo:getDevelopSettings()
    Develop.check(catalog, photo)
    LrDevelopController.resetAllDevelopAdjustments()
    LrTasks.sleep(1)
    local after = photo:getDevelopSettings()
    rows[i].before = pick(before, keys, false)
    rows[i].applied = pick(after, keys, false)
    rows[i].masks = Develop.maskCount(after)
  end
  return { photos = rows, snapshots = snapshots }
end

--------------------------------------------------------------------------------
-- Developer command: ranges of the Develop controller parameters

--- payload: { id?, params = { 'Exposure', … }, defaults? }
--- Reads min / max / current value of each parameter in the Develop module. With `defaults`, also
--- resets everything once to read the default values, then restores the settings: virtual copies only.
function commands.dump_param_ranges(payload)
  local catalog = Photos.catalog()
  if type(payload.params) ~= 'table' or #payload.params == 0 then
    ctx.errors.raise('INVALID_PARAMS', 'params (list of Develop parameter names) is required.')
  end
  local photo
  if payload.id ~= nil then
    photo = Photos.resolve(catalog, { payload.id })[1]
  else
    photo = catalog:getTargetPhoto()
    if not photo then
      ctx.errors.raise('INVALID_PARAMS', 'No active photo: select one or pass an id.')
    end
  end
  local wantDefaults = payload.defaults == true
  if wantDefaults and not photo:getRawMetadata('isVirtualCopy') then
    ctx.errors.raise('INVALID_PARAMS', 'defaults resets the photo for a moment: only allowed on a virtual copy.')
  end

  Develop.ensure(catalog, photo)

  local ranges, failed = {}, {}
  for _, name in ipairs(payload.params) do
    local entry = {}
    local okRange, min, max = LrTasks.pcall(LrDevelopController.getRange, name)
    if okRange and type(min) == 'number' and type(max) == 'number' then
      entry.min, entry.max = min, max
    end
    local okValue, value = LrTasks.pcall(LrDevelopController.getValue, name)
    if okValue then
      entry.value = Develop.plain(value)
      entry.type = type(value)
    end
    if okRange or okValue then
      ranges[name] = entry
    else
      failed[#failed + 1] = name
    end
  end

  local restored = nil
  if wantDefaults then
    local saved = photo:getDevelopSettings()
    Develop.check(catalog, photo)
    LrDevelopController.resetAllDevelopAdjustments()
    LrTasks.sleep(1.5)
    for name, entry in pairs(ranges) do
      local ok, value = LrTasks.pcall(LrDevelopController.getValue, name)
      if ok then
        entry.default = Develop.plain(value)
      end
    end
    local outcome = Write.applySettings(catalog, { { photo = photo, settings = saved } },
      'Claude – restore after range dump', 'Claude – restore after range dump')
    restored = outcome.settled
  end

  local okVersion, processVersion = LrTasks.pcall(LrDevelopController.getProcessVersion)
  return {
    photo = Photos.rows(catalog, { photo })[1],
    processVersion = okVersion and processVersion or nil,
    ranges = ranges,
    failed = failed,
    restored = restored,
  }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  get_develop_settings = 'read', apply_settings = 'write', auto_adjust = 'ui', reset_all = 'ui',
}

return commands
