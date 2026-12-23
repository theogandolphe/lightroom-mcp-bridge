--[[
  Snapshots and virtual copies.

  - create_snapshot / list_snapshots / restore_snapshot: Develop snapshots of a photo.
    createDevelopSnapshot(name, false) refuses an existing name: a " (2)", " (3)"… suffix is added.
  - create_virtual_copy: catalog:createVirtualCopies acts on the selection, so the photos are selected
    first; the new copies end up selected.
  - clean_snapshots: deletes the automatic "Claude – before <date> …" snapshots older than a number of days
    (30 at least). The only command of the plugin that deletes something, and only those snapshots: a snapshot
    with any other name is never touched. Each photo is opened in Develop for it (Lightroom deletes a snapshot
    only there).
]]

local ctx = ...
local LrDate = ctx.import 'LrDate'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Develop = ctx.use('_develop')
local Write = ctx.use('_write')

local commands = {}

local MAX_SNAPSHOT_PHOTOS = 50
local MAX_COPIES = 20
local MAX_SUFFIX = 9

--- Settings compared before / after a restore (also returned to the server).
local REPORT_KEYS = {
  'WhiteBalance', 'Temperature', 'Tint', 'Exposure2012', 'Contrast2012', 'Highlights2012', 'Shadows2012',
  'Whites2012', 'Blacks2012', 'Texture', 'Clarity2012', 'Dehaze', 'Vibrance', 'Saturation',
  'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle',
}

local function snapshotsOf(photo)
  local list = {}
  for _, snapshot in ipairs(photo:getDevelopSnapshots() or {}) do
    list[#list + 1] = { id = tostring(snapshot.snapshotID), name = snapshot.name }
  end
  return list
end

local function checkName(name)
  if type(name) ~= 'string' or name:match('^%s*$') then
    ctx.errors.raise('INVALID_PARAMS', 'A snapshot name is required.')
  end
  if #name > 100 then
    ctx.errors.raise('INVALID_PARAMS', 'Snapshot names are limited to 100 characters.')
  end
end

--- Creates a snapshot named `name` (or `name (2)`… when taken) on `photo`. Inside a write block.
local function createUnique(photo, name)
  name = Write.safeSnapshotName(name)
  if photo:createDevelopSnapshot(name, false) then
    return name
  end
  for n = 2, MAX_SUFFIX do
    local candidate = name .. ' (' .. n .. ')'
    if photo:createDevelopSnapshot(candidate, false) then
      return candidate
    end
  end
  return nil
end

local function pick(settings, keys)
  local out = {}
  for _, key in ipairs(keys) do
    out[key] = Develop.plain(settings[key])
  end
  return out
end

local function changed(a, b)
  for _, key in ipairs(REPORT_KEYS) do
    local x, y = a[key], b[key]
    if type(x) == 'number' and type(y) == 'number' then
      if math.abs(x - y) > 0.0005 then
        return true
      end
    elseif x ~= y then
      return true
    end
  end
  return false
end

local function flat(value)
  if type(value) == 'table' then
    local parts = {}
    for i, v in ipairs(value) do
      parts[i] = tostring(v)
    end
    return table.concat(parts, ',')
  end
  return value
end

--- The values of `keys` that differ between two settings tables: before, after (only those keys).
local function differing(before, after, keys)
  local a, b = {}, {}
  for _, key in ipairs(keys) do
    if type(key) == 'string' then
      local x, y = before[key], after[key]
      local same
      if type(x) == 'number' and type(y) == 'number' then
        same = math.abs(x - y) <= 0.0005
      else
        same = flat(x) == flat(y)
      end
      if not same then
        a[key] = Develop.plain(x)
        b[key] = Develop.plain(y)
      end
    end
  end
  return a, b
end

--------------------------------------------------------------------------------

--- payload: { ids (≤ 50), name }
function commands.create_snapshot(payload)
  checkName(payload.name)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_SNAPSHOT_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_SNAPSHOT_PHOTOS .. ' photos per call.')
  end
  local names = {}
  Write.run(catalog, 'Claude – snapshot "' .. payload.name .. '"', function()
    for i, photo in ipairs(photos) do
      names[i] = createUnique(photo, payload.name) or false
    end
  end)
  local rows = Photos.rows(catalog, photos)
  for i, row in ipairs(rows) do
    row.snapshot = names[i] or nil
    if not names[i] then
      row.error = 'Lightroom refused the name and its numbered variants (' .. payload.name .. ' … (' .. MAX_SUFFIX .. ')).'
    end
  end
  return { photos = rows }
