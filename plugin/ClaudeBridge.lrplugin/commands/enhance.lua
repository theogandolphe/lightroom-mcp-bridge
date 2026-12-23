--[[
  Business commands: Enhance (Detail > Denoise).

  - enhance_state: what the Enhance checkboxes of a photo say.
  - denoise: applies AI Denoise at an amount, changes the amount of a denoised photo, or removes it.
  - enhance: turns Raw Details or Super Resolution on or off (both stored in the photo, see below).

  Facts checked on Lightroom Classic 15.6:
    * LrDevelopController.setEnhance('denoise', true, amount) computes before it returns: about 3 minutes for a
      33 MP raw on the development machine; the window title shows the progress. Nothing is written next to the raw file.
    * changeDenoiseAmount and setEnhance('denoise', false) answer at once.
    * Each of the three marks the photo's AI masks as out of date: they are recomputed here, so that the next
      render does not open Lightroom's "update AI settings" dialog.
    * Right after the photo is selected, getEnhancePanelState().denoiseEnabled is still false on a raw file and
      setEnhance is refused ("toggleEnhance: denoise - …"): the command waits for it, up to 6 s.
    * A photo denoised once keeps the computed result: turning Denoise on again later is immediate.
]]

local ctx = ...
local LrDevelopController = ctx.import 'LrDevelopController'
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local function panelState()
  if not LrDevelopController.getEnhancePanelState then
    ctx.errors.raise('UNSUPPORTED', 'This Lightroom version has no Enhance panel in the SDK (needs 14.5 or later).')
  end
  local ok, state = LrTasks.pcall(LrDevelopController.getEnhancePanelState)
  if not ok or type(state) ~= 'table' then
    ctx.errors.raise('LR_ERROR', 'Lightroom did not report the Enhance state: ' .. tostring(state))
  end
  return {
    denoise = state.denoiseState == true,
    amount = type(state.denoiseAmount) == 'number' and state.denoiseAmount or nil,
    rawDetails = state.rawDetailsState == true,
    superResolution = state.superResState == true,
    needsUpdate = state.enhanceNeedsUpdate == true,
    info = type(state.denoiseInfoText) == 'string' and state.denoiseInfoText or nil,
  }
end

