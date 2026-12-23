--[[
  Preview command: writes JPEG files of photos for the MCP server to read.

  - mode "render" (default): an export through LrExportSession, faithful to the current
    Develop settings. Needs the original file (or a smart preview).
  - mode "cache": Lightroom's own preview (photo:requestJpegThumbnail). Fast, but it may
    not reflect the latest edits. Also used as a fallback when the original is offline.

  Files go to %USERPROFILE%\.claude-lightroom-bridge\previews\<requestId>\ ; the server
  deletes them once read.
]]

local ctx = ...
local LrDate = ctx.import 'LrDate'
local LrExportSession = ctx.import 'LrExportSession'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')

local commands = {}

local MAX_PHOTOS = 24
local CACHE_TIMEOUT_SECONDS = 10

local function clamp(value, low, high, fallback)
  local number = tonumber(value) or fallback
  return math.max(low, math.min(high, number))
end

--- `full`: no size limit (zoom crops at 1:1). `tiff16`: a 16-bit ProPhoto RGB TIFF (gamut measures) instead of a JPEG.
local function exportSettings(dir, maxSize, quality, full, tiff16)
  local settings = {
    LR_export_destinationType = 'specificFolder',
    LR_export_destinationPathPrefix = dir,
    LR_export_useSubfolder = false,
    LR_collisionHandling = 'rename',
    LR_reimportExportedPhoto = false,
    LR_renamingTokensOn = false,
    LR_format = 'JPEG',
    LR_jpeg_quality = quality,
    LR_export_colorSpace = 'sRGB',
    LR_size_doConstrain = not full,
    LR_size_resizeType = 'longEdge',
    LR_size_maxWidth = maxSize,
    LR_size_maxHeight = maxSize,
    LR_size_units = 'pixels',
    LR_size_doNotEnlarge = true,
    LR_size_resolution = 72,
    LR_size_resolutionUnits = 'inch',
    LR_outputSharpeningOn = false,
    LR_minimizeEmbeddedMetadata = true,
    LR_removeLocationMetadata = true,
    LR_includeVideoFiles = false,
    LR_useWatermark = false,
  }
  if tiff16 then
    settings.LR_format = 'TIFF'
    settings.LR_jpeg_quality = nil
    settings.LR_export_bitDepth = 16
    settings.LR_export_colorSpace = 'ProPhotoRGB'
  end
  return settings
end

--- Lightroom's cached preview of one photo → file. Returns path, or nil and a message.
local function cachedPreview(photo, dir, maxSize)
  local done, data, message = false, nil, nil
  -- The request object must stay referenced until the callback has run.
  local request = photo:requestJpegThumbnail(maxSize, nil, function(jpeg, err)
    data, message, done = jpeg, err, true
  end)
  local waited = 0
  while not done and waited < CACHE_TIMEOUT_SECONDS do
    LrTasks.sleep(0.1)
    waited = waited + 0.1
  end
  request = nil
  if type(data) ~= 'string' or data == '' then
    return nil, done and tostring(message or 'no preview available') or 'Lightroom preview timed out'
  end
  local path = LrPathUtils.child(dir, string.format('%d.jpg', photo.localIdentifier))
  local file, err = io.open(path, 'wb')
  if not file then
    return nil, 'cannot write ' .. path .. ': ' .. tostring(err)
  end
  file:write(data)
  file:close()
  return path
end

--- True when Lightroom would stop an export to ask about outdated AI settings ("AI Updates Recommended"
--- dialog, observed on 15.6): such photos are never exported. needsUpdateAISettings exists since 15.3.
local function needsAIUpdate(photo)
  if not photo.needsUpdateAISettings then
    return false
  end
  local ok, needs = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
  return ok and needs == true
end

