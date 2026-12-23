--[[
  Developer command: what Lightroom really runs side by side.

  lanes_probe times, from inside one command, the things the plugin's lanes are built on:
    - "serial":   one export session per photo, one after the other (what separate get_preview calls cost);
    - "batch":    one export session for all the photos (what one export_previews call does);
    - "parallel": one export session per photo, all started together in their own tasks;
    - "file":     one photo; when the JPEG is complete on disk against when waitForRender() returns;
    - "write":    a write block held for `hold` seconds while a second task asks for one;
    - "denoise":  AI Denoise on `id` (a virtual copy, minutes) while empty write blocks, renders of the other
                  photos and reads are tried every few seconds.
  While each step runs, a reader task reads the Develop settings of `readId` in a loop: its longest read and
  its longest gap between two reads say whether other work goes on in the meantime.

  It writes nothing in the catalog (the write blocks are empty) and renders into the previews folder, like
  get_preview: each render adds an "Export" line to the photo's history, nothing else. The "denoise" step is the
  exception: it turns Denoise on, on a virtual copy only.
]]

local ctx = ...
local LrDate = ctx.import 'LrDate'
local LrDevelopController = ctx.import 'LrDevelopController'
local LrExportSession = ctx.import 'LrExportSession'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')

local commands = {}

local MAX_PHOTOS = 12
local MAX_STEPS = 12

local function now()
  return LrDate.currentTime()
end

local function msSince(t)
  return math.floor((now() - t) * 1000 + 0.5)
end

