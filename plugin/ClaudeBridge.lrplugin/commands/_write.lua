--[[
  Shared write path for the editing commands.

  - Write.run(catalog, actionName, fn): one catalog write block = one entry in Edit > Undo.
  - Write.snapshot(catalog, photos, name, tagCopies): Develop snapshot of the current state (safety net).
  - Write.applySettings(catalog, items, options): applies settings tables, then reads back
    what Lightroom really stored.
  - Write.guard(photos): refuses to write while Lightroom computes an AI edit on one of the photos.

  Changes made inside a write block only land when the block ends: readbacks come after it.

  Loaded with ctx.use('_write').
]]

local ctx = ...
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Write = {}

--- Seconds to wait for the catalog write lock.
local WRITE_TIMEOUT = 10
--- Longest wait for Lightroom to report the new values after a write.
local SETTLE_SECONDS = 2
local TOLERANCE = 0.006

--- Longest wait for another command's write block (an AI mask can hold one for a minute or more).
local GATE_WAIT_SECONDS = 180
--- A write block that started this long ago is taken for lost (its task died): the next one goes ahead.
local GATE_STALE_SECONDS = 900

--- One write block at a time across the plugin's tasks: commands run side by side (lanes, Queue.lua) and
--- Lightroom gives a second block only `timeout` seconds. Kept in ctx.state, shared by every load of this file.
local function gate()
  local current = ctx.state.writeGate
  if not current then
    current = { busy = false, since = 0 }
    ctx.state.writeGate = current
  end
  return current
end

--- Runs `fn` with catalog write access. `actionName` is shown in Edit > Undo. Waits for the write block of
--- another command first. Never call it from inside `fn` (Lightroom forbids nested write blocks).
function Write.run(catalog, actionName, fn)
  local lock = gate()
  local asked = LrDate.currentTime()
  while lock.busy and LrDate.currentTime() - lock.since < GATE_STALE_SECONDS do
    if LrDate.currentTime() - asked > GATE_WAIT_SECONDS then
      ctx.errors.raise('CATALOG_BUSY', 'Another command has been writing in the catalog for more than '
        .. GATE_WAIT_SECONDS .. ' s (an AI computation?). Try again in a moment.')
    end
    LrTasks.sleep(0.02)
  end
  lock.busy = true
  lock.since = LrDate.currentTime()
  local ok, status = LrTasks.pcall(function()
    return catalog:withWriteAccessDo(actionName, fn, { timeout = WRITE_TIMEOUT })
  end)
  lock.busy = false
  if not ok then
    error(status, 0)
  end
  if status ~= 'executed' then
    ctx.errors.raise('CATALOG_BUSY',
      'Lightroom is busy with another operation (catalog write access: ' .. tostring(status) .. '). Try again in a moment.')
  end
end

--- Whether Lightroom lets the photo be edited now: false while a background operation runs on it
--- (AI mask, Denoise…). isAvailableForEditing exists since 15.3; nil on older versions.
function Write.available(photo)
  if not photo.isAvailableForEditing then
    return nil
  end
  local ok, value = LrTasks.pcall(function() return photo:isAvailableForEditing() end)
  if ok then
    return value
  end
  return nil
end

--- Whether Lightroom marks the photo's AI edits as out of date (needsUpdateAISettings exists since 15.3).
function Write.needsAI(photo)
  if not photo.needsUpdateAISettings then
    return false
  end
  local ok, needs = LrTasks.pcall(function() return photo:needsUpdateAISettings() end)
  return ok and needs == true
end

--- Lets Lightroom recompute what it marked out of date (AI masks after Denoise, a reflection removal), in one
--- write block: updateAISettings blocks while it computes and adds Lightroom's own "Update AI Settings" step.
--- Returns { ms, updated, error } or nil when nothing was needed.
function Write.refreshAI(catalog, photo, actionName)
  if not Write.needsAI(photo) then
    return nil
  end
  local started = LrDate.currentTime()
  local failure
  Write.run(catalog, actionName or 'Claude – update AI masks', function()
    local ok, err = LrTasks.pcall(function() photo:updateAISettings() end)
    if not ok then
      failure = tostring(err)
    end
  end)
  local deadline = LrDate.currentTime() + 3
  while Write.available(photo) == false and LrDate.currentTime() < deadline do
    LrTasks.sleep(0.1)
  end
  return {
    ms = math.floor((LrDate.currentTime() - started) * 1000 + 0.5),
    updated = not Write.needsAI(photo),
    error = failure,
  }
