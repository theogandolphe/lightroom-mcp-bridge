--[[
  Export commands.

  export_photos writes files of photos into a NEW folder: rendered files (JPEG, TIFF, PSD), a DNG, or a copy
  of the original file with its settings beside it.

  The folder must not exist yet: the command creates it, so nothing that is already on disk can be
  replaced. A virtual copy with a copy name is written as "<file name> - <copy name>"; two photos that
  still share a name get Lightroom's "-2", "-3" suffix (LR_collisionHandling = 'rename').

  With `nextToOriginal` (on request only) a rendered file (JPEG, TIFF, PSD) goes
  into the folder of its original instead, named "<file name>-Edit" (or "<file name> - <copy name>"), never with
  the original's own name, and an existing file is never replaced ('rename'; the files of the folder are listed
  before and checked after). Each new file is then added to the catalog and stacked with its photo
  (catalog:addPhoto in one write block): Lightroom stacks photos of one folder only, which is the point.

  Like every LrExportSession render, an export adds an "Export" step to the Develop history of each photo.

  add_to_catalog adds files to the catalog without moving them (catalog:addPhoto), stacked with their source photo
  when asked; when the server names a `root`, only files under it. Nothing is removed from the catalog here
  (commands/remove.lua does that, on request).
]]

local ctx = ...
local LrExportSession = ctx.import 'LrExportSession'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Write = ctx.use('_write')

local commands = {}

local MAX_PHOTOS = 50
local MAX_ADD = 50
local FORMATS = { JPEG = true, TIFF = true, PSD = true, DNG = true, ORIGINAL = true }
--- Formats Lightroom renders (size, sharpening, color space and bit depth apply); DNG and ORIGINAL keep the raw data.
local RENDERED = { JPEG = true, TIFF = true, PSD = true }
local TIFF_COMPRESSION = { none = 'compressionMethod_None', lzw = 'compressionMethod_LZW', zip = 'compressionMethod_ZIP' }
local MEDIA = { screen = true, matte = true, glossy = true }
local SPACES = { sRGB = true, AdobeRGB = true, ProPhotoRGB = true }
local METADATA = { all = true, allExceptCameraInfo = true, copyrightAndContactOnly = true, copyrightOnly = true }

--- True when Lightroom would stop an export to ask about outdated AI settings (modal dialog on 15.6).
local function needsAIUpdate(photo)
  if not photo.needsUpdateAISettings then
    return false
  end
  local ok, needs = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
  return ok and needs == true
end

local function isAbsolute(dir)
  if type(dir) ~= 'string' or #dir > 240 then
    return false
  end
  if not (dir:match('^%a:[/\\]') or dir:match('^/')) then
    return false
  end
  for part in dir:gmatch('[^/\\]+') do
    if part == '..' or part == '.' then
      return false
    end
  end
  return true
end

--- Lower case, forward slashes, no trailing slash: to compare Windows paths.
local function comparable(path)
  return (path:gsub('\\', '/'):gsub('/+$', '')):lower()
end

--- Whether `source` is in the stack `photo` is in (stacks exist per folder).
local function stackedWith(photo, source)
  local ok, members = LrTasks.pcall(function() return photo:getRawMetadata('stackInFolderMembers') end)
  if not ok or type(members) ~= 'table' then
    return false
  end
  for _, member in ipairs(members) do
    if member.localIdentifier == source.localIdentifier then
      return true
    end
  end
  return false
end

--- Stack facts of `photo` against `source`: stacked (boolean) and its position (1 = top of the stack).
local function stackInfo(photo, source)
  local stacked = stackedWith(photo, source)
  local position
  if stacked then
    local ok, place = LrTasks.pcall(function() return photo:getRawMetadata('stackPositionInFolder') end)
    position = ok and type(place) == 'number' and place or nil
  end
  return stacked, position
end

--- The files of a folder, as a set of comparable paths.
local function filesIn(folder)
  local set = {}
  if LrFileUtils.exists(folder) == 'directory' then
    for file in LrFileUtils.files(folder) do
      set[comparable(file)] = true
    end
  end
  return set
