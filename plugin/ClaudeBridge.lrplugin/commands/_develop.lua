--[[
  Helpers for the Develop commands.

  - Develop.ensure(catalog, photo): makes `photo` the active photo of the Develop module.
    LrDevelopController only works there, on the active photo.
  - Develop.plain(value): turns a develop settings value into something the JSON encoder accepts.

  Loaded with ctx.use('_develop').
]]

local ctx = ...
local LrApplicationView = ctx.import 'LrApplicationView'
local LrDevelopController = ctx.import 'LrDevelopController'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')

local Develop = {}

local function isTarget(catalog, photo)
  local target = catalog:getTargetPhoto()
  return target ~= nil and target.localIdentifier == photo.localIdentifier
end

local function inDevelop()
  return LrApplicationView.getCurrentModuleName() == 'develop'
end

--- True when the Develop controller shows the settings of `photo` (compared on a few sliders).
local function controllerShows(photo)
  local settings = photo:getDevelopSettings()
  for controllerName, key in pairs { Exposure = 'Exposure2012', Contrast = 'Contrast2012', Shadows = 'Shadows2012' } do
    local ok, value = LrTasks.pcall(LrDevelopController.getValue, controllerName)
    local wanted = settings[key]
    if not ok or type(value) ~= 'number' or type(wanted) ~= 'number' or math.abs(value - wanted) > 0.011 then
      return false
    end
  end
  return true
end

--- Makes `photo` the active photo of the Develop module. Raises NOT_DEVELOP when Lightroom refuses.
--- Returns { switchedModule, selected, sourceChanged }.
function Develop.ensure(catalog, photo)
  local report = { switchedModule = false, selected = false, sourceChanged = false }
  if not isTarget(catalog, photo) then
    report.sourceChanged = Photos.select(catalog, { photo })
    report.selected = true
  end
  if not inDevelop() then
    LrApplicationView.switchToModule('develop')
    report.switchedModule = true
    if not Photos.waitFor(inDevelop, 5) then
      ctx.errors.raise('NOT_DEVELOP', 'Lightroom did not switch to the Develop module.')
    end
  end
  if not isTarget(catalog, photo) then
    ctx.errors.raise('NOT_DEVELOP', 'The photo is not the active photo of the Develop module.')
  end
  if report.switchedModule or report.selected then
    -- The module needs a moment to load the photo; the sliders tell when it is there.
    if not Photos.waitFor(function() return controllerShows(photo) end, 3) then
      ctx.log.warn('Develop: sliders do not match photo %s after 3 s, continuing', tostring(photo.localIdentifier))
    end
  end
  return report
end

--- Checks again, right before a controller call, that Lightroom still shows `photo` in Develop.
function Develop.check(catalog, photo)
  if not inDevelop() or not isTarget(catalog, photo) then
    ctx.errors.raise('NOT_DEVELOP',
      'Lightroom left the Develop module or changed photo during the operation. Do not touch Lightroom while an edit runs, then try again.')
  end
end

local function isArray(value)
  local count = 0
  for key in pairs(value) do
    if type(key) ~= 'number' then
      return false
    end
    count = count + 1
  end
  for i = 1, count do
    if value[i] == nil then
      return false
    end
  end
  return true
end

--- Copy of `value` that the JSON encoder accepts (settings tables mix key types and hold odd numbers).
function Develop.plain(value, depth)
  depth = depth or 0
  local kind = type(value)
  if kind == 'number' then
    if value ~= value or value == math.huge or value == -math.huge then
      return nil
    end
    return value
  elseif kind == 'string' or kind == 'boolean' then
    return value
  elseif kind == 'table' then
    if depth >= 8 then
      return '(nested table)'
    end
    local out = {}
    if isArray(value) then
      for i, item in ipairs(value) do
        local plain = Develop.plain(item, depth + 1)
        out[i] = plain == nil and false or plain
      end
    else
      for key, item in pairs(value) do
        out[tostring(key)] = Develop.plain(item, depth + 1)
      end
    end
    return out
  end
  return nil
end

--- Number of masks in a develop settings table.
function Develop.maskCount(settings)
  local masks = settings.MaskGroupBasedCorrections
  if type(masks) ~= 'table' then
    return 0
  end
  local count = 0
  for _ in pairs(masks) do
    count = count + 1
  end
  return count
end

return Develop