--- payload: { id } → { photo = row, enhance = { denoise, amount, rawDetails, superResolution, needsUpdate, info } }
function commands.enhance_state(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  Develop.ensure(catalog, photo)
  return { photo = Photos.rows(catalog, { photo })[1], enhance = panelState() }
end

--- payload: { id, amount = 1…100, remove = bool, snapshotIds, snapshotName }
--- → { photo = row, before = state, enhance = state, action = 'applied'|'amount'|'removed'|'none', ms, ai }
function commands.denoise(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  Write.guard({ photo })
  if not LrDevelopController.setEnhance then
    ctx.errors.raise('UNSUPPORTED', 'This Lightroom version cannot apply Denoise through the SDK (needs 15.3 or later).')
  end
  local remove = payload.remove == true
  local amount = tonumber(payload.amount) or 50
  if amount < 1 or amount > 100 then
    ctx.errors.raise('INVALID_PARAMS', 'amount goes from 1 to 100.')
  end
  amount = math.floor(amount + 0.5)

  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
  Develop.ensure(catalog, photo)
  -- The Enhance panel needs a moment after the photo is selected: until then setEnhance is refused.
  local function enabled()
    local ok, state = LrTasks.pcall(LrDevelopController.getEnhancePanelState)
    return ok and type(state) == 'table' and (state.denoiseEnabled == true or state.denoiseState == true)
  end
  if not Photos.waitFor(enabled, 6) then
    ctx.log.warn('Denoise: the Enhance panel does not offer Denoise for photo %s after 6 s, trying anyway', tostring(photo.localIdentifier))
  end
  local before = panelState()
  local action = 'none'
  local started = LrDate.currentTime()
  local ok, err = true, nil
  Develop.check(catalog, photo)
  if remove then
    if before.denoise then
      ok, err = LrTasks.pcall(LrDevelopController.setEnhance, 'denoise', false)
      action = 'removed'
    end
  elseif before.denoise then
    if before.amount ~= amount then
      ok, err = LrTasks.pcall(LrDevelopController.changeDenoiseAmount, amount)
      action = 'amount'
    end
  else
    ok, err = LrTasks.pcall(LrDevelopController.setEnhance, 'denoise', true, amount)
    action = 'applied'
  end
  if not ok then
    ctx.errors.raise('LR_ERROR', 'Lightroom refused the Denoise change (' .. tostring(err)
      .. '). Denoise needs a raw file; if this is one, try again in a moment.')
  end
  local wanted = not remove
  local state = panelState()
  if action ~= 'none' then
    Photos.waitFor(function()
      state = panelState()
      return state.denoise == wanted and (remove or state.amount == amount)
    end, 5)
  end
  local ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5)
  if state.denoise ~= wanted then
    ctx.errors.raise('LR_ERROR', 'Lightroom did not ' .. (remove and 'remove' or 'apply') .. ' Denoise on this photo'
      .. (state.info and (' (' .. state.info .. ')') or '') .. '. Denoise needs a raw file.')
  end
  local ai = action ~= 'none' and Write.refreshAI(catalog, photo) or nil
  return {
    photo = Photos.rows(catalog, { photo })[1],
    before = before,
    enhance = state,
    action = action,
    ms = ms,
    ai = ai,
    snapshots = snapshots,
  }
end

--- Raw Details and Super Resolution (checked on Lightroom Classic 16.0.1): both are stored
--- in the photo (FilterList, Name "Enhance"); no DNG is written and no photo is added. Super Resolution doubles the
--- photo's pixel size; it took 18 s on a 33 MP raw the first time, switching it off and on again is immediate.
local KINDS = {
  rawDetails = { state = 'rawDetails', raw = 'rawDetailsState', enabled = 'rawDetailsEnabled', label = 'Raw Details' },
  superRes = { state = 'superResolution', raw = 'superResState', enabled = 'superResEnabled', label = 'Super Resolution' },
}

local function croppedSize(photo)
  local ok, size = LrTasks.pcall(function() return photo:getRawMetadata('croppedDimensions') end)
  if ok and type(size) == 'table' and size.width then
    return { width = math.floor(size.width + 0.5), height = math.floor(size.height + 0.5) }
  end
  return nil
end

--- payload: { id, kind = 'rawDetails'|'superRes', remove = bool, snapshotIds, snapshotName }
--- → { photo = row, kind, before = state, enhance = state, action = 'applied'|'removed'|'none', ms, ai, sizeBefore, size }
function commands.enhance(payload)
  local kind = KINDS[payload.kind]
  if not kind then
    ctx.errors.raise('INVALID_PARAMS', 'kind is rawDetails or superRes.')
  end
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  Write.guard({ photo })
  if not LrDevelopController.setEnhance then
    ctx.errors.raise('UNSUPPORTED', 'This Lightroom version cannot apply ' .. kind.label .. ' through the SDK (needs 15.3 or later).')
  end
  local remove = payload.remove == true
  local snapshots = Write.snapshotsFor(catalog, payload, Photos.resolve)
  Develop.ensure(catalog, photo)
  local function offered()
    local ok, state = LrTasks.pcall(LrDevelopController.getEnhancePanelState)
    return ok and type(state) == 'table' and (state[kind.enabled] == true or state[kind.raw] == true)
  end
  Photos.waitFor(offered, 6)
  local before = panelState()
  local sizeBefore = croppedSize(photo)
  local wanted = not remove
  local action = 'none'
  local started = LrDate.currentTime()
  Develop.check(catalog, photo)
  if before[kind.state] ~= wanted then
    local ok, err = LrTasks.pcall(LrDevelopController.setEnhance, payload.kind, wanted)
    if not ok then
      ctx.errors.raise('LR_ERROR', 'Lightroom refused ' .. kind.label .. ' on this photo (' .. tostring(err)
        .. '). It needs a raw file' .. (kind.state == 'rawDetails' and ', and Super Resolution or Denoise already include it' or '') .. '.')
    end
    action = remove and 'removed' or 'applied'
  end
  local state = panelState()
  if action ~= 'none' then
    Photos.waitFor(function()
      state = panelState()
      return state[kind.state] == wanted
    end, 5)
  end
  local ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5)
  if state[kind.state] ~= wanted then
    ctx.errors.raise('LR_ERROR', 'Lightroom did not ' .. (remove and 'remove ' or 'apply ') .. kind.label
      .. ' on this photo. It needs a raw file.')
  end
  local ai = action ~= 'none' and Write.refreshAI(catalog, photo) or nil
  return {
    photo = Photos.rows(catalog, { photo })[1],
    kind = payload.kind,
    before = before,
    enhance = state,
    action = action,
    ms = ms,
    ai = ai,
    sizeBefore = sizeBefore,
    size = croppedSize(photo),
    snapshots = snapshots,
  }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  enhance_state = 'ui', denoise = 'ui', enhance = 'ui',
}

return commands
