--[[
  Collection writes: create a collection (regular or smart) and change which photos a regular collection holds.

  - create_collection: a new collection, in a collection set or at the top level, with photos put in at once
    or with smart rules. A collection that already exists under that name in that place is reused as it is.
  - edit_collection: adds photos to a regular collection, or takes photos out of it.

  - update_collection: renames a collection or a set, moves it to another set, or gives a smart collection new
    rules. Only on the user's request for that collection; the old name, place and rules are returned.
  - show_in_lightroom: shows a collection, a folder or photos in Lightroom, in a chosen view (no catalog write).

  Nothing here deletes a collection or a set. Published collections are not in this tree and stay untouched.
  Taking photos out of a collection only changes the collection: the photos stay in the catalog and on disk.

  One write block per command (one entry in Edit > Undo); ids and counts are read back after the block,
  because a created collection can only be read once the block has ended.

  Collections and sets are named by id (as in list_collections) or by name or path ("Travel 2026/Album").
]]

local ctx = ...
local LrApplicationView = ctx.import 'LrApplicationView'
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Write = ctx.use('_write')

local commands = {}

local MAX_PHOTOS = 500
local MAX_NAME = 100
local MAX_DEPTH = 20
local MAX_RULES = 10
local SETTLE_SECONDS = 2
local COMBINE = { intersect = true, union = true, exclude = true }
local RULE_KEYS = { 'criteria', 'operation', 'value', 'value2', 'value_units' }

local function trim(text)
  return (text:gsub('^%s+', ''):gsub('%s+$', ''))
end

local function identifierOf(object)
  local ok, id = pcall(function() return object.localIdentifier end)
  return ok and id or nil
end

local function checkName(value, what)
  if type(value) ~= 'string' or trim(value) == '' then
    ctx.errors.raise('INVALID_PARAMS', what .. ' must be a text.')
  end
  local name = trim(value)
  if #name > MAX_NAME then
    ctx.errors.raise('INVALID_PARAMS', what .. ' is limited to ' .. MAX_NAME .. ' characters.')
  end
  return name
end

--------------------------------------------------------------------------------
-- The tree of the Collections panel

