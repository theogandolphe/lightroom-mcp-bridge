--[[
  Helpers shared by the command files: catalog access, photo ids, photo rows.

  Photo ids are Lightroom's `photo.localIdentifier` (a short number). The SDK has no lookup
  by local identifier, so an index id → LrPhoto is kept in ctx.state: filled by every listing,
  rebuilt once from catalog:getAllPhotos() on a miss. A UUID string is accepted as well.

  Loaded with ctx.use('_photos'); hot-reloaded with the commands in developer mode.
]]

local ctx = ...
local LrApplication = ctx.import 'LrApplication'
local LrDate = ctx.import 'LrDate'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = {}

--- Raw metadata needed to build, filter and sort the rows of a listing.
Photos.ROW_KEYS = {
  'path', 'rating', 'pickStatus', 'colorNameForLabel', 'dateTimeOriginalISO8601', 'isVirtualCopy', 'fileFormat',
}

function Photos.catalog()
  local catalog = LrApplication.activeCatalog()
  if not catalog then
    ctx.errors.raise('INTERNAL', 'No catalog is open in Lightroom.')
  end
  return catalog
end

local function index(catalog)
  local path = catalog:getPath()
  local current = ctx.state.photoIndex
  if not current or current.catalogPath ~= path then
    current = { catalogPath = path, byId = {}, count = 0 }
    ctx.state.photoIndex = current
  end
  return current
end

--- Records photos in the index (called by every listing).
function Photos.remember(catalog, photos)
  local current = index(catalog)
  for _, photo in ipairs(photos) do
    local id = photo.localIdentifier
    if current.byId[id] == nil then
      current.count = current.count + 1
    end
    current.byId[id] = photo
  end
end