end

--- Refuses to write while Lightroom is computing an AI edit on one of `photos`: a write at that moment
--- could be lost or mixed with the result.
function Write.guard(photos)
  for _, photo in ipairs(photos) do
    if Write.available(photo) == false then
      ctx.errors.raise('CATALOG_BUSY', 'Lightroom is computing an AI edit on photo ' .. tostring(photo.localIdentifier)
        .. ' (AI mask, Denoise…): wait until it finishes, then try again.')
    end
  end
end

--- Snapshot names go into an SQL query between double quotes inside Lightroom: a name with `"` fails
--- with "syntax error" (observed on 15.6). Double quotes become single quotes.
function Write.safeSnapshotName(name)
  return (tostring(name):gsub('"', "'"))
end

--- Creates a Develop snapshot named `name` on each photo. Returns the number created.
--- `tagCopies`: add ` · copy #id (name)` for virtual copies. A master and its virtual copies share one
--- snapshot list (observed on 15.6), and createDevelopSnapshot does nothing when the name exists, so
--- the same name on two copies would only snapshot the first one.
function Write.snapshot(catalog, photos, name, tagCopies)
  name = Write.safeSnapshotName(name)
  local names = {}
  if tagCopies then
    local raw = catalog:batchGetRawMetadata(photos, { 'isVirtualCopy' })
    local formatted = catalog:batchGetFormattedMetadata(photos, { 'copyName' })
    for _, photo in ipairs(photos) do
      if raw[photo] and raw[photo].isVirtualCopy then
        local copyName = formatted[photo] and formatted[photo].copyName
        local label = (type(copyName) == 'string' and copyName ~= '') and (' (' .. copyName .. ')') or ''
        names[photo] = Write.safeSnapshotName(string.format('%s · copy #%s%s', name, tostring(photo.localIdentifier), label))
      end
    end
  end
  local created = 0
  Write.run(catalog, 'Claude – snapshot', function()
    for _, photo in ipairs(photos) do
      if photo:createDevelopSnapshot(names[photo] or name, false) then
        created = created + 1
      end
    end
  end)
  return created
end

--- Takes the automatic snapshots asked by the server (payload.snapshotIds / snapshotName). Returns the count.
function Write.snapshotsFor(catalog, payload, resolve)
  if type(payload.snapshotIds) == 'table' and #payload.snapshotIds > 0 and type(payload.snapshotName) == 'string' then
    return Write.snapshot(catalog, resolve(catalog, payload.snapshotIds), payload.snapshotName, true)
  end
  return 0
end

local function same(a, b)
  if type(a) == 'number' and type(b) == 'number' then
    return math.abs(a - b) <= TOLERANCE
  end
  if type(a) == 'table' or type(b) == 'table' then
    return true -- curves and other tables are compared by the server
  end
  return a == b
end

local function settled(items)
  for _, item in ipairs(items) do
    local current = item.photo:getDevelopSettings()
    for key, wanted in pairs(item.settings) do
      if not same(current[key], wanted) then
        return false
      end
    end
  end
  return true
end

--- Applies `item.settings` to `item.photo` for every item, in one write block named `actionName`.
--- `historyName` names the step in each photo's Develop history.
--- Returns { settled = boolean, waitedMs = number }.
function Write.applySettings(catalog, items, actionName, historyName)
  local photos = {}
  for i, item in ipairs(items) do
    photos[i] = item.photo
  end
  Write.guard(photos)
  Write.run(catalog, actionName, function()
    for _, item in ipairs(items) do
      item.photo:applyDevelopSettings(item.settings, historyName)
    end
  end)
  -- Lightroom usually shows the new values at once: look right away, then every 50 ms.
  local started = LrDate.currentTime()
  local ok = false
  local pause = 0.02
  while true do
    LrTasks.sleep(pause)
    pause = 0.05
    ok = settled(items)
    if ok or LrDate.currentTime() - started >= SETTLE_SECONDS then
      break
    end
  end
  return { settled = ok, waitedMs = math.floor((LrDate.currentTime() - started) * 1000 + 0.5) }
end

return Write
