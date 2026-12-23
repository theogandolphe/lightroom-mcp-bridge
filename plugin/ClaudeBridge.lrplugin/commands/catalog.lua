--[[
  Catalog reading commands: collections, folders, photo lists, photo details, selection.

  Nothing here writes to the catalog. Only select_photos changes what Lightroom shows
  (selection, and the Library source when the photo is not visible in the current one).
]]

local ctx = ...
local LrPathUtils = ctx.import 'LrPathUtils'

local Photos = ctx.use('_photos')

local commands = {}

local MAX_ROWS = 2000

--------------------------------------------------------------------------------
-- Collections and folders

local function identifierOf(object)
  local ok, id = pcall(function() return object.localIdentifier end)
  return ok and id or nil
end

local function walkCollections(parent, prefix, out, counts)
  for _, collection in ipairs(parent:getChildCollections()) do
    if #out >= MAX_ROWS then return end
    local name = collection:getName()
    local row = {
      id = identifierOf(collection),
      name = name,
      kind = collection:isSmartCollection() and 'smart' or 'collection',
      path = prefix .. name,
    }
    if counts then
      row.count = #collection:getPhotos()
    end
    out[#out + 1] = row
  end
  for _, set in ipairs(parent:getChildCollectionSets()) do
    if #out >= MAX_ROWS then return end
    local name = set:getName()
    out[#out + 1] = { id = identifierOf(set), name = name, kind = 'set', path = prefix .. name }
    walkCollections(set, prefix .. name .. '/', out, counts)
  end
end

function commands.list_collections(payload)
  local catalog = Photos.catalog()
  local rows = {}
  walkCollections(catalog, '', rows, payload.counts ~= false)
  return { collections = rows, truncated = #rows >= MAX_ROWS or nil }
end

local function walkFolders(folder, depth, out, counts)
  if #out >= MAX_ROWS then return end
  local row = { path = folder:getPath(), name = folder:getName(), depth = depth }
  if counts then
    row.count = #folder:getPhotos(false)
  end
  out[#out + 1] = row
  for _, child in ipairs(folder:getChildren()) do
    walkFolders(child, depth + 1, out, counts)
  end
end

function commands.list_folders(payload)
  local catalog = Photos.catalog()
  local rows = {}
  for _, folder in ipairs(catalog:getFolders()) do
    walkFolders(folder, 0, rows, payload.counts ~= false)
  end
  return { folders = rows, truncated = #rows >= MAX_ROWS or nil }
end

--------------------------------------------------------------------------------
-- Photo lists

local function photosOfSet(set, out, seen)
  for _, collection in ipairs(set:getChildCollections()) do
    for _, photo in ipairs(collection:getPhotos()) do
      local id = photo.localIdentifier
      if not seen[id] then
        seen[id] = true
        out[#out + 1] = photo
      end
    end
  end
  for _, child in ipairs(set:getChildCollectionSets()) do
    photosOfSet(child, out, seen)
  end
end

--- Photos of the requested source, plus a description of that source.
local function sourcePhotos(catalog, payload)
  local kind = payload.source or 'selection'
  if kind == 'selection' then
    -- getTargetPhotos() returns the whole filmstrip when nothing is selected.
    if not catalog:getTargetPhoto() then
      return {}, { kind = 'selection' }
    end
    return catalog:getTargetPhotos(), { kind = 'selection' }
  elseif kind == 'all' then
    return catalog:getAllPhotos(), { kind = 'all' }
  elseif kind == 'collection' then
    local id = tonumber(payload.collectionId)
    if not id then
      ctx.errors.raise('INVALID_PARAMS', 'collectionId is required when source is "collection".')
    end
    local collection = catalog:getCollectionByLocalIdentifier(id)
    if not collection then
      ctx.errors.raise('NOT_FOUND', 'Collection ' .. id .. ' not found. Use list_collections to get valid ids.')
    end
    if collection:type() == 'LrCollectionSet' then
      local photos = {}
      photosOfSet(collection, photos, {})
      return photos, { kind = 'set', id = id, name = collection:getName() }
    end
    return collection:getPhotos(), { kind = 'collection', id = id, name = collection:getName() }
  elseif kind == 'folder' then
    if type(payload.folderPath) ~= 'string' or payload.folderPath == '' then
      ctx.errors.raise('INVALID_PARAMS', 'folderPath is required when source is "folder".')
    end
    local folder = catalog:getFolderByPath(payload.folderPath)
    if not folder then
      ctx.errors.raise('NOT_FOUND',
        'Folder not found in the catalog: ' .. payload.folderPath .. '. Use list_folders to get valid paths.')
    end
    return folder:getPhotos(payload.recursive ~= false), { kind = 'folder', path = folder:getPath() }
  end
  ctx.errors.raise('INVALID_PARAMS', 'Unknown source "' .. tostring(kind) .. '".')
end

local FLAG_VALUES = { pick = 1, reject = -1, none = 0 }

local function filterPhotos(catalog, photos, raw, payload)
  local minRating = tonumber(payload.minRating)
  local maxRating = tonumber(payload.maxRating)
  local flag = payload.flag and FLAG_VALUES[payload.flag]
  if payload.flag and flag == nil then
    ctx.errors.raise('INVALID_PARAMS', 'flag must be "pick", "reject" or "none".')
  end
  local label = payload.label
  local from, to = payload.capturedFrom, payload.capturedTo
  local edited = nil
  if payload.edited ~= nil then
    edited = Photos.editedIds(catalog)
  end

  local kept = {}
  for _, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local keep = true
    local rating = meta.rating or 0
    if minRating and rating < minRating then keep = false end
    if keep and maxRating and rating > maxRating then keep = false end
    if keep and flag and (meta.pickStatus or 0) ~= flag then keep = false end
    if keep and label then
      local name = Photos.labelName(meta.colorNameForLabel) or 'none'
      if name ~= label then keep = false end
    end
    if keep and (from or to) then
      local day = type(meta.dateTimeOriginalISO8601) == 'string' and meta.dateTimeOriginalISO8601:sub(1, 10) or nil
      if not day or (from and day < from) or (to and day > to) then keep = false end
    end
    if keep and edited then
      local isEdited = edited[photo.localIdentifier] == true
      if isEdited ~= (payload.edited == true) then keep = false end
    end
    if keep then
      kept[#kept + 1] = photo
    end
  end

  if type(payload.style) == 'string' and #kept > 0 then
    local wanted = payload.style
    if wanted ~= 'none' and not Photos.STYLES[wanted] then
      ctx.errors.raise('INVALID_PARAMS', 'style must be natural, polished, editorial, bold, artistic or none.')
    end
    local styles, loaded = Photos.styles(catalog, kept)
    if not loaded then
      ctx.errors.raise('RELOAD_NEEDED', Photos.FIELDS_MISSING)
    end
    local matching = {}
    for _, photo in ipairs(kept) do
      local value = styles[photo] and styles[photo].style
      if (wanted == 'none' and (value == nil or value == '')) or value == wanted then
        matching[#matching + 1] = photo
      end
    end
    kept = matching
  end

  if type(payload.keyword) == 'string' and payload.keyword ~= '' and #kept > 0 then
    local needle = payload.keyword:lower()
    local tags = catalog:batchGetFormattedMetadata(kept, { 'keywordTags' })
    local matching = {}
    for _, photo in ipairs(kept) do
      local text = tags[photo] and tags[photo].keywordTags
      if type(text) == 'string' and text:lower():find(needle, 1, true) then
        matching[#matching + 1] = photo
      end
    end
    kept = matching
  end
  return kept
end

local function sortPhotos(photos, raw, payload)
  local byName = payload.sort == 'fileName'
  local ascending = payload.ascending ~= false
  local keys = {}
  for _, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local key
    if byName then
      key = type(meta.path) == 'string' and LrPathUtils.leafName(meta.path):lower() or ''
    else
      key = meta.dateTimeOriginalISO8601 or ''
    end
    keys[photo] = key
  end
  table.sort(photos, function(a, b)
    local ka, kb = keys[a], keys[b]
    if ka == kb then
      return a.localIdentifier < b.localIdentifier
    end
    if ascending then
      return ka < kb
    end
    return ka > kb
  end)
end

function commands.list_photos(payload)
  local catalog = Photos.catalog()
  local photos, source = sourcePhotos(catalog, payload)
  local sourceTotal = #photos
  Photos.remember(catalog, photos)

  local raw = {}
  if sourceTotal > 0 then
    raw = catalog:batchGetRawMetadata(photos, Photos.ROW_KEYS)
  end
  local kept = filterPhotos(catalog, photos, raw, payload)
  sortPhotos(kept, raw, payload)

  local offset = math.max(0, math.floor(tonumber(payload.offset) or 0))
  local limit = math.min(200, math.max(1, math.floor(tonumber(payload.limit) or 50)))
  local page = {}
  for i = offset + 1, math.min(#kept, offset + limit) do
    page[#page + 1] = kept[i]
  end

  local rows = {}
  if #page > 0 then
    local formatted = catalog:batchGetFormattedMetadata(page, { 'fileName', 'copyName' })
    local styles = Photos.styles(catalog, page)
    for i, photo in ipairs(page) do
      rows[i] = Photos.addStyle(Photos.row(photo, raw[photo], formatted[photo]), styles[photo])
    end
  end
  return { source = source, sourceTotal = sourceTotal, total = #kept, offset = offset, limit = limit, photos = rows }
end

--------------------------------------------------------------------------------
-- Photo details

local INFO_RAW_KEYS = {
  'path', 'rating', 'pickStatus', 'colorNameForLabel', 'dateTimeOriginalISO8601', 'isVirtualCopy', 'fileFormat',
  'uuid', 'dimensions', 'croppedDimensions', 'isCropped', 'lastEditTime', 'masterPhoto', 'fileSize', 'isVideo',
  'countVirtualCopies',
}

local INFO_FORMATTED_KEYS = {
  'fileName', 'copyName', 'folderName', 'cameraModel', 'cameraSerialNumber', 'lens', 'exposure', 'isoSpeedRating',
  'focalLength', 'focalLength35mm', 'exposureBias', 'keywordTags', 'title', 'caption',
}

local function text(value)
  if type(value) == 'string' and value ~= '' then
    return value
  end
  return nil
end

local function size(value)
  if type(value) == 'table' and type(value.width) == 'number' and type(value.height) == 'number' then
    return { width = value.width, height = value.height }
  end
  return nil
end

local function splitKeywords(value)
  local list = {}
  if type(value) == 'string' then
    for item in value:gmatch('[^,]+') do
      local trimmed = item:match('^%s*(.-)%s*$')
      if trimmed ~= '' then
        list[#list + 1] = trimmed
      end
    end
  end
  return list
end

function commands.get_photo_info(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local raw = catalog:batchGetRawMetadata(photos, INFO_RAW_KEYS)
  local formatted = catalog:batchGetFormattedMetadata(photos, INFO_FORMATTED_KEYS)
  local edited = Photos.editedIds(catalog)
  local styles, fieldsLoaded = Photos.styles(catalog, photos)

  local result = {}
  for i, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local shown = formatted[photo] or {}
    local info = Photos.addStyle(Photos.row(photo, meta, shown), styles[photo])
    info.styleFields = fieldsLoaded
    info.uuid = meta.uuid
    info.path = meta.path
    info.folder = text(shown.folderName)
    info.camera = text(shown.cameraModel)
    info.serial = text(shown.cameraSerialNumber)
    info.lens = text(shown.lens)
    info.exposure = text(shown.exposure)
    info.iso = text(shown.isoSpeedRating)
    info.focalLength = text(shown.focalLength)
    info.focalLength35mm = text(shown.focalLength35mm)
    info.exposureBias = text(shown.exposureBias)
    info.title = text(shown.title)
    info.caption = text(shown.caption)
    info.keywords = splitKeywords(shown.keywordTags)
    info.dimensions = size(meta.dimensions)
    info.croppedDimensions = size(meta.croppedDimensions)
    info.cropped = meta.isCropped == true
    info.fileSize = meta.fileSize
    info.video = meta.isVideo == true or nil
    info.virtualCopy = meta.isVirtualCopy == true
    if meta.isVirtualCopy and meta.masterPhoto then
      info.masterId = meta.masterPhoto.localIdentifier
    else
      info.virtualCopies = meta.countVirtualCopies or 0
    end
    info.edited = edited[photo.localIdentifier] == true
    info.lastEditTime = Photos.isoTime(meta.lastEditTime)
    info.online = photo:checkPhotoAvailability() == true

    local collections = {}
    for _, collection in ipairs(photo:getContainedCollections() or {}) do
      collections[#collections + 1] = { id = identifierOf(collection), name = collection:getName() }
    end
    info.collections = collections
    result[i] = info
  end
  return { photos = result }
end

--------------------------------------------------------------------------------
-- Selection

function commands.select_photos(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local active = photos[1]
  local sourceChanged, filterBefore = Photos.select(catalog, photos, { clearFilter = payload.clearFilter == true })

  local selected = catalog:getTargetPhotos()
  local rows = Photos.rows(catalog, { active })
  return {
    selected = #selected,
    requested = #photos,
    activePhoto = rows[1],
    sourceChanged = sourceChanged,
    filterCleared = filterBefore,
  }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  list_collections = 'read', list_folders = 'read', list_photos = 'read', get_photo_info = 'read', select_photos = 'ui',
}

return commands
