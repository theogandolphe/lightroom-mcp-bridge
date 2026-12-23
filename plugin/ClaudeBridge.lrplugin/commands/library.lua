--[[
  Library writes, second half.

  - set_photo_text: title, caption, headline, copy name, copyright, creator, place fields, event, alt text, and
    the position on the map (GPS), on up to 200 photos in one write block. An existing position is kept unless
    the payload says to replace it.
  - rotate_photos: a quarter turn left or right.
  - list_metadata_presets, apply_metadata_preset: Lightroom's metadata presets (File > Import's and the Metadata
    panel's "Preset" menu).
  - request_catalog_backup: asks Lightroom to offer a catalog backup when it next closes.
  - build_smart_previews: smart previews, so the photos can be rendered while their drive is unplugged.
  - paste_settings: Lightroom's own Paste Settings (what the user copied with Ctrl+Shift+C), or a copy made here
    from one photo with chosen groups (Lightroom 16), onto up to 50 photos.

  Nothing here deletes anything. Every write is one block (one entry in Edit > Undo) with a readback after it.
]]

local ctx = ...
local LrApplication = ctx.import 'LrApplication'
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_PHOTOS = 200
local MAX_PASTE = 50
local MAX_SMART = 200
local SETTLE_SECONDS = 2

--------------------------------------------------------------------------------
-- Text fields

--- Payload name → metadata key of photo:setRawMetadata, and the longest text accepted.
local TEXT_FIELDS = {
  { name = 'title', key = 'title', max = 500 },
  { name = 'caption', key = 'caption', max = 5000 },
  { name = 'headline', key = 'headline', max = 500 },
  { name = 'copyName', key = 'copyName', max = 100 },
  { name = 'copyright', key = 'copyright', max = 500 },
  { name = 'copyrightState', key = 'copyrightState', max = 20 },
  { name = 'creator', key = 'creator', max = 200 },
  { name = 'location', key = 'location', max = 200 },
  { name = 'city', key = 'city', max = 200 },
  { name = 'stateProvince', key = 'stateProvince', max = 200 },
  { name = 'country', key = 'country', max = 200 },
  { name = 'isoCountryCode', key = 'isoCountryCode', max = 3 },
  { name = 'event', key = 'event', max = 500 },
  { name = 'altText', key = 'altTextAccessibility', max = 1000 },
  { name = 'extendedDescription', key = 'extDescrAccessibility', max = 5000 },
}
local COPYRIGHT_STATES = { unknown = true, copyrighted = true, ['public domain'] = true }

--- Lightroom shows the copyright state in words of its own ("Copyrighted"); the tools speak the SDK's values.
local function copyrightState(value)
  if type(value) ~= 'string' then
    return nil
  end
  local lower = value:lower()
  if lower == '' then
    return nil
  end
  if COPYRIGHT_STATES[lower] then
    return lower
  end
  return value
end

--- photo → { name = text } for the fields in `fields` (missing or empty fields are absent).
local function readText(catalog, photos, fields)
  local out = {}
  for _, photo in ipairs(photos) do
    out[photo] = {}
  end
  if #fields == 0 then
    return out
  end
  local keys = {}
  for i, field in ipairs(fields) do
    keys[i] = field.key
  end
  -- One batch read; a key this Lightroom does not know as "formatted" makes the batch fail, then key by key.
  local okBatch, batch = LrTasks.pcall(function() return catalog:batchGetFormattedMetadata(photos, keys) end)
  for _, photo in ipairs(photos) do
    for _, field in ipairs(fields) do
      local value
      if okBatch and type(batch) == 'table' then
        value = batch[photo] and batch[photo][field.key]
      else
        local ok, read = LrTasks.pcall(function() return photo:getFormattedMetadata(field.key) end)
        if ok then
          value = read
        else
          local okRaw, raw = LrTasks.pcall(function() return photo:getRawMetadata(field.key) end)
          value = okRaw and raw or nil
        end
      end
      if field.name == 'copyrightState' then
        value = copyrightState(value)
      end
      if type(value) == 'string' and value ~= '' then
        out[photo][field.name] = value
      end
    end
  end
  return out