--- Every collection and collection set of the catalog: { object, name, kind (collection, smart, set), path }.
local function tree(catalog)
  local rows = {}
  local function walk(parent, prefix, depth)
    for _, collection in ipairs(parent:getChildCollections()) do
      local name = collection:getName()
      rows[#rows + 1] = {
        object = collection,
        name = name,
        kind = collection:isSmartCollection() and 'smart' or 'collection',
        path = prefix .. name,
      }
    end
    if depth >= MAX_DEPTH then
      return
    end
    for _, set in ipairs(parent:getChildCollectionSets()) do
      local name = set:getName()
      rows[#rows + 1] = { object = set, name = name, kind = 'set', path = prefix .. name }
      walk(set, prefix .. name .. '/', depth + 1)
    end
  end
  walk(catalog, '', 1)
  return rows
end

local function byId(rows, id)
  for _, row in ipairs(rows) do
    if identifierOf(row.object) == id then
      return row
    end
  end
  return nil
end

--- Rows whose name or path is `text` and that pass `wanted`: exact matches, else matches ignoring case.
local function byName(rows, text, wanted)
  local lower = text:lower()
  local exact, loose = {}, {}
  for _, row in ipairs(rows) do
    if wanted(row) then
      if row.name == text or row.path == text then
        exact[#exact + 1] = row
      elseif row.name:lower() == lower or row.path:lower() == lower then
        loose[#loose + 1] = row
      end
    end
  end
  return #exact > 0 and exact or loose
end

local function paths(found)
  local list = {}
  for _, row in ipairs(found) do
    list[#list + 1] = '"' .. row.path .. '"'
  end
  return table.concat(list, ', ')
end

local function isSet(row)
  return row.kind == 'set'
end

local function isCollection(row)
  return row.kind ~= 'set'
end

--- The collection a command works on, by id, name or path. Sets are refused.
local function findCollection(rows, ref)
  if type(ref) == 'number' then
    local row = byId(rows, ref)
    if not row then
      ctx.errors.raise('NOT_FOUND', 'Collection ' .. ref .. ' not found. Use list_collections to get valid ids.')
    end
    if row.kind == 'set' then
      ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is a collection set: give one of its collections.')
    end
    return row
  end
  local text = checkName(ref, 'collection')
  local found = byName(rows, text, isCollection)
  if #found == 1 then
    return found[1]
  elseif #found > 1 then
    ctx.errors.raise('INVALID_PARAMS', 'Several collections are named "' .. text .. '": ' .. paths(found)
      .. '. Give the id or the full path.')
  end
  if #byName(rows, text, isSet) > 0 then
    ctx.errors.raise('INVALID_PARAMS', '"' .. text .. '" is a collection set: give one of its collections.')
  end
  ctx.errors.raise('NOT_FOUND', 'No collection named "' .. text .. '". Use list_collections, or create_collection to make it.')
end

--- The collection set a new collection goes into. Returns the set object (nil = top level, or the deepest
--- existing set), the path prefix of the new collection, and the set names that are still to be created.
local function findParent(rows, ref)
  if ref == nil then
    return nil, '', {}
  end
  if type(ref) == 'number' then
    local row = byId(rows, ref)
    if not row then
      ctx.errors.raise('NOT_FOUND', 'Collection set ' .. ref .. ' not found. Use list_collections to get valid ids.')
    end
    if row.kind ~= 'set' then
      ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is a collection, not a collection set: it cannot hold another collection.')
    end
    return row.object, row.path .. '/', {}
  end
  local text = checkName(ref, 'parent')
  local found = byName(rows, text, isSet)
  if #found == 1 then
    return found[1].object, found[1].path .. '/', {}
  elseif #found > 1 then
    ctx.errors.raise('INVALID_PARAMS', 'Several collection sets are named "' .. text .. '": ' .. paths(found)
      .. '. Give the id or the full path.')
  end
  -- Not there yet: follow the path from the top; what is missing gets created with the collection.
  local parent, prefix, missing = nil, '', {}
  for part in (text .. '/'):gmatch('([^/]*)/') do
    local name = checkName(part, 'Each part of parent')
    local row
    if #missing == 0 then
      local wanted = (prefix .. name):lower()
      for _, candidate in ipairs(rows) do
        if candidate.path:lower() == wanted then
          row = candidate
          break
        end
      end
    end
    if row and row.kind ~= 'set' then
      ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is a collection, not a collection set: it cannot hold another collection.')
    elseif row then
      parent, prefix = row.object, row.path .. '/'
    else
      missing[#missing + 1] = name
    end
  end
  if #missing > 4 then
    ctx.errors.raise('INVALID_PARAMS', 'parent would create more than 4 nested collection sets.')
  end
  return parent, prefix, missing
end

--------------------------------------------------------------------------------
-- Photos and smart rules

local function resolvePhotos(catalog, ids)
  if type(ids) == 'table' and #ids > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end
  return Photos.resolve(catalog, ids)
end

--- Splits `photos` into those among `current` (the photos a collection holds) and the others; a photo given
--- twice counts once. Also returns the size of `current`.
local function membership(current, photos)
  local inside = {}
  for _, photo in ipairs(current) do
    inside[photo.localIdentifier] = true
  end
  local members, others, seen = {}, {}, {}
  for _, photo in ipairs(photos) do
    local id = photo.localIdentifier
    if not seen[id] then
      seen[id] = true
      if inside[id] then
        members[#members + 1] = photo
      else
        others[#others + 1] = photo
      end
    end
  end
  return members, others, #current
end

local function idsOf(photos)
  local ids = {}
  for i, photo in ipairs(photos) do
    ids[i] = photo.localIdentifier
  end
  return ids
end

--- { combine, rules = { { criteria, operation, value, value2?, value_units? } } } → the search descriptor of
--- catalog:findPhotos and catalog:createSmartCollection (rules in the array part, `combine` beside them).
local function searchDescriptor(smart)
  if type(smart) ~= 'table' or type(smart.rules) ~= 'table' or #smart.rules == 0 then
    ctx.errors.raise('INVALID_PARAMS', 'smart needs at least one rule.')
  end
  if #smart.rules > MAX_RULES then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_RULES .. ' rules.')
  end
  local combine = smart.combine or 'intersect'
  if not COMBINE[combine] then
    ctx.errors.raise('INVALID_PARAMS', 'smart.combine must be intersect, union or exclude.')
  end
  local descriptor = { combine = combine }
  for i, rule in ipairs(smart.rules) do
    if type(rule) ~= 'table' or type(rule.criteria) ~= 'string' or type(rule.operation) ~= 'string' then
      ctx.errors.raise('INVALID_PARAMS', 'Each rule needs a criteria and an operation.')
    end
    local entry = {}
    for _, key in ipairs(RULE_KEYS) do
      entry[key] = rule[key]
    end
    descriptor[i] = entry
  end
  return descriptor
end

--- Number of photos the rules match now. Also proves that Lightroom can evaluate them, before anything is created.
local function countMatches(catalog, descriptor)
  local ok, found = LrTasks.pcall(function()
    return catalog:findPhotos { searchDesc = descriptor }
  end)
  if not ok or type(found) ~= 'table' then
    ctx.errors.raise('INVALID_PARAMS', 'Lightroom cannot evaluate these rules: ' .. tostring(found))
  end
  return #found
end

--------------------------------------------------------------------------------
-- Readback

local function photoCount(collection)
  local ok, photos = LrTasks.pcall(function() return collection:getPhotos() end)
  if ok and type(photos) == 'table' then
    return #photos
  end
  return nil
end

--- After the write block: the collection as the catalog now has it (id, count). `expected` is the count to wait for.
local function readBack(catalog, collection, path, expected)
  local id = collection and identifierOf(collection) or nil
  if not id then
    Photos.waitFor(function()
      for _, row in ipairs(tree(catalog)) do
        if row.path == path and row.kind ~= 'set' then
          collection = row.object
          return true
        end
      end
      return false
    end, SETTLE_SECONDS)
    id = collection and identifierOf(collection) or nil
  end
  if not collection or not id then
    ctx.errors.raise('LR_ERROR', 'The collection "' .. path .. '" does not show in the catalog after the write.')
  end
  if expected then
    Photos.waitFor(function() return photoCount(collection) == expected end, SETTLE_SECONDS)
  end
  return id, photoCount(collection)
end

--------------------------------------------------------------------------------

--- payload: { name, parent? (set id, name or path; missing sets are created), smart? = { combine, rules },
---            ids? (≤ 500, regular collection only), actionName?, dryRun? }
function commands.create_collection(payload)
  local catalog = Photos.catalog()
  local name = checkName(payload.name, 'name')
  local descriptor = payload.smart ~= nil and searchDescriptor(payload.smart) or nil
  if descriptor and payload.ids ~= nil then
    ctx.errors.raise('INVALID_PARAMS', 'A smart collection is filled by its rules: do not give photo ids.')
  end
  local kind = descriptor and 'smart' or 'collection'

  local rows = tree(catalog)
  local parent, prefix, missing = findParent(rows, payload.parent)
  local createdSets = {}
  for _, part in ipairs(missing) do
    prefix = prefix .. part .. '/'
    createdSets[#createdSets + 1] = prefix:sub(1, -2)
  end
  local path = prefix .. name

  local existing
  if #missing == 0 then
    local wanted = path:lower()
    for _, row in ipairs(rows) do
      if row.path:lower() == wanted then
        existing = row
        break
      end
    end
  end
  if existing and existing.kind == 'set' then
    ctx.errors.raise('INVALID_PARAMS', '"' .. existing.path .. '" is already the name of a collection set: pick another name.')
  elseif existing and existing.kind ~= kind then
    ctx.errors.raise('INVALID_PARAMS', '"' .. existing.path .. '" already exists as a '
      .. (existing.kind == 'smart' and 'smart collection' or 'regular collection') .. ': pick another name.')
  end
  if existing then
    name, path = existing.name, existing.path
  end

  local photos = payload.ids ~= nil and resolvePhotos(catalog, payload.ids) or {}
  local toAdd, alreadyIn, countBefore = photos, 0, 0
  if existing and kind == 'collection' then
    local members, others, count = membership(existing.object:getPhotos(), photos)
    toAdd, alreadyIn, countBefore = others, #members, count
  elseif existing then
    countBefore = photoCount(existing.object) or 0
  else
    -- a new collection: the same photo twice counts once
    local _, others = membership({}, photos)
    toAdd = others
  end
  -- The rules of an existing smart collection are never touched, so they are not evaluated either.
  local matches = (descriptor and not existing) and countMatches(catalog, descriptor) or nil

  local result = {
    collection = { id = existing and identifierOf(existing.object) or nil, name = name, kind = kind, path = path, count = countBefore },
    existed = existing ~= nil,
    createdSets = createdSets,
    added = #toAdd,
    alreadyIn = alreadyIn,
    matches = matches,
  }
  if payload.dryRun then
    result.dryRun = true
    return result
  end

  local collection = existing and existing.object or nil
  if not existing or #toAdd > 0 then
    local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – collection'
    Write.run(catalog, actionName, function()
      local set = parent
      for _, part in ipairs(missing) do
        set = catalog:createCollectionSet(part, set, true)
        if not set then
          ctx.errors.raise('LR_ERROR', 'Lightroom refused to create the collection set "' .. part .. '".')
        end
      end
      if not collection then
        if descriptor then
          collection = catalog:createSmartCollection(name, descriptor, set, false)
        else
          collection = catalog:createCollection(name, set, false)
        end
        if not collection then
          ctx.errors.raise('LR_ERROR', 'Lightroom refused to create "' .. name .. '": a collection or a set with that name already exists there.')
        end
      end
      if #toAdd > 0 then
        collection:addPhotos(toAdd)
      end
    end)
    result.actionName = actionName
  end

  local expected = kind == 'collection' and (countBefore + #toAdd) or nil
  local id, count = readBack(catalog, collection, path, expected)
  result.collection.id = id
  result.collection.count = count or expected or matches or countBefore
  return result
end

--- payload: { collection (id, name or path), ids (≤ 500), action = "add" | "remove", actionName?, dryRun? }
function commands.edit_collection(payload)
  local catalog = Photos.catalog()
  local action = payload.action
  if action ~= 'add' and action ~= 'remove' then
    ctx.errors.raise('INVALID_PARAMS', 'action must be add or remove.')
  end
  local row = findCollection(tree(catalog), payload.collection)
  if row.kind == 'smart' then
    ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is a smart collection: its rules decide which photos it holds. '
      .. 'Change what the rules look at (a keyword, a rating…) instead.')
  end
  local collection = row.object
  local photos = resolvePhotos(catalog, payload.ids)
  local members, others, countBefore = membership(collection:getPhotos(), photos)
  local changing = action == 'add' and others or members
  local unchanged = action == 'add' and members or others
  local expected = action == 'add' and (countBefore + #changing) or (countBefore - #changing)

  local result = {
    collection = { id = identifierOf(collection), name = row.name, kind = row.kind, path = row.path, count = countBefore },
    action = action,
    countBefore = countBefore,
    changed = idsOf(changing),
    unchanged = idsOf(unchanged),
  }
  if payload.dryRun then
    result.dryRun = true
    return result
  end

  if #changing > 0 then
    local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – collection'
    Write.run(catalog, actionName, function()
      if action == 'add' then
        collection:addPhotos(changing)
      else
        -- Only takes the photos out of this collection; nothing is removed from the catalog or the disk.
        collection:removePhotos(changing)
      end
    end)
    result.actionName = actionName
    Photos.waitFor(function() return photoCount(collection) == expected end, SETTLE_SECONDS)
  end
  result.collection.count = photoCount(collection) or expected
  return result
end

--------------------------------------------------------------------------------
-- Rename, move, new smart rules (on the user's request for that collection; nothing is deleted)

--- An existing collection set, by id, name or path.
local function findSet(rows, ref)
  if type(ref) == 'number' then
    local row = byId(rows, ref)
    if not row then
      ctx.errors.raise('NOT_FOUND', 'Collection set ' .. ref .. ' not found. Use list_collections to get valid ids.')
    end
    if row.kind ~= 'set' then
      ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is a collection, not a collection set.')
    end
    return row
  end
  local text = checkName(ref, 'set')
  local found = byName(rows, text, isSet)
  if #found == 1 then
    return found[1]
  elseif #found > 1 then
    ctx.errors.raise('INVALID_PARAMS', 'Several collection sets are named "' .. text .. '": ' .. paths(found)
      .. '. Give the id or the full path.')
  end
  ctx.errors.raise('NOT_FOUND', 'No collection set named "' .. text .. '". Use list_collections.')
end

--- A search descriptor as plain data: { combine, rules = { rule | nested descriptor } }.
local function plainDescriptor(descriptor, depth)
  if type(descriptor) ~= 'table' or depth > 5 then
    return nil
  end
  local out = { combine = descriptor.combine, rules = {} }
  for _, rule in ipairs(descriptor) do
    if type(rule) == 'table' then
      if rule.criteria == nil and #rule > 0 then
        out.rules[#out.rules + 1] = plainDescriptor(rule, depth + 1)
      else
        local entry = {}
        for _, key in ipairs(RULE_KEYS) do
          entry[key] = rule[key]
        end
        out.rules[#out.rules + 1] = entry
      end
    end
  end
  return out
end

local function rulesOf(collection)
  local ok, descriptor = LrTasks.pcall(function() return collection:getSearchDescription() end)
  if ok then
    return plainDescriptor(descriptor, 1)
  end
  return nil
end

local function parentOf(path)
  return path:match('^(.*)/[^/]*$')
end

--- payload: { collection? | set? (id, name or path), newName?, newParent? (set id, name or path; missing sets are
---            created), toTop? (move to the top level), smart? = { combine, rules } (smart collections only),
---            actionName?, dryRun? }
function commands.update_collection(payload)
  local catalog = Photos.catalog()
  local rows = tree(catalog)
  if (payload.collection == nil) == (payload.set == nil) then
    ctx.errors.raise('INVALID_PARAMS', 'Give "collection" or "set" (one of them).')
  end
  local row = payload.set ~= nil and findSet(rows, payload.set) or findCollection(rows, payload.collection)
  local object = row.object
  local id = identifierOf(object)

  local newName
  if payload.newName ~= nil then
    newName = checkName(payload.newName, 'newName')
    if newName:find('/', 1, true) then
      ctx.errors.raise('INVALID_PARAMS', 'A name cannot contain "/" (it separates the sets of a path).')
    end
    if newName == row.name then
      newName = nil
    end
  end

  local oldParent = parentOf(row.path)
  local moving, parent, prefix, missing = false, nil, oldParent and (oldParent .. '/') or '', {}
  local createdSets = {}
  if payload.toTop == true then
    if payload.newParent ~= nil then
      ctx.errors.raise('INVALID_PARAMS', 'Give newParent or toTop, not both.')
    end
    moving, prefix = oldParent ~= nil, ''
  elseif payload.newParent ~= nil then
    parent, prefix, missing = findParent(rows, payload.newParent)
    for _, part in ipairs(missing) do
      prefix = prefix .. part .. '/'
      createdSets[#createdSets + 1] = prefix:sub(1, -2)
    end
    moving = prefix:lower() ~= (oldParent and (oldParent .. '/') or ''):lower()
    if row.kind == 'set' and prefix:lower():find((row.path .. '/'):lower(), 1, true) == 1 then
      ctx.errors.raise('INVALID_PARAMS', 'A collection set cannot be moved into itself or into one of its own sets.')
    end
  end

  local descriptor
  if payload.smart ~= nil then
    if row.kind ~= 'smart' then
      ctx.errors.raise('INVALID_PARAMS', '"' .. row.path .. '" is not a smart collection: it has no rules. '
        .. 'Use add_to_collection and remove_from_collection to change what it holds.')
    end
    descriptor = searchDescriptor(payload.smart)
  end
  if not newName and not moving and not descriptor then
    ctx.errors.raise('INVALID_PARAMS', 'Nothing to change: give newName, newParent (or toTop) or smart rules that differ from what "'
      .. row.path .. '" has now.')
  end

  local finalName = newName or row.name
  local finalPath = prefix .. finalName
  for _, other in ipairs(rows) do
    if other.object ~= object and identifierOf(other.object) ~= id and other.path:lower() == finalPath:lower() then
      ctx.errors.raise('INVALID_PARAMS', '"' .. other.path .. '" already exists: pick another name or place.')
    end
  end
  -- Where the two steps run in turn: a name taken at the place it passes through decides which goes first.
  local renameFirst = false
  if newName and moving then
    local passing = (prefix .. row.name):lower()
    for _, other in ipairs(rows) do
      if other.path:lower() == passing then
        renameFirst = true
      end
    end
  end

  local before = {
    name = row.name,
    path = row.path,
    parent = oldParent,
    rules = row.kind == 'smart' and rulesOf(object) or nil,
    count = row.kind ~= 'set' and photoCount(object) or nil,
  }
  local matches = descriptor and countMatches(catalog, descriptor) or nil
  local result = {
    collection = { id = id, name = finalName, kind = row.kind, path = finalPath, count = before.count },
    before = before,
    renamed = newName ~= nil,
    moved = moving,
    rulesChanged = descriptor ~= nil,
    createdSets = createdSets,
    matches = matches,
  }
  if payload.dryRun then
    result.dryRun = true
    return result
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – collection'
  Write.run(catalog, actionName, function()
    local set = parent
    for _, part in ipairs(missing) do
      set = catalog:createCollectionSet(part, set, true)
      if not set then
        ctx.errors.raise('LR_ERROR', 'Lightroom refused to create the collection set "' .. part .. '".')
      end
    end
    local function rename()
      if newName and object:setName(newName) == false then
        ctx.errors.raise('LR_ERROR', 'Lightroom refused the name "' .. newName .. '": it is already taken there.')
      end
    end
    if renameFirst then
      rename()
    end
    if moving then
      object:setParent(set)
    end
    if not renameFirst then
      rename()
    end
    if descriptor then
      object:setSearchDescription(descriptor)
    end
  end)
  result.actionName = actionName

  -- Readback by id: the tree shows the new name and place once the block has ended.
  local found
  Photos.waitFor(function()
    found = byId(tree(catalog), id)
    return found ~= nil and found.path == finalPath
  end, SETTLE_SECONDS)
  if not found then
    ctx.errors.raise('LR_ERROR', 'The collection does not show in the catalog after the write.')
  end
  result.collection.name = found.name
  result.collection.path = found.path
  if row.kind ~= 'set' then
    if matches then
      Photos.waitFor(function() return photoCount(object) == matches end, SETTLE_SECONDS)
    end
    result.collection.count = photoCount(object)
  end
  if row.kind == 'smart' and descriptor then
    result.rules = rulesOf(object)
  end
  return result
end

--------------------------------------------------------------------------------
-- Show something in Lightroom

local SOURCES = { all_photos = 'kAllPhotos', previous_import = 'kPreviousImport', quick_collection = 'kQuickCollectionIdentifier' }
--- View name of the tools → { module, view of LrApplicationView.showView }.
local VIEWS = {
  grid = { 'library', 'grid' },
  loupe = { 'library', 'loupe' },
  compare = { 'library', 'compare' },
  survey = { 'library', 'survey' },
  develop = { 'develop', 'develop_loupe' },
  before_after = { 'develop', 'develop_before_after_horiz' },
  before_after_vertical = { 'develop', 'develop_before_after_vert' },
  before = { 'develop', 'develop_before' },
}

--- payload: { collection? (collection or set: id, name or path), folder? (path), source? (all_photos |
---            previous_import | quick_collection), ids? (≤ 500; the first is the active photo), view?, clearFilter? }
--- Changes what Lightroom shows; nothing in the catalog is written.
function commands.show_in_lightroom(payload)
  local catalog = Photos.catalog()
  local given = (payload.collection ~= nil and 1 or 0) + (payload.folder ~= nil and 1 or 0) + (payload.source ~= nil and 1 or 0)
  if given > 1 then
    ctx.errors.raise('INVALID_PARAMS', 'Give one of collection, folder or source.')
  end
  local view
  if payload.view ~= nil then
    view = VIEWS[payload.view]
    if not view then
      ctx.errors.raise('INVALID_PARAMS', 'Unknown view "' .. tostring(payload.view) .. '".')
    end
  end
  local photos = payload.ids ~= nil and resolvePhotos(catalog, payload.ids) or {}
  if given == 0 and #photos == 0 and not view and payload.clearFilter ~= true then
    ctx.errors.raise('INVALID_PARAMS', 'Nothing to show: give a collection, a folder, a source, photo ids, a view or clearFilter.')
  end

  local result = {}
  if payload.collection ~= nil then
    local rows = tree(catalog)
    local row
    if type(payload.collection) == 'number' then
      row = byId(rows, payload.collection)
    else
      local text = checkName(payload.collection, 'collection')
      local found = byName(rows, text, function() return true end)
      if #found > 1 then
        ctx.errors.raise('INVALID_PARAMS', 'Several collections or sets are named "' .. text .. '": ' .. paths(found)
          .. '. Give the id or the full path.')
      end
      row = found[1]
    end
    if not row then
      ctx.errors.raise('NOT_FOUND', 'No collection or collection set "' .. tostring(payload.collection) .. '". Use list_collections.')
    end
    if not catalog:setActiveSources({ row.object }) then
      ctx.errors.raise('LR_ERROR', 'Lightroom refused to show "' .. row.path .. '".')
    end
    result.source = { kind = row.kind, name = row.name, path = row.path, id = identifierOf(row.object) }
  elseif payload.folder ~= nil then
    local folder = type(payload.folder) == 'string' and catalog:getFolderByPath(payload.folder) or nil
    if not folder then
      ctx.errors.raise('NOT_FOUND', 'No folder "' .. tostring(payload.folder) .. '" in the catalog. Use list_folders for the paths.')
    end
    if not catalog:setActiveSources({ folder }) then
      ctx.errors.raise('LR_ERROR', 'Lightroom refused to show that folder.')
    end
    result.source = { kind = 'folder', path = folder:getPath(), name = folder:getName() }
  elseif payload.source ~= nil then
    local key = SOURCES[payload.source]
    if not key then
      ctx.errors.raise('INVALID_PARAMS', 'source must be all_photos, previous_import or quick_collection.')
    end
    if not catalog:setActiveSources(catalog[key]) then
      ctx.errors.raise('LR_ERROR', 'Lightroom refused to show ' .. payload.source .. '.')
    end
    result.source = { kind = payload.source }
  end
  if result.source then
    LrTasks.sleep(0.3)
  end

  if payload.clearFilter == true then
    local before, cleared = Photos.clearFilter(catalog)
    result.filterBefore = before
    result.filterCleared = before.active and cleared or false
    result.filterStillOn = before.active and not cleared or nil
    if result.filterCleared then
      LrTasks.sleep(0.4)
    end
  else
    result.filter = Photos.filterState(catalog)
  end

  if #photos > 0 then
    -- A photo that is not in the source shown makes Lightroom show its folder instead (reported).
    result.sourceChanged = Photos.select(catalog, photos) or nil
    result.selected = #catalog:getTargetPhotos()
    result.requested = #photos
    result.activePhoto = Photos.rows(catalog, { photos[1] })[1]
  end

  if view then
    if LrApplicationView.getCurrentModuleName() ~= view[1] then
      LrApplicationView.switchToModule(view[1])
      Photos.waitFor(function() return LrApplicationView.getCurrentModuleName() == view[1] end, 3)
    end
    LrApplicationView.showView(view[2])
    result.view = payload.view
  end
  result.module = LrApplicationView.getCurrentModuleName()
  return result
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  create_collection = 'write', edit_collection = 'write', update_collection = 'ui', show_in_lightroom = 'ui',
}

return commands