function commands.export_previews(payload)
  local requestId = payload.requestId
  if type(requestId) ~= 'string' or not requestId:match('^[%w%-]+$') or #requestId > 64 then
    ctx.errors.raise('INVALID_PARAMS', 'requestId must be a short string of letters, digits and dashes.')
  end
  if type(payload.ids) == 'table' and #payload.ids > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end
  local maxSize = math.floor(clamp(payload.maxSize, 128, 4096, 1600))
  local quality = clamp(payload.quality, 0.1, 1, 0.8)
  local mode = payload.mode == 'cache' and 'cache' or 'render'
  local full = payload.full == true
  local tiff16 = payload.format == 'tiff16'
  if (full or tiff16) and mode == 'cache' then
    ctx.errors.raise('INVALID_PARAMS', 'A full-size or TIFF preview is always rendered (mode "render").')
  end

  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local raw = catalog:batchGetRawMetadata(photos, { 'isVideo' })

  local dir = LrPathUtils.child(LrPathUtils.child(ctx.config.home(), 'previews'), requestId)
  LrFileUtils.createAllDirectories(dir)
  if LrFileUtils.exists(dir) ~= 'directory' then
    ctx.errors.raise('INTERNAL', 'Cannot create the preview folder: ' .. dir)
  end

  local results = {}  -- local id → entry
  local toRender = {}
  for _, photo in ipairs(photos) do
    local id = photo.localIdentifier
    if results[id] == nil then
      if raw[photo] and raw[photo].isVideo then
        results[id] = { id = id, error = 'This is a video: no preview.' }
      elseif mode == 'render' and photo:checkPhotoAvailability() and not needsAIUpdate(photo) then
        results[id] = { id = id, source = 'render' }
        toRender[#toRender + 1] = photo
      else
        local path, message = cachedPreview(photo, dir, maxSize)
        if path then
          results[id] = { id = id, path = path, source = 'cache' }
          if mode == 'render' and needsAIUpdate(photo) then
            results[id].warning = 'Its AI masks are out of date (Lightroom recommends an AI update), so it was not rendered: '
              .. 'Lightroom preview used, it may not reflect the latest edits. Use update_ai_masks to update them.'
          elseif mode == 'render' then
            results[id].warning = 'Original file offline: Lightroom preview used, it may not reflect the latest edits.'
          end
        else
          local why = ''
          if mode == 'cache' then
            why = ' Call again without fast to render it.'
          elseif needsAIUpdate(photo) then
            why = ' It was not rendered because its AI masks are out of date: call update_ai_masks, then get_preview again.'
          elseif not photo:checkPhotoAvailability() then
            why = ' The original file is offline, so it cannot be rendered either.'
          end
          results[id] = { id = id, error = 'No stored preview in Lightroom (' .. tostring(message) .. ').' .. why }
        end
      end
    end
  end

  local timings = {}
  if #toRender > 0 then
    local t0 = LrDate.currentTime()
    local session = LrExportSession {
      photosToExport = toRender,
      exportSettings = exportSettings(dir, maxSize, quality, full, tiff16),
    }
    timings.sessionMs = math.floor((LrDate.currentTime() - t0) * 1000 + 0.5)
    local t1 = LrDate.currentTime()
    for _, rendition in session:renditions() do
      if not timings.firstMs then
        timings.firstMs = math.floor((LrDate.currentTime() - t1) * 1000 + 0.5)
      end
      local tr = LrDate.currentTime()
      local ok, pathOrMessage = rendition:waitForRender()
      timings.renderMs = (timings.renderMs or 0) + math.floor((LrDate.currentTime() - tr) * 1000 + 0.5)
      local entry = results[rendition.photo.localIdentifier]
      if entry then
        if ok and type(pathOrMessage) == 'string' then
          entry.path = pathOrMessage
        else
          entry.source = nil
          entry.error = 'Export failed: ' .. tostring(pathOrMessage)
        end
      end
    end
  end

  local rows = Photos.rows(catalog, photos)
  local list = {}
  for i, photo in ipairs(photos) do
    local entry = results[photo.localIdentifier]
    if not entry.path and not entry.error then
      entry.error = 'Export produced no file.'
      entry.source = nil
    end
    entry.fileName = rows[i].fileName
    entry.copyName = rows[i].copyName
    entry.virtualCopy = rows[i].virtualCopy
    list[i] = entry
  end
  return { dir = dir, maxSize = maxSize, full = full, format = tiff16 and 'tiff16' or 'jpeg', mode = mode, previews = list, timings = timings }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  export_previews = 'render',
}

return commands
