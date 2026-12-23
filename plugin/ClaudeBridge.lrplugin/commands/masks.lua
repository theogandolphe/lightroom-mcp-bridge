--[[
  Masks, through the settings table (MaskGroupBasedCorrections). The server builds every table; this file
  reads, checks and writes it.

  - mask_read: the masks of photos, with their frame (size, orientation, crop) and AI status.
  - mask_write: writes full mask tables after checking that the masks did not change since the server read
    them, then lets Lightroom compute the AI masks that need it.
  - mask_update_ai: recomputes out-of-date AI masks.
  - mask_probe (developer, virtual copies only): drives Lightroom's masking tools step by step and dumps
    what the controller and the settings table say after each step, to learn how masks are stored.
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_PROBE_STEPS = 12

--------------------------------------------------------------------------------
-- Reading helpers

local function sortedKeys(tbl)
  local keys = {}
  for key in pairs(tbl) do
    keys[#keys + 1] = tostring(key)
  end
  table.sort(keys)
  return keys
end

--- A string that changes whenever a mask, a component or an adjustment changes.
local function signature(settings)
  local masks = settings.MaskGroupBasedCorrections
  if type(masks) ~= 'table' then
    return 'none'
  end
  local parts = {}
  for _, correction in ipairs(masks) do
    if type(correction) == 'table' then
      for _, key in ipairs(sortedKeys(correction)) do
        local value = correction[key]
        if type(value) ~= 'table' then
          parts[#parts + 1] = key .. '=' .. tostring(value)
        end
      end
      if type(correction.CorrectionMasks) == 'table' then
        for _, component in ipairs(correction.CorrectionMasks) do
          if type(component) == 'table' then
            for _, key in ipairs(sortedKeys(component)) do
              local value = component[key]
              if type(value) ~= 'table' then
                parts[#parts + 1] = key .. '=' .. tostring(value)
              end
            end
          end
        end
      end
      parts[#parts + 1] = '|'
    end
  end
  return table.concat(parts, ';')
end

local available = Write.available

--- Waits until the masks have stayed the same for `stableFor` seconds and the photo is free.
local function waitMasks(photo, maxWait, stableFor)
  local last = signature(photo:getDevelopSettings())
  local elapsed, stable = 0, 0
  while elapsed < maxWait do
    LrTasks.sleep(0.25)
    elapsed = elapsed + 0.25
    local now = signature(photo:getDevelopSettings())
    if now == last and available(photo) ~= false then
      stable = stable + 0.25
    else
      stable = 0
    end
    last = now
    if elapsed >= 0.5 and stable >= stableFor then
      break
    end
  end
  return elapsed
end

local function call(fn, ...)
  local results = { LrTasks.pcall(fn, ...) }
  if not results[1] then
    return { ok = false, error = tostring(results[2]) }
  end
  return { ok = true, returned = { Develop.plain(results[2]), Develop.plain(results[3]) } }
end

local function state(photo, withTable)
  local settings = photo:getDevelopSettings()
  local out = {
    masks = Develop.maskCount(settings),
    available = available(photo),
    allMasks = call(LrDevelopController.getAllMasks),
    selectedMask = call(LrDevelopController.getSelectedMask),
    selectedMaskTool = call(LrDevelopController.getSelectedMaskTool),
    tool = call(LrDevelopController.getSelectedTool),
    needsUpdate = call(function() return photo:needsUpdateAISettings() end),
  }
  if withTable ~= false then
    out.table = Develop.plain(settings.MaskGroupBasedCorrections)
  end
  return out
end

--- AI status of a photo: { needsUpdate = bool|nil, edits = {…}|nil, error = string|nil }.
--- needsUpdateAISettings exists since 15.3 (feature detection: older versions return nil fields).
local function aiStatus(photo)
  if not photo.needsUpdateAISettings then
    return {}
  end
  local ok, needs, edits = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
  if not ok then
    return { error = tostring(needs) }
  end
  return { needsUpdate = needs, edits = Develop.plain(edits) }
end

--- True when Lightroom recommends an AI update for the photo (its AI masks have no bitmap or an old one).
local function needsAI(photo)
  if not photo.needsUpdateAISettings then
    return false
  end
  local ok, needs = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
  return ok and needs == true
end

local function str(value)
  return type(value) == 'string' and value or ''
end

--- The ids of the masks and of their components, in table order: what the server checks before a write.
local function structure(settings)
  local out = {}
  local masks = settings.MaskGroupBasedCorrections
  if type(masks) ~= 'table' then
    return out
  end
  for _, correction in ipairs(masks) do
    if type(correction) == 'table' then
      local components = {}
      if type(correction.CorrectionMasks) == 'table' then
        for _, component in ipairs(correction.CorrectionMasks) do
          if type(component) == 'table' then
            components[#components + 1] = str(component.MaskID)
          end
        end
      end
      out[#out + 1] = { id = str(correction.CorrectionID), components = components }
    end
  end
  return out
end

local function sameStructure(a, b)
  if type(b) ~= 'table' or #a ~= #b then
    return false
  end
  for i, mask in ipairs(a) do
    local other = b[i]
    if type(other) ~= 'table' or str(other.id) ~= mask.id then
      return false
    end
    local components = type(other.components) == 'table' and other.components or {}
    if #components ~= #mask.components then
      return false
    end
    for j, id in ipairs(mask.components) do
      if str(components[j]) ~= id then
        return false
      end
    end
  end
  return true
end

--------------------------------------------------------------------------------
-- Reading

local MAX_READ = 50

local FRAME_KEYS = { 'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle', 'orientation' }

--- Rows with masks, AI status and frame. dimensions + crop let the server convert mask positions
--- (camera frame, uncropped) to the preview.
local function readRows(catalog, photos, withTable)
  local rows = Photos.rows(catalog, photos)
  local raw = catalog:batchGetRawMetadata(photos, { 'dimensions' })
  for i, photo in ipairs(photos) do
    local settings = photo:getDevelopSettings()
    rows[i].dimensions = raw[photo] and raw[photo].dimensions
    local crop = {}
    for _, key in ipairs(FRAME_KEYS) do
      crop[key] = Develop.plain(settings[key])
    end
    rows[i].crop = crop
    rows[i].masks = Develop.maskCount(settings)
    rows[i].available = available(photo)
    rows[i].ai = aiStatus(photo)
    if withTable ~= false then
      rows[i].maskTable = Develop.plain(settings.MaskGroupBasedCorrections)
    end
  end
  return rows
end

--- payload: { ids (≤ 50), table = true }
--- → { photos: [row + masks, available, ai, dimensions, crop, maskTable] }
function commands.mask_read(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_READ then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_READ .. ' photos per call.')
  end
  return { photos = readRows(catalog, photos, payload.table) }
end

--------------------------------------------------------------------------------
-- Writing

local MAX_WRITE = 50
--- AI masks take 1 to 6 s per photo (measured on 15.6): the server keeps AI writes to 5 photos.
local MAX_AI = 5
local SETTLE_SECONDS = 3

--- Lets Lightroom compute the AI masks of `photos` that need it, in one write block (updateAISettings
--- computes before it returns). Returns { [localIdentifier] = { updated, ms } } for the photos it touched.
local function updateAI(catalog, photos, actionName)
  local todo = {}
  for _, photo in ipairs(photos) do
    if needsAI(photo) then
      todo[#todo + 1] = photo
    end
  end
  local out = {}
  if #todo == 0 then
    return out
  end
  Write.run(catalog, actionName, function()
    for _, photo in ipairs(todo) do
      local started = LrDate.currentTime()
      local ok, err = LrTasks.pcall(function() photo:updateAISettings() end)
      out[photo.localIdentifier] = {
        ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5),
        error = (not ok) and tostring(err) or nil,
      }
    end
  end)
  -- A photo can stay locked for a moment after the block: wait for it, up to SETTLE_SECONDS.
  local started = LrDate.currentTime()
  while true do
    local busy = false
    for _, photo in ipairs(todo) do
      if available(photo) == false then
        busy = true
      end
    end
    if not busy or LrDate.currentTime() - started >= SETTLE_SECONDS then
      break
    end
    LrTasks.sleep(0.2)
  end
  for _, photo in ipairs(todo) do
    local entry = out[photo.localIdentifier]
    entry.updated = not needsAI(photo)
  end
  return out
end

--- payload: { items = [{ id, masks = full table, expect = [{ id, components = [MaskID…] }…] }…],
---   historyName, updateAI = boolean, snapshotIds, snapshotName }
--- For each photo: checks that its masks still have the structure in `expect` (the server built `masks` from
--- that state), writes the table in one write block (one named history step per photo), then, with updateAI,
--- lets Lightroom compute the AI masks that have no bitmap yet. Reads back after the blocks.
--- → { photos: [row + mask_read fields + ai = { updated, ms, error }], historyName, snapshots, settled, waitedMs }
function commands.mask_write(payload)
  local catalog = Photos.catalog()
  if type(payload.items) ~= 'table' or #payload.items == 0 then
    ctx.errors.raise('INVALID_PARAMS', 'At least one photo with its masks is required.')
  end
  local limit = payload.updateAI and MAX_AI or MAX_WRITE
  if #payload.items > limit then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. limit .. ' photos per call' .. (payload.updateAI and ' when AI masks are computed.' or '.'))
  end
  local historyName = type(payload.historyName) == 'string' and payload.historyName ~= '' and payload.historyName
    or 'Claude – masks'

  local ids = {}
  for i, entry in ipairs(payload.items) do
    if type(entry) ~= 'table' or type(entry.masks) ~= 'table' or type(entry.expect) ~= 'table' then
      ctx.errors.raise('INVALID_PARAMS', 'Each item needs an id, masks and expect.')
    end
    ids[i] = entry.id
  end
  local photos = Photos.resolve(catalog, ids)
  for i, photo in ipairs(photos) do
    if photo:getRawMetadata('isVideo') then
      ctx.errors.raise('INVALID_PARAMS', 'Photo ' .. tostring(photo.localIdentifier) .. ' is a video: masks do not apply.')
    end
    if not sameStructure(structure(photo:getDevelopSettings()), payload.items[i].expect) then
      ctx.errors.raise('CATALOG_BUSY', 'The masks of photo ' .. tostring(photo.localIdentifier)
        .. ' changed since they were read (edited in Lightroom meanwhile?): nothing was written. Try again.')
    end
  end
  Write.guard(photos)

  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)

  -- Checked again inside the block: a photo whose masks changed in between is skipped, not overwritten.
  local skipped = {}
  Write.run(catalog, historyName, function()
    for i, photo in ipairs(photos) do
      if sameStructure(structure(photo:getDevelopSettings()), payload.items[i].expect) then
        photo:applyDevelopSettings({ MaskGroupBasedCorrections = payload.items[i].masks }, historyName)
      else
        skipped[photo.localIdentifier] = true
      end
    end
  end)

  -- Readback: wait until every written table shows the structure that was sent.
  local wanted = {}
  for i, photo in ipairs(photos) do
    wanted[i] = structure({ MaskGroupBasedCorrections = payload.items[i].masks })
  end
  local started = LrDate.currentTime()
  local settled = false
  while true do
    settled = true
    for i, photo in ipairs(photos) do
      if not skipped[photo.localIdentifier] and not sameStructure(structure(photo:getDevelopSettings()), wanted[i]) then
        settled = false
      end
    end
    if settled or LrDate.currentTime() - started >= SETTLE_SECONDS then
      break
    end
    LrTasks.sleep(0.1)
  end
  local waitedMs = math.floor((LrDate.currentTime() - started) * 1000 + 0.5)

  local ai = {}
  if payload.updateAI then
    local written = {}
    for _, photo in ipairs(photos) do
      if not skipped[photo.localIdentifier] then
        written[#written + 1] = photo
      end
    end
    ai = updateAI(catalog, written, historyName .. ' (AI)')
  end

  local rows = readRows(catalog, photos, true)
  for _, row in ipairs(rows) do
    row.skipped = skipped[row.id] or nil
    row.aiUpdate = ai[row.id]
  end
  return { photos = rows, historyName = historyName, snapshots = snapshots, settled = settled, waitedMs = waitedMs }
end

--- payload: { ids (≤ 5), historyName, snapshotIds, snapshotName } → { photos: [row + mask_read fields + aiUpdate], snapshots }
--- Recomputes the AI masks Lightroom flags as out of date. Photos that need nothing are left alone.
function commands.mask_update_ai(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_AI then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_AI .. ' photos per call.')
  end
  Write.guard(photos)
  local historyName = type(payload.historyName) == 'string' and payload.historyName ~= '' and payload.historyName
    or 'Claude – update AI masks'
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
  local ai = updateAI(catalog, photos, historyName)
  local rows = readRows(catalog, photos, true)
  for _, row in ipairs(rows) do
    row.aiUpdate = ai[row.id]
  end
  return { photos = rows, historyName = historyName, snapshots = snapshots }
end

--------------------------------------------------------------------------------
-- Probe

local CONTROLLER_STEPS = {
  create = LrDevelopController.createNewMask,
  add = LrDevelopController.addToCurrentMask,
  subtract = LrDevelopController.subtractFromCurrentMask,
  intersect = LrDevelopController.intersectWithCurrentMask,
}

local ID_STEPS = {
  selectMask = LrDevelopController.selectMask,
  selectMaskTool = LrDevelopController.selectMaskTool,
  invertMask = LrDevelopController.invertMask,
  duplicateAndInvertMask = LrDevelopController.duplicateAndInvertMask,
  deleteMask = LrDevelopController.deleteMask,
  deleteMaskTool = LrDevelopController.deleteMaskTool,
  toggleInvertMaskTool = LrDevelopController.toggleInvertMaskTool,
}

local function runStep(catalog, photo, step)
  if step.goToMasking then
    return 'goToMasking', call(LrDevelopController.goToMasking)
  end
  if type(step.selectTool) == 'string' then
    return 'selectTool ' .. step.selectTool, call(LrDevelopController.selectTool, step.selectTool)
  end
  for name, fn in pairs(CONTROLLER_STEPS) do
    if type(step[name]) == 'table' then
      return name .. ' ' .. tostring(step[name][1]) .. ' ' .. tostring(step[name][2]), call(fn, step[name][1], step[name][2])
    end
  end
  for name, fn in pairs(ID_STEPS) do
    if step[name] ~= nil then
      return name .. ' ' .. tostring(step[name]), call(fn, step[name])
    end
  end
  if type(step.setValues) == 'table' then
    local out = {}
    for i, pair in ipairs(step.setValues) do
      out[i] = { param = pair[1], value = pair[2], result = call(LrDevelopController.setValue, pair[1], pair[2]) }
    end
    return 'setValues', out
  end
  if type(step.getValues) == 'table' then
    local out = {}
    for i, param in ipairs(step.getValues) do
      out[i] = { param = param, result = call(LrDevelopController.getValue, param) }
    end
    return 'getValues', out
  end
  if type(step.getRanges) == 'table' then
    local out = {}
    for i, param in ipairs(step.getRanges) do
      out[i] = { param = param, result = call(LrDevelopController.getRange, param) }
    end
    return 'getRanges', out
  end
  if step.writeMasks ~= nil then
    local masks = step.writeMasks
    if masks == 'same' then
      masks = photo:getDevelopSettings().MaskGroupBasedCorrections
    end
    Write.run(catalog, 'Claude – mask probe', function()
      photo:applyDevelopSettings({ MaskGroupBasedCorrections = masks }, 'Claude – mask probe')
    end)
    return 'writeMasks', { ok = true }
  end
  if step.updateAISettings then
    Write.run(catalog, 'Claude – mask probe', function()
      photo:updateAISettings()
    end)
    return 'updateAISettings', { ok = true }
  end
  if type(step.sleep) == 'number' then
    LrTasks.sleep(math.min(step.sleep, 10))
    return 'sleep', { ok = true }
  end
  ctx.errors.raise('INVALID_PARAMS', 'Unknown step.')
end

--- Developer command, virtual copies only. payload: { id, steps = [step…], table = true }.
--- Steps: goToMasking | selectTool = tool | create/add/subtract/intersect = {maskType, maskSubtype} | selectMask, selectMaskTool,
--- invertMask, duplicateAndInvertMask, deleteMask, deleteMaskTool, toggleInvertMaskTool = id |
--- setValues = {{param, value}…} | getValues = {param…} | getRanges = {param…} | writeMasks = 'same' | table |
--- updateAISettings = true | sleep = seconds. Each step may set maxWait (s, default 15), noWait, and untilMore
--- (wait until the photo has one more mask: AI masks appear once computed).
--- Returns, after each step: the controller result, the masks seen by the controller and by the settings
--- table, whether the photo is free, and the time waited.
function commands.mask_probe(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  if not photo:getRawMetadata('isVirtualCopy') then
    ctx.errors.raise('INVALID_PARAMS', 'mask_probe only runs on a virtual copy.')
  end
  if type(payload.steps) ~= 'table' or #payload.steps == 0 or #payload.steps > MAX_PROBE_STEPS then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to ' .. MAX_PROBE_STEPS .. ' steps.')
  end
  local withTable = payload.table ~= false
  Develop.ensure(catalog, photo)
  local results = { { step = 'before', state = state(photo, withTable) } }
  for _, step in ipairs(payload.steps) do
    Develop.check(catalog, photo)
    local started = LrDate.currentTime()
    local countBefore = Develop.maskCount(photo:getDevelopSettings())
    local name, result = runStep(catalog, photo, step)
    local waited = 0
    if step.untilMore then
      -- AI masks appear in the settings only once Lightroom has computed them.
      while waited < (step.maxWait or 30) and Develop.maskCount(photo:getDevelopSettings()) <= countBefore do
        LrTasks.sleep(0.25)
        waited = waited + 0.25
      end
    end
    if not step.noWait then
      waited = waited + waitMasks(photo, step.maxWait or 15, step.stableFor or 1)
    end
    results[#results + 1] = {
      step = name,
      result = result,
      waitedMs = math.floor(waited * 1000),
      elapsedMs = math.floor((LrDate.currentTime() - started) * 1000),
      state = state(photo, withTable),
    }
  end
  return { results = results }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
--- A mask write that makes Lightroom compute AI masks goes with the other heavy computations (Denoise, removals):
--- one at a time. Whether two of them may overlap was not measured.
commands._lanes = {
  mask_read = 'read',
  mask_write = function(payload) return payload.updateAI and 'ui' or 'write' end,
  mask_update_ai = 'ui',
}

return commands
