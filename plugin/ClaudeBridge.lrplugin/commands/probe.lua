--[[
  Developer commands: develop_probe (virtual copies only), filter_probe (the Library filter bar), snapshot_probe
  and export_probe (one export with chosen LR_* settings, into a new folder).

  Runs a short list of steps on one photo in the Develop module and returns what Lightroom answers after each,
  to find out what Lightroom really supports before a tool relies on it.

  Steps (one key each):
    { get = 'Param' }                       LrDevelopController.getValue
    { set = 'Param', value = v }            LrDevelopController.setValue
    { range = 'Param' }                     LrDevelopController.getRange
    { call = 'functionName', args = {…} }   a function of LrDevelopController from the list below
    { apply = { Key = value, … }, name? }   photo:applyDevelopSettings in a write block (masks table refused)
    { read = { 'Key', … } }                 picks keys from photo:getDevelopSettings()
    { sleep = seconds }                     (at most 20)
    { available = true }                    photo:isAvailableForEditing(), photo:needsUpdateAISettings()
    { keys = 'pattern' }                    names of the settings keys that match a Lua pattern, with scalar values
    { smartPreview = 'info' | 'build' }    smartPreviewInfo of the photo, or catalog:buildSmartPreviews on it

  Remove, reflection and filter calls were added for the later probes (Lightroom 14.1–14.5). They act on the
  virtual copy only; applyRemovalOnDetectedDistractingPeople and toggleReflectionRemoval are called without a
  callback (a probe then polls with sleep and the getters).
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrDate = ctx.import 'LrDate'
local LrExportSession = ctx.import 'LrExportSession'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_STEPS = 16

--- Controller functions a probe may call (nothing that deletes masks or resets the photo).
local CALLABLE = {
  getSelectedTool = true, selectTool = true,
  getProcessVersion = true,
  getEnhancePanelState = true, setEnhance = true, changeDenoiseAmount = true,
  addPointColorSwatch = true, deletePointColorSwatch = true, selectPointColorSwatch = true,
  getSelectedPointColorSwatchIndex = true, updateSelectedPointColorSwatch = true,
  getSelectedLensBlurBokeh = true, setLensBlurBokeh = true,
  getActiveColorGradingView = true, resetToDefault = true,
  setAutoTone = true, setAutoWhiteBalance = true,
  goToMasking = true, getAllMasks = true,
  -- Remove tool, distracting people, reflections, filters, Lens Blur
  goToRemove = true, getAllSpots = true, countAllSpots = true,
  getSelectedSpotIndex = true, setSelectedSpotIndex = true, getSelectedSpotParams = true, setSelectedSpotParams = true,
  getSelectedSpotType = true, setSelectedSpotType = true,
  getRemovePanelPreferences = true, setRemovePanelPreferences = true,
  detectDistractingPeople = true, applyRemovalOnDetectedDistractingPeople = true,
  getReflectionRemovalPanelState = true, toggleReflectionRemoval = true,
  changeReflectionRemovalAmount = true, changeReflectionRemovalQuality = true,
  hasFilterWithName = true, toggleLensBlurDepthVisualization = true,
}

local function runStep(catalog, photo, step)
  if type(step.get) == 'string' then
    local ok, value = LrTasks.pcall(LrDevelopController.getValue, step.get)
    return 'get ' .. step.get, { ok = ok, value = Develop.plain(ok and value or tostring(value)) }
  elseif type(step.set) == 'string' then
    local ok, err = LrTasks.pcall(LrDevelopController.setValue, step.set, step.value)
    return 'set ' .. step.set, { ok = ok, error = (not ok) and tostring(err) or nil }
  elseif type(step.range) == 'string' then
    local ok, min, max = LrTasks.pcall(LrDevelopController.getRange, step.range)
    return 'range ' .. step.range, { ok = ok, min = ok and min or nil, max = ok and max or nil, error = (not ok) and tostring(min) or nil }
  elseif type(step.call) == 'string' then
    if not CALLABLE[step.call] then
      ctx.errors.raise('INVALID_PARAMS', 'develop_probe cannot call ' .. step.call .. '.')
    end
    local fn = LrDevelopController[step.call]
    if type(fn) ~= 'function' then
      return 'call ' .. step.call, { ok = false, error = 'not a function in this Lightroom version' }
    end
    local args = type(step.args) == 'table' and step.args or {}
    local ok, a, b = LrTasks.pcall(fn, unpack(args, 1, step.argCount or #args))
    return 'call ' .. step.call, {
      ok = ok,
      result = ok and Develop.plain(a) or nil,
      second = ok and Develop.plain(b) or nil,
      error = (not ok) and tostring(a) or nil,
    }
  elseif type(step.apply) == 'table' then
    if step.apply.MaskGroupBasedCorrections ~= nil then
      ctx.errors.raise('INVALID_PARAMS', 'develop_probe does not write the masks table (use mask_probe).')
    end
    local name = type(step.name) == 'string' and step.name or 'Claude – probe'
    local ok, outcome = LrTasks.pcall(function()
      return Write.applySettings(catalog, { { photo = photo, settings = step.apply } }, name, name)
    end)
    return 'apply', { ok = ok, settled = ok and outcome.settled or nil, waitedMs = ok and outcome.waitedMs or nil,
      error = (not ok) and tostring(outcome) or nil }
  elseif type(step.read) == 'table' then
    local settings = photo:getDevelopSettings()
    local out = {}
    for _, key in ipairs(step.read) do
      if type(key) == 'string' and key ~= 'MaskGroupBasedCorrections' then
        local value = Develop.plain(settings[key])
        out[key] = value == nil and '(absent)' or value
      end
    end
    return 'read', out
  elseif type(step.sleep) == 'number' then
    LrTasks.sleep(math.max(0, math.min(20, step.sleep)))
    return 'sleep', { seconds = step.sleep }
  elseif type(step.keys) == 'string' then
    local settings = photo:getDevelopSettings()
    local out = {}
    for key, value in pairs(settings) do
      if type(key) == 'string' and key ~= 'MaskGroupBasedCorrections' and key:find(step.keys) then
        out[key] = type(value) == 'table' and '(table)' or value
      end
    end
    return 'keys ' .. step.keys, out
  elseif step.smartPreview == 'info' or step.smartPreview == 'build' then
    local built
    if step.smartPreview == 'build' then
      local ok, result = LrTasks.pcall(function() return catalog:buildSmartPreviews({ photo }) end)
      built = { ok = ok, result = ok and Develop.plain(result) or tostring(result) }
    end
    local ok, info = LrTasks.pcall(function() return photo:getRawMetadata('smartPreviewInfo') end)
    return 'smartPreview ' .. step.smartPreview, { built = built, info = ok and Develop.plain(info) or tostring(info) }
  elseif step.available then
    local okNeeds, needs = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
    return 'available', { available = Write.available(photo), needsUpdateAI = okNeeds and needs or nil }
  end
  ctx.errors.raise('INVALID_PARAMS', 'Unknown probe step.')
end

--- payload: { id (virtual copy), steps (≤ 16) }
function commands.develop_probe(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  if not photo:getRawMetadata('isVirtualCopy') then
    ctx.errors.raise('INVALID_PARAMS', 'develop_probe only runs on a virtual copy.')
  end
  if type(payload.steps) ~= 'table' or #payload.steps == 0 or #payload.steps > MAX_STEPS then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_STEPS .. ' steps.')
  end
  Develop.ensure(catalog, photo)
  local results = {}
  for i, step in ipairs(payload.steps) do
    Develop.check(catalog, photo)
    local started = LrDate.currentTime()
    local name, result = runStep(catalog, photo, step)
    results[i] = { step = name, result = result, elapsedMs = math.floor((LrDate.currentTime() - started) * 1000) }
  end
  return { results = results }
end

--- Developer command: reads the Library filter bar, or merges `set` into it first (to test how the tools deal
--- with a filter that hides photos). Changes what the Library shows, nothing in the catalog.
--- payload: { set? = { filtersActive?, minRating?, ratingOp?, searchStringActive?, searchString?, … } }
function commands.filter_probe(payload)
  local catalog = Photos.catalog()
  if type(payload.set) == 'table' then
    local filter = catalog:getCurrentViewFilter()
    if type(filter) ~= 'table' then
      filter = {}
    end
    for key, value in pairs(payload.set) do
      filter[key] = value
    end
    catalog:setViewFilter(filter)
    LrTasks.sleep(0.4)
  end
  -- getCurrentViewFilter returns two values (the filter table, then a text): only the table is wanted here.
  local filter, second = catalog:getCurrentViewFilter()
  return { filter = Develop.plain(filter), second = Develop.plain(second), state = Photos.filterState(catalog) }
end

--- Developer command: the raw snapshot entries of a photo (which ids Lightroom gives), and with `delete` (a
--- snapshot name that starts with "Claude probe") tries photo:deleteDevelopSnapshot in several ways in turn:
--- each id key, inside a write block and without, on the photo and on `on` (another photo id, e.g. its master).
--- payload: { id, delete?, on? }
function commands.snapshot_probe(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  local other = payload.on ~= nil and Photos.resolve(catalog, { payload.on })[1] or nil
  local function find(name)
    for _, snapshot in ipairs(photo:getDevelopSnapshots() or {}) do
      if snapshot.name == name then
        return snapshot
      end
    end
    return nil
  end
  local before = {}
  for _, snapshot in ipairs(photo:getDevelopSnapshots() or {}) do
    local row = {}
    for key, value in pairs(snapshot) do
      row[tostring(key)] = type(value) == 'table' and '(table)' or (type(value) .. ':' .. tostring(value))
    end
    before[#before + 1] = row
  end
  local tried = {}
  if type(payload.delete) == 'string' and payload.delete:sub(1, 12) == 'Claude probe' then
    local targets = { { name = 'photo', photo = photo } }
    if other then
      targets[#targets + 1] = { name = 'on', photo = other }
    end
    for _, target in ipairs(targets) do
      for _, key in ipairs({ 'snapshotID', 'id_global' }) do
        for _, mode in ipairs({ 'direct', 'write' }) do
          local snapshot = find(payload.delete)
          if snapshot and snapshot[key] ~= nil then
            local id = snapshot[key]
            local ok, err
            if mode == 'write' then
              Write.run(catalog, 'Claude – snapshot probe', function()
                ok, err = LrTasks.pcall(function() return target.photo:deleteDevelopSnapshot(id) end)
              end)
            else
              ok, err = LrTasks.pcall(function() return target.photo:deleteDevelopSnapshot(id) end)
            end
            LrTasks.sleep(0.5)
            tried[#tried + 1] = { target = target.name, key = key, mode = mode, ok = ok, result = tostring(err),
              stillThere = find(payload.delete) ~= nil }
          end
        end
      end
    end
  end
  return { count = #before, last = before[#before], tried = tried }
end

--- Developer command: exports one photo with the given LR_* settings laid over a plain full-size sRGB JPEG
--- export, into a folder that must not exist yet, and lists what Lightroom wrote there. To find out what an
--- export setting does before export_photos relies on it. Where the files go and what happens to existing
--- files cannot be changed by `settings`.
--- payload: { id, dir (full path, new), settings = { LR_… = value } }
function commands.export_probe(payload)
  local dir = payload.dir
  if type(dir) ~= 'string' or not dir:match('^%a:[/\\]') or dir:find('..', 1, true) or #dir > 240 then
    ctx.errors.raise('INVALID_PARAMS', 'dir must be the full path of the folder to create.')
  end
  if LrFileUtils.exists(dir) then
    ctx.errors.raise('INVALID_PARAMS', 'The folder already exists: ' .. dir)
  end
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  local settings = {
    LR_format = 'JPEG',
    LR_jpeg_quality = 0.9,
    LR_export_colorSpace = 'sRGB',
    LR_size_doConstrain = false,
    LR_outputSharpeningOn = false,
    LR_embeddedMetadataOption = 'all',
    LR_includeVideoFiles = false,
    LR_useWatermark = false,
  }
  if type(payload.settings) == 'table' then
    for key, value in pairs(payload.settings) do
      if type(key) == 'string' and key:sub(1, 2) == 'LR' then
        settings[key] = value
      end
    end
  end
  settings.LR_export_destinationType = 'specificFolder'
  settings.LR_export_destinationPathPrefix = dir
  settings.LR_export_useSubfolder = false
  settings.LR_collisionHandling = 'rename'
  settings.LR_reimportExportedPhoto = false

  LrFileUtils.createAllDirectories(dir)
  local started = LrDate.currentTime()
  local renditions = {}
  local session = LrExportSession { photosToExport = { photo }, exportSettings = settings }
  for _, rendition in session:renditions() do
    local ok, pathOrMessage = rendition:waitForRender()
    renditions[#renditions + 1] = { ok = ok == true, result = tostring(pathOrMessage) }
  end
  local files = {}
  for file in LrFileUtils.files(dir) do
    local attributes = LrFileUtils.fileAttributes(file)
    files[#files + 1] = { path = file, bytes = attributes and attributes.fileSize or nil }
  end
  return { renditions = renditions, files = files, ms = math.floor((LrDate.currentTime() - started) * 1000) }
end

return commands