end

--- payload: { ids (≤ 20) }
function commands.list_snapshots(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > 20 then
    ctx.errors.raise('INVALID_PARAMS', 'At most 20 photos per call.')
  end
  local rows = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    rows[i].snapshots = snapshotsOf(photo)
  end
  return { photos = rows }
end

local AUTO_PREFIX = 'Claude – before '
local MIN_DAYS = 30
local MAX_CLEAN_PHOTOS = 50
local DAY = 86400

--- The time an automatic snapshot was taken, read from its name ("Claude – before 2026-12-04 15:32:07 …" or
--- "Claude – before restore 2026-12-04 …"); nil for any other name.
local function autoSnapshotTime(name)
  if type(name) ~= 'string' or name:sub(1, #AUTO_PREFIX) ~= AUTO_PREFIX then
    return nil
  end
  local rest = name:sub(#AUTO_PREFIX + 1)
  if rest:sub(1, 8) == 'restore ' then
    rest = rest:sub(9)
  end
  local year, month, day, hour, minute, second = rest:match('^(%d%d%d%d)%-(%d%d)%-(%d%d) (%d%d):(%d%d):(%d%d)')
  if not year then
    return nil
  end
  local ok, time = pcall(LrDate.timeFromComponents, tonumber(year), tonumber(month), tonumber(day),
    tonumber(hour), tonumber(minute), tonumber(second), 'local')
  return ok and type(time) == 'number' and time or nil
end

--- payload: { ids (≤ 50), olderThanDays (≥ 30, default 30), dryRun? }
--- Deletes the automatic "Claude – before …" snapshots of these photos that are older than `olderThanDays`.
--- A master and its virtual copies share one snapshot list: each snapshot is listed and deleted once.
function commands.clean_snapshots(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_CLEAN_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_CLEAN_PHOTOS .. ' photos per call.')
  end
  local days = payload.olderThanDays == nil and MIN_DAYS or payload.olderThanDays
  if type(days) ~= 'number' or days < MIN_DAYS then
    ctx.errors.raise('INVALID_PARAMS', 'olderThanDays must be ' .. MIN_DAYS .. ' or more.')
  end
  local now = LrDate.currentTime()
  local limit = now - days * DAY

  local rows = Photos.rows(catalog, photos)
  local seen = {}
  local targets = {}
  local total, kept = 0, 0
  for i, photo in ipairs(photos) do
    local old = {}
    local all = snapshotsOf(photo)
    for _, snapshot in ipairs(all) do
      if not seen[snapshot.id] then
        seen[snapshot.id] = true
        local time = autoSnapshotTime(snapshot.name)
        if time ~= nil then
          total = total + 1
          if time < limit then
            old[#old + 1] = { id = snapshot.id, name = snapshot.name, ageDays = math.floor((now - time) / DAY) }
            targets[#targets + 1] = { photo = photo, id = snapshot.id }
          else
            kept = kept + 1
          end
        end
      end
    end
    rows[i].snapshotCount = #all
    rows[i].old = old
  end
  if payload.dryRun or #targets == 0 then
    return { photos = rows, olderThanDays = days, automatic = total, kept = kept, found = #targets, deleted = 0,
      dryRun = payload.dryRun == true or nil }
  end

  -- photo:deleteDevelopSnapshot only acts on the photo the Develop module shows, and outside a write block
  -- (observed on 16.0.1: in the Library, or inside withWriteAccessDo, it answers nil and deletes nothing).
  local shown
  for _, target in ipairs(targets) do
    if shown ~= target.photo then
      Develop.ensure(catalog, target.photo)
      shown = target.photo
    end
    Develop.check(catalog, target.photo)
    target.photo:deleteDevelopSnapshot(target.id)
  end
  LrTasks.sleep(0.4)

  -- Readback: which of them are gone.
  local left = {}
  for _, photo in ipairs(photos) do
    for _, snapshot in ipairs(snapshotsOf(photo)) do
      left[snapshot.id] = true
    end
  end
  local deleted = 0
  for i in ipairs(photos) do
    for _, snapshot in ipairs(rows[i].old) do
      snapshot.deleted = not left[snapshot.id]
      if snapshot.deleted then
        deleted = deleted + 1
      end
    end
  end
  return { photos = rows, olderThanDays = days, automatic = total, kept = kept, found = #targets, deleted = deleted }
end

--- payload: { id, snapshot = snapshot id or exact name, safetyName?, reportKeys? }
--- Takes a safety snapshot of the current state, then applies the snapshot in the Develop module.
--- With reportKeys (the settings the server knows), before / applied hold every one of them that changed;
--- without, the basic settings and the crop.
function commands.restore_snapshot(payload)
  local catalog = Photos.catalog()
  local photo = Photos.resolve(catalog, { payload.id })[1]
  local wanted = payload.snapshot
  if wanted == nil or wanted == '' then
    ctx.errors.raise('INVALID_PARAMS', 'snapshot (id or exact name) is required.')
  end
  local list = snapshotsOf(photo)
  local target
  for _, snapshot in ipairs(list) do
    if snapshot.id == tostring(wanted) then
      target = snapshot
    end
  end
  if not target then
    for _, snapshot in ipairs(list) do
      if snapshot.name == wanted then
        target = snapshot
      end
    end
  end
  if not target then
    local names = {}
    for _, snapshot in ipairs(list) do
      names[#names + 1] = '"' .. tostring(snapshot.name) .. '"'
    end
    ctx.errors.raise('NOT_FOUND', 'No snapshot "' .. tostring(wanted) .. '" on this photo. Its snapshots: '
      .. (#names > 0 and table.concat(names, ', ') or 'none') .. '.')
  end

  Write.guard({ photo })
  local safety = nil
  if type(payload.safetyName) == 'string' and payload.safetyName ~= '' then
    Write.run(catalog, 'Claude – snapshot before restore', function()
      safety = createUnique(photo, payload.safetyName)
    end)
  end

  local develop = Develop.ensure(catalog, photo)
  local before = photo:getDevelopSettings()
  Develop.check(catalog, photo)

  -- The SDK does not say whether a write gate is needed: try with one, then without (recorded in `method`).
  local method = 'writeAccess'
  local ok, err = LrTasks.pcall(function()
    Write.run(catalog, 'Claude – restore snapshot "' .. target.name .. '"', function()
      photo:applyDevelopSnapshot(target.id)
    end)
  end)
  if not ok then
    ctx.log.info('restore_snapshot: applyDevelopSnapshot in a write block failed (%s), trying without', tostring(err))
    method = 'direct'
    photo:applyDevelopSnapshot(target.id)
  end

  local started = LrDate.currentTime()
  local after = photo:getDevelopSettings()
  while not changed(before, after) and LrDate.currentTime() - started < 3 do
    LrTasks.sleep(0.2)
    after = photo:getDevelopSettings()
  end

  local row = Photos.rows(catalog, { photo })[1]
  row.snapshot = target
  row.safetySnapshot = safety
  row.method = method
  row.changed = changed(before, after)
  if type(payload.reportKeys) == 'table' and #payload.reportKeys > 0 and #payload.reportKeys <= 600 then
    row.before, row.applied = differing(before, after, payload.reportKeys)
    row.reported = 'changes'
  else
    row.before = pick(before, REPORT_KEYS)
    row.applied = pick(after, REPORT_KEYS)
  end
  row.masksBefore = Develop.maskCount(before)
  row.masksAfter = Develop.maskCount(after)
  row.switchedModule = develop.switchedModule
  return row
end

--- payload: { ids (≤ 20), name? }
function commands.create_virtual_copy(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_COPIES then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_COPIES .. ' photos per call.')
  end
  local name = payload.name
  if name ~= nil and (type(name) ~= 'string' or #name > 100) then
    ctx.errors.raise('INVALID_PARAMS', 'name must be a text of at most 100 characters.')
  end
  if name == '' then
    name = nil
  end

  local sourceChanged = Photos.select(catalog, photos)
  local selected = catalog:getTargetPhotos()
  if #selected ~= #photos then
    ctx.errors.raise('TIMEOUT', 'Lightroom selected ' .. #selected .. ' photo(s) instead of ' .. #photos
      .. ': some are hidden by the filter bar or a collapsed stack. No copy was made.')
  end

  local copies = catalog:createVirtualCopies(name) or {}
  Photos.remember(catalog, copies)

  local masters = catalog:batchGetRawMetadata(copies, { 'masterPhoto' })
  local rows = Photos.rows(catalog, copies)
  for i, copy in ipairs(copies) do
    local master = masters[copy] and masters[copy].masterPhoto
    rows[i].masterId = master and master.localIdentifier or nil
  end
  return { copies = rows, requested = #photos, sourceChanged = sourceChanged }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  create_snapshot = 'write', list_snapshots = 'read', clean_snapshots = 'ui', restore_snapshot = 'ui',
  create_virtual_copy = 'ui',
}

return commands