local function rebuild(catalog)
  local started = LrDate.currentTime()
  local all = catalog:getAllPhotos()
  local current = index(catalog)
  current.byId = {}
  current.count = #all
  for _, photo in ipairs(all) do
    current.byId[photo.localIdentifier] = photo
  end
  ctx.log.info('photo index rebuilt: %d photos in %d ms', #all, (LrDate.currentTime() - started) * 1000)
  return current
end

--- Turns a list of ids (local numbers or UUID strings) into LrPhoto objects, in the same order.
function Photos.resolve(catalog, ids)
  if type(ids) ~= 'table' or #ids == 0 then
    ctx.errors.raise('INVALID_PARAMS', 'At least one photo id is required.')
  end
  local current = index(catalog)
  local rebuilt = false
  local photos, missing = {}, {}
  for _, raw in ipairs(ids) do
    local photo
    local number = tonumber(raw)
    if number then
      photo = current.byId[number]
      if not photo and not rebuilt then
        current = rebuild(catalog)
        rebuilt = true
        photo = current.byId[number]
      end
    elseif type(raw) == 'string' and raw ~= '' then
      photo = catalog:findPhotoByUuid(raw)
      if photo then
        Photos.remember(catalog, { photo })
      end
    end
    if photo then
      photos[#photos + 1] = photo
    else
      missing[#missing + 1] = tostring(raw)
    end
  end
  if #missing == 0 and not rebuilt and #photos > 0 then
    -- A photo removed from the catalog since it was indexed (by hand, or by remove_from_catalog) is still a Lua
    -- object, but every read on it fails: check the lot with one read, and look the ids up again in a fresh index.
    local alive = LrTasks.pcall(function() return catalog:batchGetRawMetadata(photos, { 'isVirtualCopy' }) end)
    if not alive then
      current = rebuild(catalog)
      photos = {}
      for _, raw in ipairs(ids) do
        local number = tonumber(raw)
        local photo = number and current.byId[number] or (type(raw) == 'string' and raw ~= '' and catalog:findPhotoByUuid(raw)) or nil
        if photo then
          photos[#photos + 1] = photo
        else
          missing[#missing + 1] = tostring(raw)
        end
      end
    end
  end
  if #missing > 0 then
    ctx.errors.raise('NOT_FOUND',
      'Photo not found in the open catalog: ' .. table.concat(missing, ', ') .. '. Use list_photos to get valid ids.')
  end
  return photos
end

function Photos.flagName(pickStatus)
  if pickStatus == 1 then
    return 'pick'
  elseif pickStatus == -1 then
    return 'reject'
  end
  return nil
end

function Photos.labelName(colorName)
  -- Lightroom 15.6 returns "gray" for a photo without a color label (observed), the docs say "none".
  if type(colorName) ~= 'string' or colorName == '' or colorName == 'none' or colorName == 'gray' or colorName == 'grey' then
    return nil
  end
  return colorName
end

--- Compact row for a listing. `raw` = raw metadata of the photo, `formatted` optional.
function Photos.row(photo, raw, formatted)
  raw = raw or {}
  local row = {
    id = photo.localIdentifier,
    fileName = type(raw.path) == 'string' and LrPathUtils.leafName(raw.path) or nil,
    rating = raw.rating or 0,
    flag = Photos.flagName(raw.pickStatus),
    label = Photos.labelName(raw.colorNameForLabel),
    captureTime = raw.dateTimeOriginalISO8601,
    format = raw.fileFormat,
  }
  if raw.isVirtualCopy then
    row.virtualCopy = true
  end
  if formatted then
    if type(formatted.fileName) == 'string' and formatted.fileName ~= '' then
      row.fileName = formatted.fileName
    end
    if type(formatted.copyName) == 'string' and formatted.copyName ~= '' then
      row.copyName = formatted.copyName
    end
  end
  return row
end

--------------------------------------------------------------------------------
-- Claude fields of the Metadata panel (MetadataDefinition.lua): style, look, notes

Photos.STYLE_FIELDS = { 'style', 'look', 'notes' }
Photos.STYLES = { natural = true, polished = true, editorial = true, bold = true, artistic = true }
Photos.FIELDS_MISSING = 'The Claude fields are not loaded in Lightroom yet: reload the plugin (File > Plug-in Manager > '
  .. 'Claude Bridge > Plug-in Author Tools > Reload Plug-in) or restart Lightroom.'

--- photo → { style, look, notes }. The second value is false when Lightroom has not loaded the fields
--- (plugin not reloaded since they were added); the listing then simply has no Claude fields.
function Photos.styles(catalog, photos)
  if #photos == 0 then
    return {}, true
  end
  if not ctx.plugin then
    return {}, false
  end
  local ok, result = LrTasks.pcall(function()
    return catalog:batchGetPropertyForPlugin(photos, ctx.plugin, Photos.STYLE_FIELDS)
  end)
  if not ok or type(result) ~= 'table' then
    return {}, false
  end
  return result, true
end

--- Copies the Claude fields that are set into a row.
function Photos.addStyle(row, fields)
  if type(fields) == 'table' then
    for _, key in ipairs(Photos.STYLE_FIELDS) do
      local value = fields[key]
      if type(value) == 'string' and value ~= '' then
        row[key] = value
      end
    end
  end
  return row
end

--- Rows for a (short) list of photos, in the same order.
function Photos.rows(catalog, photos)
  if #photos == 0 then
    return {}
  end
  local raw = catalog:batchGetRawMetadata(photos, Photos.ROW_KEYS)
  local formatted = catalog:batchGetFormattedMetadata(photos, { 'fileName', 'copyName' })
  local styles = Photos.styles(catalog, photos)
  local rows = {}
  for i, photo in ipairs(photos) do
    rows[i] = Photos.addStyle(Photos.row(photo, raw[photo], formatted[photo]), styles[photo])
  end
  return rows
end

--- Set (local id → true) of the photos that have Develop adjustments.
function Photos.editedIds(catalog)
  local started = LrDate.currentTime()
  local found = catalog:findPhotos {
    searchDesc = { criteria = 'hasAdjustments', operation = 'isTrue', value = true },
  }
  local set = {}
  for _, photo in ipairs(found) do
    set[photo.localIdentifier] = true
  end
  ctx.log.debug('edited photos: %d found in %d ms', #found, (LrDate.currentTime() - started) * 1000)
  return set
end

--- Polls `condition` every 0.05 s for up to `seconds`; returns its last result.
function Photos.waitFor(condition, seconds)
  local waited = 0
  while waited < seconds do
    if condition() then
      return true
    end
    LrTasks.sleep(0.05)
    waited = waited + 0.05
  end
  return condition()
end

--- The Library filter bar, in short: { active, attribute, metadata, text, searchString?, minRating?, … }.
function Photos.filterState(catalog)
  -- Two values come back (observed on 16.0.1): the filter table, then the name Lightroom shows for it
  -- ("Filters Off", a filter preset's name…). Unset text fields hold the text "<nil>".
  local ok, filter, name = LrTasks.pcall(function() return catalog:getCurrentViewFilter() end)
  if not ok or type(filter) ~= 'table' then
    return { active = false, unknown = true }
  end
  local function text(value)
    return type(value) == 'string' and value ~= '' and value ~= '<nil>' and value or nil
  end
  local state = {
    attribute = filter.filtersActive == true,
    metadata = filter.columnBrowserActive == true,
    text = filter.searchStringActive == true,
    name = text(name),
  }
  state.active = state.attribute or state.metadata or state.text
  if state.text then
    state.searchString = text(filter.searchString)
  end
  if state.attribute then
    state.minRating = type(filter.minRating) == 'number' and filter.minRating > 0 and filter.minRating or nil
    state.ratingOp = state.minRating and text(filter.ratingOp) or nil
    state.pick = text(filter.pick)
    state.edit = text(filter.edit)
    state.whichCopies = text(filter.whichCopies)
    local labels = {}
    for i, name in ipairs({ 'red', 'yellow', 'green', 'blue', 'purple' }) do
      if filter['label' .. i] == true then
        labels[#labels + 1] = name
      end
    end
    state.labels = #labels > 0 and labels or nil
  end
  return state
end

--- Turns the Library filter bar off (attribute, metadata and text filters), as Library > Enable Filters does.
--- The filter's own values are left in place, so the user gets them back by turning the filters on again.
--- Returns the state before, and whether the filter is off afterwards.
function Photos.clearFilter(catalog)
  local before = Photos.filterState(catalog)
  if not before.active then
    return before, true
  end
  local ok, filter = LrTasks.pcall(function() return catalog:getCurrentViewFilter() end)
  if ok and type(filter) == 'table' then
    filter.filtersActive = false
    filter.columnBrowserActive = false
    filter.searchStringActive = false
    LrTasks.pcall(function() catalog:setViewFilter(filter) end)
  end
  local cleared = Photos.waitFor(function() return not Photos.filterState(catalog).active end, 1.5)
  return before, cleared
end

--- Selects photos in Lightroom (first one = active photo). When the active photo is not visible
--- in the current Library source, switches the source to the photos' folders; with `options.clearFilter`, a
--- filter bar that still hides it is turned off (reported in the third return value).
--- Returns true when the source was changed. Raises TIMEOUT when the photo cannot be selected.
function Photos.select(catalog, photos, options)
  local active = photos[1]
  local others = {}
  for i = 2, #photos do
    others[#others + 1] = photos[i]
  end

  local function isActive()
    local target = catalog:getTargetPhoto()
    return target ~= nil and target.localIdentifier == active.localIdentifier
  end

  local wantsClear = type(options) == 'table' and options.clearFilter
  local filterBefore
  local function clearFilter()
    local before, cleared = Photos.clearFilter(catalog)
    if before.active and cleared then
      filterBefore = before
      LrTasks.sleep(0.3)
      catalog:setSelectedPhotos(active, others)
      Photos.waitFor(isActive, 2)
    end
  end

  catalog:setSelectedPhotos(active, others)
  local sourceChanged = false
  local selected = Photos.waitFor(isActive, 1.5)
  if not selected and wantsClear then
    -- The filter first: when it is what hides the photo, the Library source the user chose stays.
    clearFilter()
    selected = isActive()
  end
  if not selected then
    -- The photo is not in the current source: show its folder(s) instead.
    local raw = catalog:batchGetRawMetadata(photos, { 'path' })
    local folders, seen = {}, {}
    for _, photo in ipairs(photos) do
      local path = raw[photo] and raw[photo].path
      local parent = type(path) == 'string' and LrPathUtils.parent(path) or nil
      if parent and not seen[parent] then
        seen[parent] = true
        local folder = catalog:getFolderByPath(parent)
        if folder then
          folders[#folders + 1] = folder
        end
      end
    end
    -- Already showing exactly these folders (the photo is hidden by a filter or a stack, or Lightroom is slow to
    -- list it): setting the same source again changes nothing and is not reported as a switch.
    local showing = {}
    local okSources, sources = LrTasks.pcall(function() return catalog:getActiveSources() end)
    local same = okSources and type(sources) == 'table' and #sources == #folders
    if same then
      for _, source in ipairs(sources) do
        local okPath, path = LrTasks.pcall(function()
          return type(source) == 'table' and source:type() == 'LrFolder' and source:getPath() or nil
        end)
        if okPath and type(path) == 'string' then
          showing[path:lower()] = true
        else
          same = false
        end
      end
      for _, folder in ipairs(folders) do
        if not showing[tostring(folder:getPath()):lower()] then
          same = false
        end
      end
    end
    if #folders > 0 and catalog:setActiveSources(folders) then
      sourceChanged = not same
      LrTasks.sleep(0.3)
      catalog:setSelectedPhotos(active, others)
      Photos.waitFor(isActive, 2)
    end
  end

  if not isActive() and wantsClear and not filterBefore then
    -- The folder has its own filter state: it can hide the photo there too.
    clearFilter()
  end

  if not isActive() then
    ctx.errors.raise('TIMEOUT',
      'Lightroom did not select the photo. It is probably hidden by the Library filter bar or inside a collapsed stack: '
        .. 'clear the filter (Library > Enable Filters, or select_photos with clear_filter) or expand the stack, then try again.')
  end
  return sourceChanged, filterBefore
end

--- Cocoa timestamp (seconds since 2001-01-01 UTC) → "2026-12-04T12:55:00+01:00".
function Photos.isoTime(cocoaTime)
  if type(cocoaTime) ~= 'number' then
    return nil
  end
  local ok, text = pcall(LrDate.timeToW3CDate, cocoaTime)
  return ok and text or nil
end

return Photos
