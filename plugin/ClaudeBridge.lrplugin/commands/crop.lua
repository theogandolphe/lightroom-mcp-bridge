--[[
  Crop: what the server needs to compute a crop, and a developer probe that drives Lightroom's own crop
  tools to learn how a crop is stored (frame, angle, orientation). The crop itself is written by
  apply_settings with values computed by the server.
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_INFO = 50

--- Settings that describe the crop and the frame it is expressed in.
local CROP_KEYS = {
  'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle', 'HasCrop', 'CropConstrainToWarp',
  'CropConstrainAspectRatio', 'CropUnit', 'CropWidth', 'CropHeight', 'orientation',
  'PerspectiveRotate', 'PerspectiveScale', 'PerspectiveHorizontal', 'PerspectiveVertical', 'PerspectiveAspect',
  'PerspectiveX', 'PerspectiveY', 'PerspectiveUpright', 'UprightVersion',
}

local function cropValues(settings)
  local out = {}
  for _, key in ipairs(CROP_KEYS) do
    out[key] = Develop.plain(settings[key])
  end
  return out
end

local function infoRows(catalog, photos)
  local rows = Photos.rows(catalog, photos)
  local raw = catalog:batchGetRawMetadata(photos, { 'dimensions', 'croppedDimensions', 'aspectRatio', 'isCropped' })
  for i, photo in ipairs(photos) do
    local meta = raw[photo] or {}
    rows[i].dimensions = meta.dimensions
    rows[i].croppedDimensions = meta.croppedDimensions
    rows[i].aspectRatio = meta.aspectRatio
    rows[i].isCropped = meta.isCropped
    rows[i].crop = cropValues(photo:getDevelopSettings())
  end
  return rows
end

--- payload: { ids (≤ 50) } → { photos: [row + dimensions, croppedDimensions, aspectRatio, isCropped, crop] }
function commands.crop_info(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_INFO then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_INFO .. ' photos per call.')
  end
  return { photos = infoRows(catalog, photos) }
end

local function sameCrop(a, b)
  for _, key in ipairs({ 'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle' }) do
    local x, y = a[key], b[key]
    if type(x) == 'number' and type(y) == 'number' then
      if math.abs(x - y) > 0.000001 then
        return false
      end
    elseif x ~= y then
      return false
    end
  end
  return true
end

--- Waits until the crop has stayed the same for 0.75 s (at least 1 s, at most 5 s).
local function waitCrop(photo)
  local last = photo:getDevelopSettings()
  local elapsed, stable = 0, 0
  while elapsed < 5 do
    LrTasks.sleep(0.25)
    elapsed = elapsed + 0.25
    local now = photo:getDevelopSettings()
    if sameCrop(now, last) then
      stable = stable + 0.25
    else
      stable = 0
    end
    last = now
    if elapsed >= 1 and stable >= 0.75 then
      break
    end
  end
  return last, elapsed
end

--- Developer command, virtual copies only. payload: { id, steps = [step…] } where a step is one of
---   { resetCrop = true }                    LrDevelopController.resetCrop()
---   { straightenAngle = n }                 LrDevelopController.setValue('straightenAngle', n)
---   { aspect = { w = 4, h = 5 } | 'original' }  photo:quickDevelopCropAspect(aspect) in a write block
---   { settings = { CropLeft = … } }         photo:applyDevelopSettings(settings) in a write block
--- Returns the crop values, dimensions and timing after each step.
function commands.crop_probe(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  if not photo:getRawMetadata('isVirtualCopy') then
    ctx.errors.raise('INVALID_PARAMS', 'crop_probe only runs on a virtual copy.')
  end
  if type(payload.steps) ~= 'table' or #payload.steps == 0 or #payload.steps > 10 then
    ctx.errors.raise('INVALID_PARAMS', 'Give 1 to 10 steps.')
  end
  Develop.ensure(catalog, photo)
  local results = { { step = 'before', info = infoRows(catalog, { photo })[1] } }
  for _, step in ipairs(payload.steps) do
    Develop.check(catalog, photo)
    local name
    if step.resetCrop then
      name = 'resetCrop'
      LrDevelopController.resetCrop()
    elseif type(step.straightenAngle) == 'number' then
      name = 'straightenAngle ' .. step.straightenAngle
      LrDevelopController.setValue('straightenAngle', step.straightenAngle)
    elseif step.aspect ~= nil then
      name = 'aspect'
      Write.run(catalog, 'Claude – crop probe', function()
        photo:quickDevelopCropAspect(step.aspect)
      end)
    elseif type(step.settings) == 'table' then
      name = 'settings'
      Write.run(catalog, 'Claude – crop probe', function()
        photo:applyDevelopSettings(step.settings, 'Claude – crop probe')
      end)
    else
      ctx.errors.raise('INVALID_PARAMS', 'Unknown step.')
    end
    local _, seconds = waitCrop(photo)
    local info = infoRows(catalog, { photo })[1]
    results[#results + 1] = { step = name, info = info, waitedMs = math.floor(seconds * 1000) }
  end
  return { results = results }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  crop_info = 'read',
}

return commands