local function exportSettings(dir, maxSize)
  return {
    LR_export_destinationType = 'specificFolder',
    LR_export_destinationPathPrefix = dir,
    LR_export_useSubfolder = false,
    LR_collisionHandling = 'rename',
    LR_reimportExportedPhoto = false,
    LR_renamingTokensOn = false,
    LR_format = 'JPEG',
    LR_jpeg_quality = 0.8,
    LR_export_colorSpace = 'sRGB',
    LR_size_doConstrain = true,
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
end

--- Renders `photos` in one export session into `dir`. Returns { ms, sessionMs, each = { ms since start… }, errors }.
local function renderGroup(photos, dir, maxSize)
  local started = now()
  local out = { each = {}, errors = 0 }
  local session = LrExportSession { photosToExport = photos, exportSettings = exportSettings(dir, maxSize) }
  out.sessionMs = msSince(started)
  for _, rendition in session:renditions() do
    local ok = rendition:waitForRender()
    if not ok then
      out.errors = out.errors + 1
    end
    out.each[#out.each + 1] = msSince(started)
  end
  out.ms = msSince(started)
  return out
end

--- True when the file is a complete JPEG (ends with the end-of-image marker).
local function jpegComplete(path)
  local file = io.open(path, 'rb')
  if not file then
    return false
  end
  local size = file:seek('end')
  local complete = false
  if size and size > 4 then
    file:seek('end', -2)
    complete = file:read(2) == '\255\217'
  end
  file:close()
  return complete
end

local function firstJpeg(dir)
  for path in LrFileUtils.files(dir) do
    if path:lower():match('%.jpg$') then
      return path
    end
  end
  return nil
end

local function subDir(root, name)
  local dir = LrPathUtils.child(root, name)
  LrFileUtils.createAllDirectories(dir)
  return dir
end

--- Starts the reader task. Returns a table filled while it runs; set `stop` to end it.
local function startReader(photo)
  local reader = { reads = 0, maxReadMs = 0, maxGapMs = 0, totalReadMs = 0, stop = false, done = false, errors = 0 }
  if not photo then
    reader.done = true
    return reader
  end
  LrTasks.startAsyncTask(function()
    local last = now()
    while not reader.stop do
      local t = now()
      local gap = (t - last) * 1000
      if gap > reader.maxGapMs then
        reader.maxGapMs = math.floor(gap + 0.5)
      end
      last = t
      local ok = LrTasks.pcall(function() return photo:getDevelopSettings() end)
      if not ok then
        reader.errors = reader.errors + 1
      end
      local took = (now() - t) * 1000
      reader.reads = reader.reads + 1
      reader.totalReadMs = reader.totalReadMs + took
      if took > reader.maxReadMs then
        reader.maxReadMs = math.floor(took + 0.5)
      end
      LrTasks.sleep(0.02)
    end
    reader.done = true
  end, 'ClaudeBridge.lanesProbe.reader')
  return reader
end

local function stopReader(reader)
  reader.stop = true
  local waited = 0
  while not reader.done and waited < 5 do
    LrTasks.sleep(0.05)
    waited = waited + 0.05
  end
  return {
    reads = reader.reads,
    meanReadMs = reader.reads > 0 and math.floor(reader.totalReadMs / reader.reads * 10 + 0.5) / 10 or nil,
    maxReadMs = reader.maxReadMs,
    maxGapMs = reader.maxGapMs,
    errors = reader.errors,
  }
end

local function waitAll(tasks, seconds)
  local started = now()
  while now() - started < seconds do
    local pending = false
    for _, task in ipairs(tasks) do
      if not task.done then
        pending = true
      end
    end
    if not pending then
      return true
    end
    LrTasks.sleep(0.02)
  end
  return false
end

local function runStep(catalog, photos, root, index, step, maxSize)
  local kind = step.kind
  local dir = subDir(root, string.format('%02d-%s', index, tostring(kind)))
  local count = math.max(1, math.min(#photos, tonumber(step.n) or #photos))
  local subset = {}
  for i = 1, count do
    subset[i] = photos[i]
  end
  local started = now()

  if kind == 'serial' then
    local each = {}
    for i, photo in ipairs(subset) do
      each[i] = renderGroup({ photo }, subDir(dir, tostring(i)), maxSize).ms
    end
    return { photos = count, ms = msSince(started), each = each }
  end

  if kind == 'batch' then
    local out = renderGroup(subset, dir, maxSize)
    return { photos = count, ms = msSince(started), sessionMs = out.sessionMs, each = out.each, errors = out.errors }
  end

  if kind == 'parallel' then
    -- `groups` sessions started together; the photos are dealt out between them.
    local groups = math.max(1, math.min(count, tonumber(step.groups) or count))
    local tasks = {}
    for g = 1, groups do
      local mine = {}
      for i = g, count, groups do
        mine[#mine + 1] = subset[i]
      end
      local task = { done = false }
      tasks[g] = task
      LrTasks.startAsyncTask(function()
        local ok, out = LrTasks.pcall(renderGroup, mine, subDir(dir, tostring(g)), maxSize)
        task.result = ok and out or { error = tostring(out) }
        task.done = true
      end, 'ClaudeBridge.lanesProbe.render')
    end
    local finished = waitAll(tasks, 120)
    local each = {}
    for g, task in ipairs(tasks) do
      each[g] = task.result and (task.result.ms or task.result.error) or 'not finished'
    end
    return { photos = count, groups = groups, ms = msSince(started), each = each, finished = finished }
  end

  if kind == 'file' then
    local task = { done = false }
    LrTasks.startAsyncTask(function()
      local ok, out = LrTasks.pcall(renderGroup, { subset[1] }, dir, maxSize)
      task.result = ok and out or { error = tostring(out) }
      task.done = true
    end, 'ClaudeBridge.lanesProbe.render')
    local seenMs, completeMs
    while not task.done and now() - started < 60 do
      local path = firstJpeg(dir)
      if path and not seenMs then
        seenMs = msSince(started)
      end
      if path and not completeMs and jpegComplete(path) then
        completeMs = msSince(started)
      end
      LrTasks.sleep(0.01)
    end
    return { fileSeenMs = seenMs, fileCompleteMs = completeMs, waitForRenderMs = task.result and task.result.ms, error = task.result and task.result.error }
  end

  if kind == 'write' then
    local hold = math.max(0.2, math.min(10, tonumber(step.hold) or 2))
    local second = { done = false }
    LrTasks.startAsyncTask(function()
      LrTasks.sleep(hold / 4)
      local asked = now()
      second.askedAtMs = msSince(started)
      local ok, result = LrTasks.pcall(function()
        return catalog:withWriteAccessDo('Claude – lanes probe (second)', function() end, { timeout = hold + 5 })
      end)
      second.ok = ok
      second.result = tostring(result)
      second.waitedMs = msSince(asked)
      second.done = true
    end, 'ClaudeBridge.lanesProbe.write')
    local okFirst, first = LrTasks.pcall(function()
      return catalog:withWriteAccessDo('Claude – lanes probe', function() LrTasks.sleep(hold) end, { timeout = 5 })
    end)
    local firstMs = msSince(started)
    waitAll({ second }, hold + 8)
    return { holdMs = math.floor(hold * 1000), firstMs = firstMs, firstOk = okFirst, first = tostring(first), second = second }
  end

  if kind == 'denoise' then
    local target = Photos.resolve(catalog, { step.id })[1]
    if not target:getRawMetadata('isVirtualCopy') then
      ctx.errors.raise('INVALID_PARAMS', 'The denoise step only runs on a virtual copy.')
    end
    local amount = math.max(1, math.min(100, tonumber(step.amount) or 50))
    local limit = math.max(30, math.min(600, tonumber(step.maxSeconds) or 300))
    Develop.ensure(catalog, target)
    LrTasks.sleep(1.5)
    local task = { done = false }
    local denoiseStarted = now()
    LrTasks.startAsyncTask(function()
      local ok, err = LrTasks.pcall(LrDevelopController.setEnhance, 'denoise', true, amount)
      task.ok = ok
      task.error = (not ok) and tostring(err) or nil
      task.ms = msSince(denoiseStarted)
      task.done = true
    end, 'ClaudeBridge.lanesProbe.denoise')
    local tries = {}
    local round = 0
    while not task.done and now() - started < limit do
      round = round + 1
      local entry = { atMs = msSince(started) }
      local asked = now()
      local okWrite, status = LrTasks.pcall(function()
        return catalog:withWriteAccessDo('Claude – lanes probe (during Denoise)', function() end, { timeout = 3 })
      end)
      entry.write = okWrite and tostring(status) or ('error: ' .. tostring(status))
      entry.writeMs = msSince(asked)
      if not task.done then
        local other = subset[(round - 1) % #subset + 1]
        local okRender, out = LrTasks.pcall(renderGroup, { other }, subDir(dir, tostring(round)), maxSize)
        entry.renderMs = okRender and out.ms or nil
        entry.renderErrors = okRender and out.errors or tostring(out)
      end
      entry.denoiseDone = task.done
      tries[#tries + 1] = entry
      LrTasks.sleep(2)
    end
    return { denoise = task, tries = tries, ms = msSince(started) }
  end

  ctx.errors.raise('INVALID_PARAMS', 'Unknown step kind: ' .. tostring(kind))
end

--- payload: { ids (≤ 12), readId?, maxSize? (default 1600), steps = [{ kind, n?, groups?, hold?, id?, amount?, maxSeconds? }…] }
function commands.lanes_probe(payload)
  if type(payload.ids) ~= 'table' or #payload.ids == 0 or #payload.ids > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_PHOTOS .. ' photo ids.')
  end
  if type(payload.steps) ~= 'table' or #payload.steps == 0 or #payload.steps > MAX_STEPS then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_STEPS .. ' steps.')
  end
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  local readPhoto = payload.readId ~= nil and Photos.resolve(catalog, { payload.readId })[1] or nil
  local maxSize = math.max(256, math.min(4096, tonumber(payload.maxSize) or 1600))
  local root = LrPathUtils.child(LrPathUtils.child(ctx.config.home(), 'previews'),
    'lanes-probe-' .. tostring(math.floor(now())))
  LrFileUtils.createAllDirectories(root)

  local results = {}
  for index, step in ipairs(payload.steps) do
    local reader = startReader(readPhoto)
    local ok, out = LrTasks.pcall(runStep, catalog, photos, root, index, step, maxSize)
    local entry = ok and out or { error = tostring(out) }
    entry.kind = step.kind
    entry.reader = stopReader(reader)
    results[index] = entry
    LrTasks.sleep(0.3)
  end
  return { dir = root, maxSize = maxSize, results = results }
end

return commands