end

local function round(value, digits)
  local factor = 10 ^ digits
  return math.floor(value * factor + 0.5) / factor
end

--- photo → { latitude, longitude, altitude?, direction? } or nil.
local function readGps(catalog, photos)
  local out = {}
  local ok, raw = LrTasks.pcall(function()
    return catalog:batchGetRawMetadata(photos, { 'gps', 'gpsAltitude', 'gpsImgDirection' })
  end)
  if not ok or type(raw) ~= 'table' then
    return out
  end
  for _, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local gps = meta.gps
    if type(gps) == 'table' and type(gps.latitude) == 'number' and type(gps.longitude) == 'number' then
      out[photo] = {
        latitude = round(gps.latitude, 6),
        longitude = round(gps.longitude, 6),
        altitude = type(meta.gpsAltitude) == 'number' and round(meta.gpsAltitude, 1) or nil,
        direction = type(meta.gpsImgDirection) == 'number' and round(meta.gpsImgDirection, 2) or nil,
      }
    end
  end
  return out
end

local function checkGps(gps)
  if type(gps) ~= 'table' or type(gps.latitude) ~= 'number' or type(gps.longitude) ~= 'number' then
    ctx.errors.raise('INVALID_PARAMS', 'gps needs latitude and longitude (decimal degrees).')
  end
  if gps.latitude < -90 or gps.latitude > 90 or gps.longitude < -180 or gps.longitude > 180 then
    ctx.errors.raise('INVALID_PARAMS', 'gps: latitude goes from -90 to 90 and longitude from -180 to 180.')
  end
  if gps.altitude ~= nil and (type(gps.altitude) ~= 'number' or gps.altitude < -1000 or gps.altitude > 20000) then
    ctx.errors.raise('INVALID_PARAMS', 'gps.altitude is in meters, from -1000 to 20000.')
  end
  if gps.direction ~= nil and (type(gps.direction) ~= 'number' or gps.direction < 0 or gps.direction >= 360) then
    ctx.errors.raise('INVALID_PARAMS', 'gps.direction is in degrees, from 0 to 360 (360 excluded).')
  end
end

