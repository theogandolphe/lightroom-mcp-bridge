--[[
  Business commands: the automatic removals of the Remove panel.

  - remove_people: detects the distracting people of a photo (Remove > Distracting People) and, unless `detectOnly`,
    removes them: content-aware fill from the photo itself, or Generative AI when `generative` is true (the call
    sets "Use Generative AI" for itself either way).
  - remove_reflections: Remove > Reflections: turns reflection removal on (amount, quality), changes it, or turns it
    off.

  Facts checked on Lightroom Classic 15.6:
    * The Remove panel preferences (spot type, "Use Generative AI") are Lightroom-wide. They are read first and put
      back at the end, whatever happens. goToRemove(spotType, feature) also sets the spot type it is given, so the
      saved type is passed to it.
    * detectDistractingPeople() returns at once; countAllSpots('distractingPeopleRemoval') grows within ~8 s.
    * applyRemovalOnDetectedDistractingPeople stores a FilterList filter (FilterID 4), not RetouchAreas; the render
      follows later. A second call answers "Detected distracting people are already removed."
    * Reflections: the panel is enabled ~20 s after goToRemove and a toggle sent before that is ignored. Stored as a
      FilterList filter (FilterID 3) whose BlendParams are amount / 100.
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local PEOPLE_FILTER = 4
local REFLECTION_FILTER = 3
--- Longest wait for the first detected person, then how long the count must stay the same.
local DETECT_SECONDS = 25
local STABLE_SECONDS = 3
--- Longest wait for a removal Lightroom computes (the server stops waiting earlier and says so).
local COMPUTE_SECONDS = 300
--- Longest wait for the Reflections panel to become usable after goToRemove.
local PANEL_SECONDS = 45
--- Longest wait for the photo's settings to take a change made in the Reflections panel.
local STORE_SECONDS = 15
--- Spot conversion: attempts per spot, then the longest wait for Lightroom to store the computed fill.
local CONVERT_TRIES = 4
local SPOT_SECONDS = 90
local QUALITIES ={ preview = true, standard = true, best = true }

local function need(name, version)
  if type(LrDevelopController[name]) ~= 'function' then
    ctx.errors.raise('UNSUPPORTED', 'This Lightroom version has no LrDevelopController.' .. name
      .. ' (needs Lightroom Classic ' .. version .. ' or later).')
  end
end

local function elapsedMs(started)
  return math.floor((LrDate.currentTime() - started) * 1000 + 0.5)
end

--- The Remove panel preferences the commands change.
local function savePrefs()
  local ok, prefs = LrTasks.pcall(LrDevelopController.getRemovePanelPreferences)
  if not ok or type(prefs) ~= 'table' then
    ctx.errors.raise('LR_ERROR', 'Lightroom did not report the Remove panel preferences: ' .. tostring(prefs))
  end
  return { newSpotType = prefs.newSpotType, useGenerativeAI = prefs.useGenerativeAI }
end

--- Puts the saved preferences back; true when Lightroom reports them as they were.
local function restorePrefs(saved)
  local wanted = {}
  if saved.newSpotType ~= nil then
    wanted.newSpotType = saved.newSpotType
  end
  if saved.useGenerativeAI ~= nil then
    wanted.useGenerativeAI = saved.useGenerativeAI
  end
  local ok, err = LrTasks.pcall(LrDevelopController.setRemovePanelPreferences, wanted)
  if not ok then
    ctx.log.warn('Remove panel preferences not restored: %s', tostring(err))
  end
  local okRead, now = LrTasks.pcall(LrDevelopController.getRemovePanelPreferences)
  return okRead and type(now) == 'table' and now.newSpotType == saved.newSpotType
    and now.useGenerativeAI == saved.useGenerativeAI
end

--- Leaves the Remove tool (back to the plain Develop view).
local function leaveTool()
  LrTasks.pcall(LrDevelopController.selectTool, 'loupe')
end

--- The FilterList filter `filterId` of the photo, summed up (nil when absent): its name and the areas it covers in
--- sensor pixels, with the default crop area they are measured in.
local function filterSummary(photo, filterId)
  local ok, settings = LrTasks.pcall(function() return photo:getDevelopSettings() end)
  if not ok or type(settings) ~= 'table' then
    return nil
  end
  local list = settings.FilterList
  if type(list) ~= 'table' or type(list.Filters) ~= 'table' then
    return nil
  end
  for _, filter in ipairs(list.Filters) do
    if type(filter) == 'table' and filter.FilterID == filterId then
      local areas = {}
      for _, image in ipairs(type(filter.Images) == 'table' and filter.Images or {}) do
        if type(image) == 'table' then
          areas[#areas + 1] = {
            left = image.ReferenceImageAreaLeft,
            top = image.ReferenceImageAreaTop,
            right = image.ReferenceImageAreaRight,
            bottom = image.ReferenceImageAreaBottom,
            blend = type(image.BlendParams) == 'table' and image.BlendParams[1] or nil,
          }
        end
      end
      return {
        name = filter.Name,
        areas = areas,
        crop = {
          left = filter.SrcDefaultCropAreaLeft,
          top = filter.SrcDefaultCropAreaTop,
          right = filter.SrcDefaultCropAreaRight,
          bottom = filter.SrcDefaultCropAreaBottom,
        },
      }
    end
  end
  return nil
end

--- The stored strength of the reflection removal: BlendParams "n/d" of the filter (0.6 for amount 60), or nil.
local function storedBlend(photo)
  local filter = filterSummary(photo, REFLECTION_FILTER)
  local blend = filter and filter.areas[1] and filter.areas[1].blend
  if type(blend) ~= 'string' then
    return nil
  end
  local n, d = blend:match('^(%-?%d+)/(%d+)$')
  if not n or tonumber(d) == 0 then
    return nil
  end
  return tonumber(n) / tonumber(d)
end

--- The first ReferencePoint ("x y", camera-frame fractions) found in a detected spot.
local function referencePoint(value, depth)
  if type(value) ~= 'table' or depth > 4 then
    return nil
  end
  if type(value.ReferencePoint) == 'string' then
    local x, y = value.ReferencePoint:match('^%s*([%d%.%-]+)%s+([%d%.%-]+)')
    if x then
      return { tonumber(x), tonumber(y) }
    end
  end
  for _, child in pairs(value) do
    local found = referencePoint(child, depth + 1)
    if found then
      return found
    end
  end
  return nil
end

local function countPeople()
  local ok, count = LrTasks.pcall(LrDevelopController.countAllSpots, 'distractingPeopleRemoval')
  return ok and tonumber(count) or 0
end

--- Waits until detection has found people and their count is steady, or DETECT_SECONDS pass without any.
local function waitForDetection()
  local started = LrDate.currentTime()
  local last, since = 0, LrDate.currentTime()
  while LrDate.currentTime() - started < DETECT_SECONDS do
    local count = countPeople()
    if count ~= last then
      last, since = count, LrDate.currentTime()
    elseif count > 0 and LrDate.currentTime() - since >= STABLE_SECONDS then
      break
    end
    LrTasks.sleep(0.25)
  end
  return last, elapsedMs(started)
end

local function detectedPeople()
  local ok, spots = LrTasks.pcall(LrDevelopController.getAllSpots, 'distractingPeopleRemoval')
  local people = {}
  if ok and type(spots) == 'table' then
    for _, spot in ipairs(spots) do
      people[#people + 1] = { at = referencePoint(spot, 0) }
    end
  end
  return people
end

--- payload: { id, detectOnly = bool, generative = bool, snapshotIds, snapshotName }
--- → { photo, found, people = [{ at = {x, y} }], applied, generative, callback, detectMs, applyMs, filter, ai, prefsRestored,
---     snapshots }
function commands.remove_people(payload)
  need('goToRemove', '14.1')
  need('setRemovePanelPreferences', '14.1')
  need('detectDistractingPeople', '14.5')
  need('applyRemovalOnDetectedDistractingPeople', '14.5')
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  local detectOnly = payload.detectOnly == true
  local generative = payload.generative == true
  local already = filterSummary(photo, PEOPLE_FILTER)
  if already and not detectOnly then
    ctx.errors.raise('INVALID_PARAMS', 'Distracting people were already removed on this photo (Remove panel). '
      .. 'To start again, undo that step in Lightroom (Edit > Undo) first.')
  end
  if not detectOnly then
    Write.guard({ photo })
  end
  Develop.ensure(catalog, photo)
  local saved = savePrefs()
  local snapshots
  local ok, result = LrTasks.pcall(function()
    -- The call decides: content-aware fill from the photo itself (default) or Generative AI (asked for).
    LrDevelopController.setRemovePanelPreferences({ useGenerativeAI = generative })
    Develop.check(catalog, photo)
    LrDevelopController.goToRemove(saved.newSpotType, 'distractingPeopleRemoval')
    Photos.waitFor(function()
      local okTool, tool = LrTasks.pcall(LrDevelopController.getSelectedTool)
      return okTool and tool == 'dust'
    end, 5)
    Develop.check(catalog, photo)
    LrDevelopController.detectDistractingPeople()
    local found, detectMs = waitForDetection()
    local out = { found = found, people = detectedPeople(), detectMs = detectMs, applied = false, generative = generative,
      alreadyRemoved = already ~= nil }
    if detectOnly or found == 0 then
      return out
    end
    snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
    local done = false
    local started = LrDate.currentTime()
    Develop.check(catalog, photo)
    LrDevelopController.applyRemovalOnDetectedDistractingPeople(function() done = true end)
    Photos.waitFor(function() return done end, COMPUTE_SECONDS)
    Photos.waitFor(function() return filterSummary(photo, PEOPLE_FILTER) ~= nil end, 10)
    out.applied = true
    out.callback = done
    out.applyMs = elapsedMs(started)
    out.filter = filterSummary(photo, PEOPLE_FILTER)
    return out
  end)
  local restored = restorePrefs(saved)
  leaveTool()
  if not ok then
    error(result, 0)
  end
  if result.applied then
    result.ai = Write.refreshAI(catalog, photo, 'Claude – update AI settings')
  end
  result.prefsRestored = restored
  result.snapshots = snapshots
  result.photo = Photos.rows(catalog, { photo })[1]
  return result
end

--- The stored spot `index` of the photo (RetouchAreas), or nil.
local function storedSpot(photo, index)
  local ok, settings = LrTasks.pcall(function() return photo:getDevelopSettings() end)
  local areas = ok and type(settings) == 'table' and settings.RetouchAreas
  return type(areas) == 'table' and areas[index] or nil
end

--- payload: { id, first (1-based index of the first spot to convert), count, generative = bool }
--- Turns spots the server wrote as heal spots into Content-Aware Remove spots (Lightroom computes the fill from the
--- photo) or Generative Remove spots (Adobe Firefly, online): select each in the Remove tool, setSelectedSpotType.
--- → { photo, spots = [{ index, type, fill, variations, ok }], ms, prefsRestored }
function commands.convert_spots(payload)
  need('goToRemove', '14.1')
  need('setSelectedSpotIndex', '14.1')
  need('setSelectedSpotType', '14.1')
  local first = math.floor(tonumber(payload.first) or 0)
  local count = math.floor(tonumber(payload.count) or 0)
  if first < 1 or count < 1 or count > 20 then
    ctx.errors.raise('INVALID_PARAMS', 'first must be 1 or more and count 1 to 20.')
  end
  local generative = payload.generative == true
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  Write.guard({ photo })
  Develop.ensure(catalog, photo)
  local saved = savePrefs()
  local started = LrDate.currentTime()
  local ok, result = LrTasks.pcall(function()
    Develop.check(catalog, photo)
    LrDevelopController.goToRemove(saved.newSpotType, 'manualRemove')
    Photos.waitFor(function()
      local okTool, tool = LrTasks.pcall(LrDevelopController.getSelectedTool)
      return okTool and tool == 'dust'
    end, 5)
    local spots = {}
    for index = first, first + count - 1 do
      Develop.check(catalog, photo)
      local entry = { index = index, ok = false }
      local okSelect, selected, message = LrTasks.pcall(LrDevelopController.setSelectedSpotIndex, index)
      if not okSelect or selected == false then
        entry.error = 'Lightroom could not select the spot: ' .. tostring(message or selected)
      else
        -- A type sent too soon after opening the tool or selecting is ignored (observed on 15.6): check it took,
        -- send it again otherwise.
        for _ = 1, CONVERT_TRIES do
          LrTasks.sleep(1)
          LrDevelopController.setSelectedSpotType('heal_patchmatch', generative)
          local took = Photos.waitFor(function()
            local okType, kind, usesAI = LrTasks.pcall(LrDevelopController.getSelectedSpotType)
            return okType and kind == 'heal_patchmatch' and (usesAI == true) == generative
          end, 3)
          if took then
            break
          end
        end
        -- Lightroom computes the fill (its pm_* data) and stores it in the spot.
        Photos.waitFor(function()
          local spot = storedSpot(photo, index)
          return spot ~= nil and spot.SpotType == 'heal_patchmatch' and spot.pm_patch ~= nil
            and ((spot.fill_method == 'firefly') == generative)
        end, SPOT_SECONDS)
        local spot = storedSpot(photo, index) or {}
        entry.type = spot.SpotType
        entry.fill = spot.fill_method
        entry.variations = type(spot.pm_patch_variations) == 'table' and #spot.pm_patch_variations or 0
        entry.ok = spot.SpotType == 'heal_patchmatch' and spot.pm_patch ~= nil
      end
      spots[#spots + 1] = entry
    end
    return { spots = spots }
  end)
  local restored = restorePrefs(saved)
  leaveTool()
  if not ok then
    error(result, 0)
  end
  result.ms = elapsedMs(started)
  result.prefsRestored = restored
  result.photo = Photos.rows(catalog, { photo })[1]
  return result
end

local function reflectionState()
  local ok, state = LrTasks.pcall(LrDevelopController.getReflectionRemovalPanelState)
  if not ok or type(state) ~= 'table' then
    return {}
  end
  return {
    on = state.checkboxState == true,
    amount = tonumber(state.amount),
    quality = state.quality,
    enabled = state.enabled == true,
    supported = state.isSupported,
  }
end

--- payload: { id, amount = -100…100, quality = 'preview'|'standard'|'best', remove = bool, snapshotIds, snapshotName }
--- → { photo, before, state, action = 'applied'|'amount'|'quality'|'amount and quality'|'removed'|'none', callback, ms,
---     filter, ai (AI update after the change), prefsRestored, snapshots }
function commands.remove_reflections(payload)
  need('goToRemove', '14.1')
  need('getReflectionRemovalPanelState', '14.5')
  need('toggleReflectionRemoval', '14.5')
  local remove = payload.remove == true
  local amount = tonumber(payload.amount) or 100
  if amount < -100 or amount > 100 then
    ctx.errors.raise('INVALID_PARAMS', 'amount goes from -100 to 100.')
  end
  amount = math.floor(amount + 0.5)
  local quality = payload.quality or 'standard'
  if not QUALITIES[quality] then
    ctx.errors.raise('INVALID_PARAMS', 'quality is preview, standard or best.')
  end
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  Write.guard({ photo })
  Develop.ensure(catalog, photo)
  local saved = savePrefs()
  local snapshots
  local ok, result = LrTasks.pcall(function()
    Develop.check(catalog, photo)
    LrDevelopController.goToRemove(saved.newSpotType, 'reflectionRemoval')
    local state = reflectionState()
    local panelStarted = LrDate.currentTime()
    local ready = Photos.waitFor(function()
      state = reflectionState()
      return state.enabled or state.supported == false
    end, PANEL_SECONDS)
    if state.supported == false then
      ctx.errors.raise('UNSUPPORTED', 'Lightroom does not offer reflection removal on this photo (Remove > Reflections is greyed out).')
    end
    if not ready then
      ctx.errors.raise('LR_ERROR', 'The Reflections panel did not become available after ' .. PANEL_SECONDS .. ' s.')
    end
    local before = state
    local action = 'none'
    local done = false
    local withCallback = false
    local function finished() done = true end
    local started = LrDate.currentTime()
    if remove then
      if before.on then
        snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
        Develop.check(catalog, photo)
        LrDevelopController.toggleReflectionRemoval(nil, nil, finished)
        action, withCallback = 'removed', true
      end
    elseif not before.on then
      snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
      Develop.check(catalog, photo)
      LrDevelopController.toggleReflectionRemoval(amount, quality, finished)
      action, withCallback = 'applied', true
    else
      local amountChanges = before.amount ~= amount
      local qualityChanges = before.quality ~= quality
      if amountChanges or qualityChanges then
        snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
      end
      if amountChanges then
        need('changeReflectionRemovalAmount', '14.5')
        Develop.check(catalog, photo)
        LrDevelopController.changeReflectionRemovalAmount(amount)
        action = 'amount'
      end
      if qualityChanges then
        need('changeReflectionRemovalQuality', '14.5')
        Develop.check(catalog, photo)
        LrDevelopController.changeReflectionRemovalQuality(quality, finished)
        action = amountChanges and 'amount and quality' or 'quality'
        withCallback = true
      end
    end
    if action ~= 'none' then
      Photos.waitFor(function()
        state = reflectionState()
        local settled = state.on == (not remove) and (remove or (state.amount == amount and state.quality == quality))
        return settled and (done or not withCallback)
      end, COMPUTE_SECONDS)
      -- The panel shows a new amount at once; the photo's settings take it 1 to 3 s later, and leaving the
      -- Remove tool before that drops it (observed on 15.6). Wait for the stored filter to follow.
      Photos.waitFor(function()
        if remove then
          return filterSummary(photo, REFLECTION_FILTER) == nil
        end
        local stored = storedBlend(photo)
        return stored ~= nil and math.abs(math.abs(stored) - math.abs(amount) / 100) < 0.01
      end, STORE_SECONDS)
    end
    return {
      before = before,
      state = state,
      action = action,
      callback = withCallback and done or nil,
      panelMs = math.floor((started - panelStarted) * 1000 + 0.5),
      ms = elapsedMs(started),
      filter = filterSummary(photo, REFLECTION_FILTER),
    }
  end)
  local restored = restorePrefs(saved)
  leaveTool()
  if not ok then
    error(result, 0)
  end
  -- Reflection removal marks the photo for an AI update (observed on 15.6): until it runs, exports are refused.
  if result.action ~= 'none' then
    result.ai = Write.refreshAI(catalog, photo, 'Claude – update AI settings')
  end
  result.prefsRestored = restored
  result.snapshots = snapshots
  result.photo = Photos.rows(catalog, { photo })[1]
  return result
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  remove_people = 'ui', convert_spots = 'ui', remove_reflections = 'ui',
}

return commands
