--[[
  Removing photos from the catalog, on request.

  remove_from_catalog takes photos out of the catalog with LrSelection.removeFromCatalog() (SDK 14.3): the plugin
  selects exactly the photos asked for, checks that the selection is those photos and nothing else, removes, then
  checks that they are gone and that every file is still on disk. It never deletes a file.
  A master goes with its virtual copies (Lightroom's rule): it is refused unless `masters` is true.
]]

local ctx = ...
local LrApplicationView = ctx.import 'LrApplicationView'
local LrDate = ctx.import 'LrDate'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrSelection = ctx.import 'LrSelection'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')

local commands = {}

local MAX_REMOVE = 50
local KEYS = { 'path', 'uuid', 'isVirtualCopy' }

-- One raw metadata value of one photo, nil when Lightroom refuses the key.
local function rawValue(photo, key)
  local ok, value = LrTasks.pcall(function() return photo:getRawMetadata(key) end)
  return ok and value or nil
end

local function describe(catalog, photos)
  local raw = catalog:batchGetRawMetadata(photos, KEYS) or {}
  local formatted = catalog:batchGetFormattedMetadata(photos, { 'fileName', 'copyName' }) or {}
  local items = {}
  for i, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local text = formatted[photo] or {}
    local item = {
      photo = photo,
      id = photo.localIdentifier,
      uuid = meta.uuid,
      path = meta.path,
      fileName = (type(text.fileName) == 'string' and text.fileName ~= '' and text.fileName)
        or (type(meta.path) == 'string' and LrPathUtils.leafName(meta.path)) or nil,
      copyName = type(text.copyName) == 'string' and text.copyName ~= '' and text.copyName or nil,
      virtualCopy = meta.isVirtualCopy == true,
      copies = {},
    }
    if item.virtualCopy then
      local master = rawValue(photo, 'masterPhoto')
      item.master = type(master) == 'table' and master.localIdentifier or nil
    else
      local copies = rawValue(photo, 'virtualCopies')
      if type(copies) == 'table' then
        for _, copy in ipairs(copies) do
          item.copies[#item.copies + 1] = copy.localIdentifier
        end
      end
    end
    item.fileExists = type(item.path) == 'string' and LrFileUtils.exists(item.path) == 'file'
    items[i] = item
  end
  return items
end

local function entry(item)
  return {
    id = item.id, fileName = item.fileName, copyName = item.copyName, path = item.path,
    virtualCopy = item.virtualCopy or nil, master = item.master,
    copies = #item.copies > 0 and item.copies or nil,
    fileExists = item.fileExists, removed = item.removed, fileKept = item.fileKept, error = item.error,
  }
end

function commands.remove_from_catalog(payload)
  if type(payload.ids) ~= 'table' or #payload.ids == 0 or #payload.ids > MAX_REMOVE then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_REMOVE .. ' photo ids.')
  end
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local wanted = {}
  for _, photo in ipairs(photos) do
    if wanted[photo.localIdentifier] then
      ctx.errors.raise('INVALID_PARAMS', 'The same photo is listed twice: ' .. tostring(photo.localIdentifier))
    end
    wanted[photo.localIdentifier] = true
  end

  local items = describe(catalog, photos)
  local masters = 0
  for _, item in ipairs(items) do
    if not item.virtualCopy then
      masters = masters + 1
    end
  end
  local dryRun = payload.dryRun ~= false
  local list = {}
  if dryRun then
    for i, item in ipairs(items) do
      list[i] = entry(item)
    end
    return { dryRun = true, photos = list, masters = masters, removed = 0 }
  end
  if masters > 0 and payload.masters ~= true then
    ctx.errors.raise('INVALID_PARAMS',
      masters .. ' of these photos are originals, not virtual copies: removing one takes its virtual copies and its '
        .. 'edits out of the catalog too. Pass masters = true to remove them.')
  end

  -- In Develop, Remove Photo acts on the active photo only (real test: 1 of 11 removed): remove from the Library grid.
  local moduleBefore = LrApplicationView.getCurrentModuleName()
  if moduleBefore ~= 'library' then
    LrApplicationView.switchToModule('library')
    Photos.waitFor(function() return LrApplicationView.getCurrentModuleName() == 'library' end, 3)
  end
  LrApplicationView.showView('grid')
  LrTasks.sleep(0.3)

  -- Exactly these photos, and nothing else, must be selected before Lightroom removes "the selection".
  Photos.select(catalog, photos, { clearFilter = false })
  local selected = catalog:getTargetPhotos()
  local extra, count = {}, 0
  for _, photo in ipairs(selected) do
    count = count + 1
    if not wanted[photo.localIdentifier] then
      extra[#extra + 1] = tostring(photo.localIdentifier)
    end
  end
  if #extra > 0 or count ~= #photos then
    ctx.errors.raise('CATALOG_BUSY',
      'Lightroom selected ' .. count .. ' photo(s) instead of the ' .. #photos .. ' asked for'
        .. (#extra > 0 and (' (also: ' .. table.concat(extra, ', ') .. ')') or '')
        .. ': nothing was removed. A collapsed stack or the Library filter can cause this; expand the stack and try again.')
  end

  local started = LrDate.currentTime()
  local ok, message = LrTasks.pcall(function() LrSelection.removeFromCatalog() end)
  if not ok then
    ctx.errors.raise('LR_ERROR', 'Lightroom could not remove the selection: ' .. tostring(message))
  end

  local function gone(item)
    if type(item.uuid) ~= 'string' then
      return false
    end
    local found, photo = LrTasks.pcall(function() return catalog:findPhotoByUuid(item.uuid) end)
    return found and photo == nil
  end
  Photos.waitFor(function()
    for _, item in ipairs(items) do
      if not gone(item) then
        return false
      end
    end
    return true
  end, type(payload.waitSeconds) == 'number' and payload.waitSeconds or 15)
  local ms = math.floor((LrDate.currentTime() - started) * 1000)

  local removed = 0
  local index = ctx.state.photoIndex
  for i, item in ipairs(items) do
    item.removed = gone(item)
    if item.removed then
      removed = removed + 1
      if index and index.byId and index.byId[item.id] ~= nil then
        index.byId[item.id] = nil
        index.count = math.max(0, (index.count or 1) - 1)
      end
      for _, copy in ipairs(item.copies) do
        if index and index.byId then
          index.byId[copy] = nil
        end
      end
    else
      item.error = 'Still in the catalog: Lightroom may be waiting for an answer in a dialog.'
    end
    if type(item.path) == 'string' then
      item.fileKept = LrFileUtils.exists(item.path) == 'file'
    end
    list[i] = entry(item)
  end
  ctx.log.info('remove_from_catalog: %d of %d removed in %d ms', removed, #items, ms)
  return { photos = list, masters = masters, removed = removed, ms = ms, moduleBefore = moduleBefore }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  remove_from_catalog = 'alone',
}

return commands