end

function commands.export_photos(payload)
  local nextTo = payload.nextToOriginal == true
  local dir = not nextTo and payload.dir or nil
  if not nextTo and not isAbsolute(dir) then
    ctx.errors.raise('INVALID_PARAMS', 'dir must be the full path of the folder to create.')
  end
  if type(payload.ids) ~= 'table' or #payload.ids == 0 or #payload.ids > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_PHOTOS .. ' photo ids.')
  end
  local format = FORMATS[payload.format] and payload.format or 'JPEG'
  local rendered = RENDERED[format] == true
  if nextTo and not rendered then
    ctx.errors.raise('INVALID_PARAMS', 'Only JPEG, TIFF and PSD files are written next to the original.')
  end
  local quality = math.max(0.1, math.min(1, tonumber(payload.quality) or 0.92))
  local longEdge = rendered and tonumber(payload.longEdge) or nil
  local sharpen = rendered and MEDIA[payload.sharpen] and payload.sharpen or nil
  local bitDepth = payload.bitDepth == 8 and 8 or 16
  local limitKb = format == 'JPEG' and tonumber(payload.limitKb) or nil
  local colorSpace = SPACES[payload.colorSpace] and payload.colorSpace or 'sRGB'
  local metadata = METADATA[payload.metadata] and payload.metadata or 'all'

  local started = os.time()
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local raw = catalog:batchGetRawMetadata(photos, { 'isVideo' })

  -- Never write into something that exists: the export only goes to a folder this call creates
  -- (or, with nextToOriginal, beside the original under a name no file has yet).
  if not nextTo and LrFileUtils.exists(dir) then
    ctx.errors.raise('INVALID_PARAMS', 'The folder already exists: ' .. dir .. '. Give a new folder name; an export never writes into an existing folder.')
  end

  local results = {}
  local toRender = {}
  for _, photo in ipairs(photos) do
    local id = photo.localIdentifier
    if results[id] == nil then
      if raw[photo] and raw[photo].isVideo then
        results[id] = { id = id, error = 'This is a video: not exported.' }
      elseif not photo:checkPhotoAvailability() then
        results[id] = { id = id, error = 'The original file is offline: not exported.' }
      elseif needsAIUpdate(photo) then
        results[id] = { id = id, error = 'Its AI masks are out of date: call update_ai_masks, then export it again (to another new folder).' }
      else
        results[id] = { id = id }
        toRender[#toRender + 1] = photo
      end
    end
  end

  -- nextToOriginal: the folder of each original, and the files already there (checked again after the export).
  local folderOf, before, folders = {}, {}, {}
  if nextTo then
    local paths = catalog:batchGetRawMetadata(toRender, { 'path' })
    for _, photo in ipairs(toRender) do
      local path = paths[photo] and paths[photo].path
      local folder = type(path) == 'string' and LrPathUtils.parent(path) or nil
      if folder then
        folderOf[photo.localIdentifier] = folder
        if before[comparable(folder)] == nil then
          before[comparable(folder)] = filesIn(folder)
          folders[#folders + 1] = folder
        end
      end
    end
  end

  if #toRender > 0 then
    if not nextTo then
      LrFileUtils.createAllDirectories(dir)
      if LrFileUtils.exists(dir) ~= 'directory' then
        ctx.errors.raise('INTERNAL', 'Cannot create the folder: ' .. dir)
      end
    end
    local settings = {
      LR_export_destinationType = nextTo and 'sourceFolder' or 'specificFolder',
      LR_export_destinationPathPrefix = dir,
      LR_export_useSubfolder = false,
      LR_collisionHandling = 'rename',
      LR_reimportExportedPhoto = false,
      LR_renamingTokensOn = false,
      LR_format = format,
      LR_export_colorSpace = colorSpace,
      LR_size_doConstrain = longEdge ~= nil,
      LR_size_doNotEnlarge = true,
      LR_size_resolution = 300,
      LR_size_resolutionUnits = 'inch',
      LR_outputSharpeningOn = sharpen ~= nil,
      LR_embeddedMetadataOption = metadata,
      LR_minimizeEmbeddedMetadata = false,
      LR_removeLocationMetadata = payload.removeLocation == true,
      LR_includeVideoFiles = false,
      LR_useWatermark = false,
    }
    if format == 'JPEG' then
      settings.LR_jpeg_quality = quality
      settings.LR_jpeg_useLimitSize = limitKb ~= nil
      if limitKb then
        -- Lightroom then picks the quality itself to stay near this size (kilobytes).
        settings.LR_jpeg_limitSize = math.floor(math.max(50, limitKb))
      end
    elseif format == 'TIFF' or format == 'PSD' then
      settings.LR_export_bitDepth = bitDepth
      if format == 'TIFF' and TIFF_COMPRESSION[payload.tiffCompression] then
        settings.LR_tiff_compressionMethod = TIFF_COMPRESSION[payload.tiffCompression]
      end
    elseif format == 'DNG' then
      -- The raw data is kept as it is (no demosaic), with a medium preview; the Develop settings travel inside.
      settings.LR_DNG_conversionMethod = 'preserveRAW'
      settings.LR_DNG_previewSize = 'medium'
      settings.LR_DNG_embedRAW = false
    end
    if longEdge then
      local edge = math.floor(math.max(256, math.min(30000, longEdge)))
      settings.LR_size_resizeType = 'longEdge'
      settings.LR_size_maxWidth = edge
      settings.LR_size_maxHeight = edge
      settings.LR_size_units = 'pixels'
    end
    if sharpen then
      settings.LR_outputSharpeningMedia = sharpen
      settings.LR_outputSharpeningLevel = 2
    end

    -- Virtual copies with a copy name carry it in the file name ("DSC02007 - Claude – Polished.jpg"), so the
    -- versions of one photo can be told apart; the others keep the name of the original, or, beside the
    -- original, get "-Edit" as Lightroom's Edit In does (a JPEG named like its raw would read as its sidecar).
    local named, plain = {}, {}
    local copyNames = catalog:batchGetFormattedMetadata(toRender, { 'copyName' })
    for _, photo in ipairs(toRender) do
      local copyName = copyNames[photo] and copyNames[photo].copyName
      if type(copyName) == 'string' and copyName ~= '' then
        named[#named + 1] = photo
      else
        plain[#plain + 1] = photo
      end
    end

    local function run(list, tokens)
      if #list == 0 then
        return
      end
      settings.LR_renamingTokensOn = tokens ~= nil
      settings.LR_tokens = tokens
      local session = LrExportSession { photosToExport = list, exportSettings = settings }
      for _, rendition in session:renditions() do
        local ok, pathOrMessage = rendition:waitForRender()
        local entry = results[rendition.photo.localIdentifier]
        if entry then
          if ok and type(pathOrMessage) == 'string' then
            entry.path = pathOrMessage
            local attributes = LrFileUtils.fileAttributes(pathOrMessage)
            entry.bytes = attributes and attributes.fileSize or nil
          else
            entry.error = 'Export failed: ' .. tostring(pathOrMessage)
          end
        end
      end
    end
    run(plain, nextTo and '{{image_name}}-Edit' or nil)
    run(named, '{{image_name}} - {{copy_name}}')
  end

  -- nextToOriginal: add each new file to the catalog, stacked with its photo, in one write block.
  local added = 0
  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – add exports to the catalog'
  if nextTo then
    local toAdd = {}
    for _, photo in ipairs(toRender) do
      local entry = results[photo.localIdentifier]
      if entry.path then
        local folder = folderOf[photo.localIdentifier]
        if folder and before[comparable(folder)] and before[comparable(folder)][comparable(entry.path)] then
          -- Cannot happen with 'rename'; if it ever does, the file is not added and the answer says so.
          entry.addError = 'A file of that name was already in the folder before the export: not added. Check it.'
        elseif catalog:findPhotoByPath(entry.path) then
          entry.addError = 'Already in the catalog.'
        else
          toAdd[#toAdd + 1] = { photo = photo, entry = entry }
        end
      end
    end
    if #toAdd > 0 then
      Write.run(catalog, actionName, function()
        for _, item in ipairs(toAdd) do
          local path = item.entry.path:gsub('/', '\\')
          local ok, message = LrTasks.pcall(function() catalog:addPhoto(path, item.photo, 'above') end)
          if not ok then
            item.entry.addError = 'Lightroom could not add it to the catalog: ' .. tostring(message)
          end
        end
      end)
      Photos.waitFor(function()
        for _, item in ipairs(toAdd) do
          if not item.entry.addError and catalog:findPhotoByPath(item.entry.path) == nil then
            return false
          end
        end
        return true
      end, 5)
      for _, item in ipairs(toAdd) do
        if not item.entry.addError then
          local photo = catalog:findPhotoByPath(item.entry.path)
          if photo then
            added = added + 1
            item.entry.addedId = photo.localIdentifier
            item.entry.stacked, item.entry.stackPosition = stackInfo(photo, item.photo)
          else
            item.entry.addError = 'Lightroom reported no error, but the file is not in the catalog.'
          end
        end
      end
    end
  end

  local rows = Photos.rows(catalog, photos)
  local list = {}
  local seen = {}
  for i, photo in ipairs(photos) do
    local id = photo.localIdentifier
    if not seen[id] then
      seen[id] = true
      local entry = results[id]
      if not entry.path and not entry.error then
        entry.error = 'Export produced no file.'
      end
      entry.fileName = rows[i].fileName
      entry.copyName = rows[i].copyName
      entry.virtualCopy = rows[i].virtualCopy
      list[#list + 1] = entry
    end
  end
  -- What else Lightroom wrote in the folder (the .xmp beside an original raw file, for instance).
  local others = {}
  if #toRender > 0 and not nextTo then
    local written = {}
    for _, entry in ipairs(list) do
      if entry.path then
        written[entry.path:lower()] = true
      end
    end
    for file in LrFileUtils.files(dir) do
      if not written[file:lower()] then
        local attributes = LrFileUtils.fileAttributes(file)
        others[#others + 1] = { path = file, bytes = attributes and attributes.fileSize or nil }
      end
    end
  end
  return {
    dir = dir, created = not nextTo and #toRender > 0, format = format, files = list, seconds = os.time() - started,
    limitKb = limitKb, bitDepth = (format == 'TIFF' or format == 'PSD') and bitDepth or nil,
    others = #others > 0 and others or nil,
    nextToOriginal = nextTo or nil, folders = nextTo and folders or nil,
    added = nextTo and added or nil, actionName = added > 0 and actionName or nil,
  }
end

--- payload: { root (folder the files must be under), files: [{ path, stackWith? (photo id) }] (≤ 50),
---   position? ('above' | 'below' the source in its stack, default above), actionName, dryRun? }
--- → { root, files: [{ path, id?, fileName?, added?, existed?, stackWith?, stacked?, stackError?, error? }],
---     added, existed, dryRun?, actionName? } (stackPosition: 1 = top of the stack)
--- A file already in the catalog is reported (`existed`), never added twice. Nothing is moved or copied.
function commands.add_to_catalog(payload)
  -- `root` is optional: when the server names one, every file must be under it.
  local root = payload.root
  if root ~= nil and (not isAbsolute(root) or LrFileUtils.exists(root) ~= 'directory') then
    ctx.errors.raise('INVALID_PARAMS', 'root must be the full path of an existing folder.')
  end
  if type(payload.files) ~= 'table' or #payload.files == 0 or #payload.files > MAX_ADD then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_ADD .. ' files.')
  end
  local position = payload.position == 'below' and 'below' or 'above'
  local prefix = root and (comparable(root) .. '/') or nil
  local catalog = Photos.catalog()

  local items = {}
  local seen = {}
  for i, file in ipairs(payload.files) do
    local path = type(file) == 'table' and file.path or nil
    if not isAbsolute(path) then
      ctx.errors.raise('INVALID_PARAMS', 'Give the full path of each file, not: ' .. tostring(path))
    end
    if prefix and comparable(path):sub(1, #prefix) ~= prefix then
      ctx.errors.raise('INVALID_PARAMS', 'Only files under ' .. root .. ' can be added to the catalog, not: ' .. tostring(path))
    end
    if seen[comparable(path)] then
      ctx.errors.raise('INVALID_PARAMS', 'The same file is listed twice: ' .. path)
    end
    seen[comparable(path)] = true
    -- catalog:addPhoto only reads a Windows path written with backslashes ("C:/…" fails as "could not be read").
    if path:match('^%a:') then
      path = path:gsub('/', '\\')
    end
    local item = { path = path }
    if LrFileUtils.exists(path) ~= 'file' then
      item.error = 'No such file.'
    else
      item.photo = catalog:findPhotoByPath(path)
      item.existed = item.photo ~= nil or nil
    end
    if file.stackWith ~= nil then
      item.source = Photos.resolve(catalog, { file.stackWith })[1]
    end
    items[i] = item
  end

  local toAdd = 0
  for _, item in ipairs(items) do
    if not item.error and not item.existed then
      toAdd = toAdd + 1
    end
  end

  local dryRun = payload.dryRun == true
  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – add to catalog'
  if toAdd > 0 and not dryRun then
    Write.run(catalog, actionName, function()
      for _, item in ipairs(items) do
        if not item.error and not item.existed then
          local ok, message = LrTasks.pcall(function()
            if item.source then
              catalog:addPhoto(item.path, item.source, position)
            else
              catalog:addPhoto(item.path)
            end
          end)
          if not ok and item.source then
            -- Lightroom stacks only photos of one folder: add it anyway, and say that it is not stacked.
            item.stackError = tostring(message)
            ok, message = LrTasks.pcall(function() catalog:addPhoto(item.path) end)
          end
          if ok then
            item.added = true
          else
            item.error = 'Lightroom could not add it: ' .. tostring(message)
          end
        end
      end
    end)
    -- The new photos can be read once the write block is over.
    Photos.waitFor(function()
      for _, item in ipairs(items) do
        if item.added and catalog:findPhotoByPath(item.path) == nil then
          return false
        end
      end
      return true
    end, 5)
  end

  local photos, owners = {}, {}
  for _, item in ipairs(items) do
    if item.added then
      item.photo = catalog:findPhotoByPath(item.path)
      if item.photo == nil then
        item.added = nil
        item.error = 'Lightroom reported no error, but the file is not in the catalog.'
      end
    end
    if item.photo then
      photos[#photos + 1] = item.photo
      owners[#owners + 1] = item
    end
  end
  local rows = #photos > 0 and Photos.rows(catalog, photos) or {}
  for i, item in ipairs(owners) do
    item.row = rows[i]
  end

  local list = {}
  local added, existed = 0, 0
  for _, item in ipairs(items) do
    local entry = { path = item.path, error = item.error, stackError = item.stackError }
    if item.row then
      entry.id = item.row.id
      entry.fileName = item.row.fileName
    end
    if item.added then
      entry.added = true
      added = added + 1
    elseif item.existed then
      entry.existed = true
      existed = existed + 1
    end
    if item.source then
      entry.stackWith = item.source.localIdentifier
      if item.photo then
        entry.stacked, entry.stackPosition = stackInfo(item.photo, item.source)
      end
    end
    list[#list + 1] = entry
  end
  return {
    root = root, files = list, added = added, existed = existed, toAdd = toAdd, position = position,
    dryRun = dryRun or nil, actionName = added > 0 and actionName or nil,
  }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  export_photos = 'render', add_to_catalog = 'write',
}

return commands