--- payload: { ids (≤ 200), text? = { title?, caption?, … ("" empties a field) },
---            gps? = { latitude, longitude, altitude?, direction? }, clearGps?, replaceGps?, actionName?, dryRun? }
function commands.set_photo_text(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end

  local text = type(payload.text) == 'table' and payload.text or {}
  local fields = {}
  for _, field in ipairs(TEXT_FIELDS) do
    local value = text[field.name]
    if value ~= nil then
      if type(value) ~= 'string' then
        ctx.errors.raise('INVALID_PARAMS', field.name .. ' must be a text.')
      end
      if #value > field.max then
        ctx.errors.raise('INVALID_PARAMS', field.name .. ' is limited to ' .. field.max .. ' characters.')
      end
      if field.name == 'copyrightState' and not COPYRIGHT_STATES[value] then
        ctx.errors.raise('INVALID_PARAMS', 'copyrightState must be unknown, copyrighted or public domain.')
      end
      fields[#fields + 1] = { name = field.name, key = field.key, value = value }
    end
  end
  local gps = payload.gps
  local clearGps = payload.clearGps == true
  if gps ~= nil then
    checkGps(gps)
    if clearGps then
      ctx.errors.raise('INVALID_PARAMS', 'Give gps or clearGps, not both.')
    end
  end
  if #fields == 0 and gps == nil and not clearGps then
    ctx.errors.raise('INVALID_PARAMS', 'Nothing to write: give at least one text field or a position.')
  end

  local rows = Photos.rows(catalog, photos)
  local textBefore = readText(catalog, photos, fields)
  local touchesGps = gps ~= nil or clearGps
  local gpsBefore = touchesGps and readGps(catalog, photos) or {}
  -- A position the photo already has (from the camera or the Map module) stays unless replaceGps says so.
  local kept = {}
  for i, photo in ipairs(photos) do
    rows[i].before = textBefore[photo]
    if touchesGps then
      rows[i].gpsBefore = gpsBefore[photo]
      if gps ~= nil and gpsBefore[photo] ~= nil and payload.replaceGps ~= true then
        kept[photo] = true
        rows[i].gpsKept = true
      end
    end
  end
  if payload.dryRun then
    return { photos = rows, dryRun = true }
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – photo text'
  Write.run(catalog, actionName, function()
    for _, photo in ipairs(photos) do
      for _, field in ipairs(fields) do
        photo:setRawMetadata(field.key, field.value)
      end
      if clearGps then
        photo:setRawMetadata('gps', nil)
        -- Altitude and direction go with the position; a Lightroom that refuses nil there keeps them.
        LrTasks.pcall(function() photo:setRawMetadata('gpsAltitude', nil) end)
        LrTasks.pcall(function() photo:setRawMetadata('gpsImgDirection', nil) end)
      elseif gps ~= nil and not kept[photo] then
        photo:setRawMetadata('gps', { latitude = gps.latitude, longitude = gps.longitude })
        if gps.altitude ~= nil then
          photo:setRawMetadata('gpsAltitude', gps.altitude)
        end
        if gps.direction ~= nil then
          photo:setRawMetadata('gpsImgDirection', gps.direction)
        end
      end
    end
  end)

  -- Readback: Lightroom shows the new values a moment after the block.
  local last = photos[#photos]
  local textAfter
  Photos.waitFor(function()
    textAfter = readText(catalog, { last }, fields)
    for _, field in ipairs(fields) do
      if (textAfter[last][field.name] or '') ~= field.value then
        return false
      end
    end
    return true
  end, SETTLE_SECONDS)
  textAfter = readText(catalog, photos, fields)
  local gpsAfter = touchesGps and readGps(catalog, photos) or {}
  local fresh = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    rows[i].copyName = fresh[i].copyName
    rows[i].text = textAfter[photo]
    if touchesGps then
      rows[i].gps = gpsAfter[photo]
    end
  end
  return { photos = rows, actionName = actionName }
end

--------------------------------------------------------------------------------
-- Rotation

local function sizes(catalog, photos)
  local raw = catalog:batchGetRawMetadata(photos, { 'dimensions', 'croppedDimensions' })
  local out = {}
  for _, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    local cropped = type(meta.croppedDimensions) == 'table' and meta.croppedDimensions or meta.dimensions
    if type(cropped) == 'table' and type(cropped.width) == 'number' and type(cropped.height) == 'number' then
      out[photo] = { width = cropped.width, height = cropped.height }
    end
  end
  return out
end

--- payload: { ids (≤ 200), direction = "left" | "right", actionName?, dryRun? }
function commands.rotate_photos(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end
  local direction = payload.direction
  if direction ~= 'left' and direction ~= 'right' then
    ctx.errors.raise('INVALID_PARAMS', 'direction must be left or right.')
  end
  local rows = Photos.rows(catalog, photos)
  local before = sizes(catalog, photos)
  for i, photo in ipairs(photos) do
    rows[i].sizeBefore = before[photo]
  end
  if payload.dryRun then
    return { photos = rows, direction = direction, dryRun = true }
  end
  Write.guard(photos)

  local actionName = type(payload.actionName) == 'string' and payload.actionName or ('Claude – rotate ' .. direction)
  local function rotate()
    for _, photo in ipairs(photos) do
      if direction == 'left' then
        photo:rotateLeft()
      else
        photo:rotateRight()
      end
    end
  end
  -- The SDK does not say whether rotation needs a write gate: with one first (one undo entry), then without.
  local method = 'writeAccess'
  local ok, err = LrTasks.pcall(function() Write.run(catalog, actionName, rotate) end)
  if not ok then
    ctx.log.info('rotate_photos: rotation in a write block failed (%s), trying without', tostring(err))
    method = 'direct'
    rotate()
  end

  local first = photos[1]
  local after
  Photos.waitFor(function()
    after = sizes(catalog, { first })
    local a, b = before[first], after[first]
    return a == nil or b == nil or a.width == a.height or (a.width == b.height and a.height == b.width)
  end, SETTLE_SECONDS)
  after = sizes(catalog, photos)
  for i, photo in ipairs(photos) do
    rows[i].size = after[photo]
  end
  return { photos = rows, direction = direction, actionName = actionName, method = method }
end

--------------------------------------------------------------------------------
-- Metadata presets

local function metadataPresets()
  local list = {}
  for name, id in pairs(LrApplication.metadataPresets() or {}) do
    if type(name) == 'string' then
      list[#list + 1] = { name = name, id = tostring(id) }
    end
  end
  table.sort(list, function(a, b) return a.name:lower() < b.name:lower() end)
  return list
end

function commands.list_metadata_presets()
  return { presets = metadataPresets() }
end

--- payload: { ids (≤ 200), preset = name or id, actionName?, dryRun? }
function commands.apply_metadata_preset(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end
  local wanted = payload.preset
  if type(wanted) ~= 'string' or wanted == '' then
    ctx.errors.raise('INVALID_PARAMS', 'preset (name or id) is required.')
  end
  local list = metadataPresets()
  local found
  for _, preset in ipairs(list) do
    if preset.id == wanted or preset.name == wanted then
      found = preset
      break
    end
  end
  if not found then
    for _, preset in ipairs(list) do
      if preset.name:lower() == wanted:lower() then
        found = preset
        break
      end
    end
  end
  if not found then
    local names = {}
    for _, preset in ipairs(list) do
      names[#names + 1] = '"' .. preset.name .. '"'
    end
    ctx.errors.raise('NOT_FOUND', 'No metadata preset "' .. wanted .. '". Presets: '
      .. (#names > 0 and table.concat(names, ', ') or 'none (make one in the Metadata panel: Preset > Edit Presets)') .. '.')
  end

  local rows = Photos.rows(catalog, photos)
  local before = readText(catalog, photos, TEXT_FIELDS)
  for i, photo in ipairs(photos) do
    rows[i].before = before[photo]
  end
  if payload.dryRun then
    return { photos = rows, preset = found, dryRun = true }
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – metadata preset'
  Write.run(catalog, actionName, function()
    for _, photo in ipairs(photos) do
      photo:applyMetadataPreset(found.id)
    end
  end)
  LrTasks.sleep(0.3)
  local after = readText(catalog, photos, TEXT_FIELDS)
  for i, photo in ipairs(photos) do
    rows[i].text = after[photo]
  end
  return { photos = rows, preset = found, actionName = actionName }
end

--------------------------------------------------------------------------------
-- Catalog backup and smart previews

--- Asks Lightroom to offer its catalog backup dialog when it next closes (the user can still skip it there).
function commands.request_catalog_backup()
  if not ctx.plugin then
    ctx.errors.raise('RELOAD_NEEDED', 'The plugin object is not available: reload the plugin or restart Lightroom.')
  end
  LrApplication.backupAtNextShutdown(ctx.plugin.id)
  local catalog = Photos.catalog()
  return { requested = true, catalog = catalog:getPath() }
end

local function smartInfo(photo)
  local ok, info = LrTasks.pcall(function() return photo:getRawMetadata('smartPreviewInfo') end)
  if ok and type(info) == 'table' and type(info.smartPreviewSize) == 'number' then
    return { bytes = info.smartPreviewSize, path = type(info.smartPreviewPath) == 'string' and info.smartPreviewPath or nil }
  end
  return nil
end

--- payload: { ids (≤ 200), dryRun? } → photos with `smartPreview` (bytes) before and after, and `outcome`
--- (created, existed, failed, offline).
function commands.build_smart_previews(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_SMART then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_SMART .. ' photos per call.')
  end
  local rows = Photos.rows(catalog, photos)
  local toBuild = {}
  for i, photo in ipairs(photos) do
    local info = smartInfo(photo)
    rows[i].smartPreview = info
    rows[i].online = photo:checkPhotoAvailability() == true
    if info then
      rows[i].outcome = 'existed'
    elseif not rows[i].online then
      rows[i].outcome = 'offline'
    else
      toBuild[#toBuild + 1] = photo
    end
  end
  if payload.dryRun or #toBuild == 0 then
    return { photos = rows, toBuild = #toBuild, dryRun = payload.dryRun == true or nil }
  end

  local started = LrDate.currentTime()
  local ok, result = LrTasks.pcall(function() return catalog:buildSmartPreviews(toBuild) end)
  if not ok then
    ctx.errors.raise('LR_ERROR', 'Lightroom could not build the smart previews: ' .. tostring(result))
  end
  for i, photo in ipairs(photos) do
    if rows[i].outcome == nil then
      local info = smartInfo(photo)
      rows[i].smartPreview = info
      rows[i].outcome = info and 'created' or 'failed'
    end
  end
  return { photos = rows, toBuild = #toBuild, ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5) }
end

--------------------------------------------------------------------------------
-- Paste settings

--- Group names of LrDevelopSettingsGroups a copy made here may ask for (Lightroom 16).
local COPY_GROUPS = {
  look = true, basic = true, whiteBalance = true, exposure = true, contrast = true, shadows = true, clarity = true,
  highlights = true, whites = true, blacks = true, texture = true, dehaze = true, vibrance = true, saturation = true,
  curve = true, parametricCurve = true, pointCurve = true,
  color = true, colorMixer = true, colorAdjustments = true, pointColor = true, grayMixer = true,
  colorGrading = true,
  detail = true, sharpness = true, luminanceNR = true, chrominanceNR = true, enhance = true,
  lensCorrections = true, lensProfile = true, chromaticAberration = true, lensDistort = true, lensVignette = true,
  transform = true, manualTransform = true, upright = true, uprightTransform = true,
  effects = true, grain = true, postCropVignette = true,
  calibration = true, processVersion = true,
  cropTool = true, crop = true, cropAngle = true, cropAspectRatio = true,
  removeTool = true, manualRemove = true, distractionRemovalReflections = true, distractionRemovalPeople = true,
  distractionRemovalBlemish = true, distractionRemovalSensorDust = true,
  masking = true, lensBlur = true, lensBlurSubjectFocus = true,
}
local COPY_PRESETS = { all = true, modified = true, default = true }

local function lightroomMajor()
  local version = LrApplication.versionTable()
  return type(version) == 'table' and tonumber(version.major) or 0
end

local function flat(value)
  if type(value) == 'table' then
    local parts = {}
    for i, v in ipairs(value) do
      parts[i] = tostring(v)
    end
    return table.concat(parts, ',')
  end
  return value
end

--- The values of `keys` that differ between two settings tables: before, after (only those keys).
local function differing(before, after, keys)
  local a, b = {}, {}
  for _, key in ipairs(keys) do
    if type(key) == 'string' and key ~= 'MaskGroupBasedCorrections' then
      local x, y = before[key], after[key]
      local same
      if type(x) == 'number' and type(y) == 'number' then
        same = math.abs(x - y) <= 0.0005
      else
        same = flat(x) == flat(y)
      end
      if not same then
        a[key] = Develop.plain(x)
        b[key] = Develop.plain(y)
      end
    end
  end
  return a, b
end

--- payload: { ids (≤ 50), replaceMasks?, updateAI? (default true), reportKeys (settings to compare),
---            from? (photo id: copy its settings first), preset? ("all" | "modified" | "default"), groups? = { names },
---            snapshotIds?, snapshotName?, actionName? }
--- Without `from`, pastes what is on Lightroom's settings clipboard (the user's Ctrl+Shift+C).
function commands.paste_settings(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PASTE then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PASTE .. ' photos per call.')
  end
  local keys = type(payload.reportKeys) == 'table' and #payload.reportKeys <= 600 and payload.reportKeys or {}
  local updateAI = payload.updateAI ~= false
  local replaceMasks = payload.replaceMasks == true

  local source
  local groups
  if payload.from ~= nil then
    source = Photos.resolve(catalog, { payload.from })[1]
    for _, photo in ipairs(photos) do
      if photo.localIdentifier == source.localIdentifier then
        ctx.errors.raise('INVALID_PARAMS', 'The source photo is among the targets: leave it out of ids.')
      end
    end
    if payload.preset ~= nil and not COPY_PRESETS[payload.preset] then
      ctx.errors.raise('INVALID_PARAMS', 'preset must be all, modified or default.')
    end
    if type(payload.groups) == 'table' and #payload.groups > 0 then
      if payload.preset ~= nil then
        ctx.errors.raise('INVALID_PARAMS', 'Give groups or preset, not both.')
      end
      groups = {}
      for _, name in ipairs(payload.groups) do
        if not COPY_GROUPS[name] then
          ctx.errors.raise('INVALID_PARAMS', 'Unknown settings group "' .. tostring(name) .. '".')
        end
        groups[name] = true
      end
    end
    if lightroomMajor() < 16 then
      ctx.errors.raise('UNSUPPORTED', 'Copying chosen settings from a photo needs Lightroom Classic 16 or newer. '
        .. 'Use sync_settings, or let the user copy (Ctrl+Shift+C) and call paste_settings without "from".')
    end
  elseif payload.preset ~= nil or payload.groups ~= nil then
    ctx.errors.raise('INVALID_PARAMS', 'preset and groups only go with "from" (the photo to copy from).')
  end

  Write.guard(photos)
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)

  local copied
  if source then
    -- copySettings works on the photo selected in Lightroom: select it, copy, then go on to the targets.
    Photos.select(catalog, { source })
    local ok, result = LrTasks.pcall(function()
      if groups then
        return source:copySettings('custom', groups)
      end
      return source:copySettings(payload.preset or 'modified')
    end)
    if not ok or result ~= true then
      ctx.errors.raise('LR_ERROR', 'Lightroom did not copy the settings of photo ' .. tostring(source.localIdentifier)
        .. ': ' .. tostring(result))
    end
    copied = { id = source.localIdentifier, preset = (not groups) and (payload.preset or 'modified') or nil, groups = payload.groups }
  end

  local before = {}
  for i, photo in ipairs(photos) do
    before[i] = photo:getDevelopSettings()
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – paste settings'
  local started = LrDate.currentTime()
  local pasted, failure
  Write.run(catalog, actionName, function()
    local ok, result = LrTasks.pcall(function() return catalog:pasteSettings(photos, updateAI, replaceMasks) end)
    if ok then
      pasted = result == true
    else
      failure = tostring(result)
    end
  end)
  if failure then
    ctx.errors.raise('LR_ERROR', 'Lightroom refused to paste the settings: ' .. failure)
  end
  LrTasks.sleep(0.3)
  local deadline = LrDate.currentTime() + 5
  for _, photo in ipairs(photos) do
    while Write.available(photo) == false and LrDate.currentTime() < deadline do
      LrTasks.sleep(0.1)
    end
  end

  local rows = Photos.rows(catalog, photos)
  local changedCount = 0
  for i, photo in ipairs(photos) do
    local after = photo:getDevelopSettings()
    rows[i].before, rows[i].applied = differing(before[i], after, keys)
    rows[i].masksBefore = Develop.maskCount(before[i])
    rows[i].masksAfter = Develop.maskCount(after)
    rows[i].needsAI = Write.needsAI(photo) or nil
    if next(rows[i].applied) ~= nil or rows[i].masksBefore ~= rows[i].masksAfter then
      changedCount = changedCount + 1
    end
  end
  return {
    photos = rows,
    pasted = pasted,
    changed = changedCount,
    copied = copied,
    replaceMasks = replaceMasks,
    updateAI = updateAI,
    snapshots = snapshots,
    actionName = actionName,
    ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5),
  }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  set_photo_text = 'write', rotate_photos = 'write', list_metadata_presets = 'read', apply_metadata_preset = 'write',
  paste_settings = 'ui',
}

return commands
