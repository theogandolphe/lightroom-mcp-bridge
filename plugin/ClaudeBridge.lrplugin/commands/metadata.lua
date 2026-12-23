--[[
  Library metadata: rating, flag, color label, keywords.

  One command, set_metadata, writes any of them on up to 200 photos in a single write block
  (one entry in Edit > Undo), then reads them back. With dryRun it only reports the current values
  and the keywords that would be created.

  Keywords are given as names or paths ("Places > Lisbon"). A bare name that exists once anywhere in the
  keyword list is reused; a missing keyword is created (top level for a bare name).

  The keyword list itself: list_keywords reads it (synonyms, "include on export", photo counts);
  update_keyword renames one keyword or changes its synonyms and export flag. No keyword is deleted or merged.
]]

local ctx = ...
local LrTasks = ctx.import 'LrTasks'

local Photos = ctx.use('_photos')
local Write = ctx.use('_write')

local commands = {}

local MAX_PHOTOS = 200
local MAX_DEPTH = 12
local FLAGS = { pick = 1, none = 0, reject = -1 }
local LABELS = { red = true, yellow = true, green = true, blue = true, purple = true, none = true }

--------------------------------------------------------------------------------
-- Keywords

local function trim(text)
  return (text:gsub('^%s+', ''):gsub('%s+$', ''))
end

--- "Places > Lisbon" → { "Places", "Lisbon" }
local function splitPath(text)
  if type(text) ~= 'string' then
    ctx.errors.raise('INVALID_PARAMS', 'Keywords must be texts.')
  end
  local parts = {}
  for part in (text .. '>'):gmatch('([^>]*)>') do
    part = trim(part)
    if part == '' then
      ctx.errors.raise('INVALID_PARAMS', 'Empty keyword name in "' .. text .. '".')
    end
    parts[#parts + 1] = part
  end
  if #parts > MAX_DEPTH then
    ctx.errors.raise('INVALID_PARAMS', 'Keyword path too deep: "' .. text .. '".')
  end
  return parts
end

local function childNamed(list, name)
  local lower = name:lower()
  local loose
  for _, keyword in ipairs(list) do
    local own = keyword:getName()
    if own == name then
      return keyword
    end
    if own:lower() == lower then
      loose = loose or keyword
    end
  end
  return loose
end

--- Every keyword named `name` (case ignored), anywhere in the tree, with its path.
local function findEverywhere(catalog, name)
  local found = {}
  local lower = name:lower()
  local function walk(list, prefix, depth)
    if depth > MAX_DEPTH then
      return
    end
    for _, keyword in ipairs(list) do
      local own = keyword:getName()
      local path = prefix == '' and own or (prefix .. ' > ' .. own)
      if own:lower() == lower then
        found[#found + 1] = { keyword = keyword, path = path }
      end
      walk(keyword:getChildren() or {}, path, depth + 1)
    end
  end
  walk(catalog:getKeywords() or {}, '', 1)
  return found
end

--- Finds an existing keyword. Returns keyword, path (or nil, missingPath, parentKeyword, missingParts).
local function lookup(catalog, text)
  local parts = splitPath(text)
  if #parts == 1 then
    local found = findEverywhere(catalog, parts[1])
    if #found == 1 then
      return found[1].keyword, found[1].path
    elseif #found > 1 then
      local paths = {}
      for _, entry in ipairs(found) do
        paths[#paths + 1] = '"' .. entry.path .. '"'
      end
      ctx.errors.raise('INVALID_PARAMS', 'Keyword "' .. parts[1] .. '" exists in several places: '
        .. table.concat(paths, ', ') .. '. Give the full path.')
    end
    return nil, parts[1], nil, parts
  end
  local list, parent = catalog:getKeywords() or {}, nil
  local names = {}
  for i, part in ipairs(parts) do
    local keyword = childNamed(list, part)
    if not keyword then
      local missing = {}
      for j = i, #parts do
        missing[#missing + 1] = parts[j]
      end
      return nil, table.concat(parts, ' > '), parent, missing
    end
    names[#names + 1] = keyword:getName()
    parent = keyword
    list = keyword:getChildren() or {}
  end
  return parent, table.concat(names, ' > ')
end

--- Inside a write block: creates the missing part of a path and returns the last keyword.
--- `made` caches the keywords created in this block (a new keyword cannot be looked up before the block ends).
local function create(catalog, parent, missing, made)
  local keyword = parent
  local key = parent and tostring(parent.localIdentifier) or 'root'
  for _, part in ipairs(missing) do
    key = key .. '>' .. part:lower()
    if made[key] then
      keyword = made[key]
    else
      keyword = catalog:createKeyword(part, {}, true, keyword, true)
      if not keyword then
        ctx.errors.raise('INTERNAL', 'Lightroom refused to create keyword "' .. part .. '".')
      end
      made[key] = keyword
    end
  end
  return keyword
end

local function keywordNames(photo)
  local names = {}
  for _, keyword in ipairs(photo:getRawMetadata('keywords') or {}) do
    names[#names + 1] = keyword:getName()
  end
  table.sort(names, function(a, b) return a:lower() < b:lower() end)
  return names
end

--------------------------------------------------------------------------------

--- payload: { ids (≤ 200), rating? (0–5), flag? (pick|reject|none), label? (red…purple|none),
---            add? = { keyword paths }, remove? = { keyword paths }, actionName?, dryRun? }
function commands.set_metadata(payload)
  local catalog = Photos.catalog()
  local photos = Photos.resolve(catalog, payload.ids)
  if #photos > MAX_PHOTOS then
    ctx.errors.raise('INVALID_PARAMS', 'At most ' .. MAX_PHOTOS .. ' photos per call.')
  end

  local rating = payload.rating
  if rating ~= nil and (type(rating) ~= 'number' or rating < 0 or rating > 5 or rating % 1 ~= 0) then
    ctx.errors.raise('INVALID_PARAMS', 'rating must be a whole number from 0 to 5.')
  end
  local flag = payload.flag
  if flag ~= nil and FLAGS[flag] == nil then
    ctx.errors.raise('INVALID_PARAMS', 'flag must be pick, reject or none.')
  end
  local label = payload.label
  if label ~= nil and not LABELS[label] then
    ctx.errors.raise('INVALID_PARAMS', 'label must be red, yellow, green, blue, purple or none.')
  end
  -- Claude fields: a string sets the field, "" clears it (style "none" clears too).
  local fields = {}
  for _, key in ipairs(Photos.STYLE_FIELDS) do
    local value = payload[key]
    if value ~= nil then
      if type(value) ~= 'string' then
        ctx.errors.raise('INVALID_PARAMS', key .. ' must be a string.')
      end
      if key == 'style' and value == 'none' then
        value = ''
      end
      if key == 'style' and value ~= '' and not Photos.STYLES[value] then
        ctx.errors.raise('INVALID_PARAMS', 'style must be natural, polished, editorial, bold, artistic or none.')
      end
      if key ~= 'notes' and #value > 500 then
        ctx.errors.raise('INVALID_PARAMS', key .. ' is limited to 500 characters.')
      end
      fields[#fields + 1] = { key = key, value = value }
    end
  end
  if #fields > 0 then
    local _, loaded = Photos.styles(catalog, photos)
    if not loaded or not ctx.plugin then
      ctx.errors.raise('RELOAD_NEEDED', Photos.FIELDS_MISSING)
    end
  end

  -- Keywords: find existing ones before writing (created ones are only usable inside the block).
  local toAdd, toRemove, created, notFound = {}, {}, {}, {}
  for _, text in ipairs(type(payload.add) == 'table' and payload.add or {}) do
    local keyword, path, parent, missing = lookup(catalog, text)
    toAdd[#toAdd + 1] = { keyword = keyword, path = path, parent = parent, missing = missing }
    if not keyword then
      created[#created + 1] = path
    end
  end
  for _, text in ipairs(type(payload.remove) == 'table' and payload.remove or {}) do
    local keyword, path = lookup(catalog, text)
    if keyword then
      toRemove[#toRemove + 1] = keyword
    else
      notFound[#notFound + 1] = path
    end
  end

  local before = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    before[i].keywords = keywordNames(photo)
  end
  if payload.dryRun then
    return { photos = before, created = created, notFound = notFound, dryRun = true }
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – metadata'
  Write.run(catalog, actionName, function()
    local made = {}
    for _, entry in ipairs(toAdd) do
      if not entry.keyword then
        entry.keyword = create(catalog, entry.parent, entry.missing, made)
      end
    end
    for _, photo in ipairs(photos) do
      if rating ~= nil then
        photo:setRawMetadata('rating', rating > 0 and rating or nil)
      end
      if flag ~= nil then
        photo:setRawMetadata('pickStatus', FLAGS[flag])
      end
      if label ~= nil then
        photo:setRawMetadata('colorNameForLabel', label)
      end
      for _, entry in ipairs(toAdd) do
        photo:addKeyword(entry.keyword)
      end
      for _, keyword in ipairs(toRemove) do
        photo:removeKeyword(keyword)
      end
      for _, field in ipairs(fields) do
        -- nil clears the field (an empty string is not one of the style values)
        photo:setPropertyForPlugin(ctx.plugin, field.key, field.value ~= '' and field.value or nil)
      end
    end
  end)

  local after = Photos.rows(catalog, photos)
  for i, photo in ipairs(photos) do
    after[i].keywords = keywordNames(photo)
    after[i].before = before[i]
  end
  return { photos = after, created = created, notFound = notFound, actionName = actionName }
end

--------------------------------------------------------------------------------
-- The keyword list

local MAX_KEYWORDS = 2000
local MAX_SYNONYMS = 50

local function attributesOf(keyword)
  local ok, attributes = LrTasks.pcall(function() return keyword:getAttributes() end)
  return ok and type(attributes) == 'table' and attributes or {}
end

local function synonymsOf(keyword)
  local ok, synonyms = LrTasks.pcall(function() return keyword:getSynonyms() end)
  local list = {}
  if ok and type(synonyms) == 'table' then
    for _, synonym in ipairs(synonyms) do
      if type(synonym) == 'string' and synonym ~= '' then
        list[#list + 1] = synonym
      end
    end
  end
  return list
end

local function keywordRow(keyword, path, withCount)
  local attributes = attributesOf(keyword)
  local row = {
    id = keyword.localIdentifier,
    name = keyword:getName(),
    path = path,
    synonyms = synonymsOf(keyword),
    includeOnExport = attributes.includeOnExport ~= false,
    person = attributes.keywordType == 'person' or nil,
  }
  if withCount then
    local ok, photos = LrTasks.pcall(function() return keyword:getPhotos() end)
    row.photos = ok and type(photos) == 'table' and #photos or nil
  end
  return row
end

--- payload: { filter? (text in the name or path), counts? (number of photos per keyword), limit? (≤ 2000) }
function commands.list_keywords(payload)
  local catalog = Photos.catalog()
  local filter = type(payload.filter) == 'string' and payload.filter ~= '' and payload.filter:lower() or nil
  local limit = type(payload.limit) == 'number' and math.max(1, math.min(MAX_KEYWORDS, payload.limit)) or MAX_KEYWORDS
  local withCount = payload.counts == true
  local rows, total = {}, 0
  local function walk(list, prefix, depth)
    if depth > MAX_DEPTH then
      return
    end
    -- Names are read first: a Lightroom call inside table.sort's comparison fails ("Yielding is not allowed
    -- within a C or metamethod call", observed on 16.0.1).
    local sorted = {}
    for _, keyword in ipairs(list) do
      local name = keyword:getName()
      sorted[#sorted + 1] = { keyword = keyword, name = name, lower = tostring(name):lower() }
    end
    table.sort(sorted, function(a, b) return a.lower < b.lower end)
    for _, item in ipairs(sorted) do
      local keyword = item.keyword
      local own = item.name
      local path = prefix == '' and own or (prefix .. ' > ' .. own)
      if not filter or path:lower():find(filter, 1, true) then
        total = total + 1
        if #rows < limit then
          rows[#rows + 1] = keywordRow(keyword, path, withCount)
        end
      end
      walk(keyword:getChildren() or {}, path, depth + 1)
    end
  end
  walk(catalog:getKeywords() or {}, '', 1)
  return { keywords = rows, total = total }
end

--- payload: { keyword (name or path), newName?, synonyms? (the whole new list), includeOnExport?, actionName?, dryRun? }
--- Changes one keyword of the keyword list: every photo that has it follows. Nothing is deleted or merged.
function commands.update_keyword(payload)
  local catalog = Photos.catalog()
  if type(payload.keyword) ~= 'string' or trim(payload.keyword) == '' then
    ctx.errors.raise('INVALID_PARAMS', 'keyword (a name or a path such as "Places > Lisbon") is required.')
  end
  local keyword, path = lookup(catalog, payload.keyword)
  if not keyword then
    ctx.errors.raise('NOT_FOUND', 'No keyword "' .. path .. '" in the keyword list. Use list_keywords.')
  end
  local attributes = attributesOf(keyword)
  if attributes.keywordType == 'person' then
    ctx.errors.raise('INVALID_PARAMS', '"' .. path .. '" is a person keyword of the People view: it is changed there.')
  end

  local change = {}
  local newName = payload.newName
  if newName ~= nil then
    if type(newName) ~= 'string' or trim(newName) == '' or #newName > 200 or newName:find('[>|,;]') then
      ctx.errors.raise('INVALID_PARAMS', 'newName must be a text of 1 to 200 characters without > | , or ;.')
    end
    newName = trim(newName)
    if newName ~= keyword:getName() then
      -- A sibling with that name already: Lightroom would refuse; say it before writing.
      local parent = keyword:getParent()
      local siblings = parent and (parent:getChildren() or {}) or (catalog:getKeywords() or {})
      for _, sibling in ipairs(siblings) do
        if sibling.localIdentifier ~= keyword.localIdentifier and sibling:getName():lower() == newName:lower() then
          ctx.errors.raise('INVALID_PARAMS', 'A keyword named "' .. sibling:getName()
            .. '" already exists at that place in the keyword list. Merging keywords is not possible here.')
        end
      end
      change.keywordName = newName
    end
  end
  if payload.synonyms ~= nil then
    if type(payload.synonyms) ~= 'table' or #payload.synonyms > MAX_SYNONYMS then
      ctx.errors.raise('INVALID_PARAMS', 'synonyms must be a list of at most ' .. MAX_SYNONYMS .. ' texts.')
    end
    local list = {}
    for _, synonym in ipairs(payload.synonyms) do
      if type(synonym) ~= 'string' or trim(synonym) == '' or #synonym > 200 then
        ctx.errors.raise('INVALID_PARAMS', 'Each synonym is a text of 1 to 200 characters.')
      end
      list[#list + 1] = trim(synonym)
    end
    change.synonyms = list
  end
  if payload.includeOnExport ~= nil then
    if type(payload.includeOnExport) ~= 'boolean' then
      ctx.errors.raise('INVALID_PARAMS', 'includeOnExport must be true or false.')
    end
    change.includeOnExport = payload.includeOnExport
  end
  if next(change) == nil and newName == nil then
    ctx.errors.raise('INVALID_PARAMS', 'Nothing to change: give newName, synonyms or includeOnExport.')
  end

  local before = keywordRow(keyword, path, true)
  if payload.dryRun or next(change) == nil then
    return { keyword = before, before = before, dryRun = payload.dryRun == true or nil, unchanged = next(change) == nil or nil }
  end

  local actionName = type(payload.actionName) == 'string' and payload.actionName or 'Claude – keyword'
  local accepted
  Write.run(catalog, actionName, function()
    accepted = keyword:setAttributes(change)
  end)
  if accepted == false then
    ctx.errors.raise('LR_ERROR', 'Lightroom refused the change: a keyword with that name already exists at that place.')
  end
  LrTasks.sleep(0.2)
  local parentPath = path:match('^(.*) > [^>]*$')
  local name = keyword:getName()
  local after = keywordRow(keyword, parentPath and (parentPath .. ' > ' .. name) or name, true)
  return { keyword = after, before = before, actionName = actionName }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  set_metadata = 'write', list_keywords = 'read', update_keyword = 'write',
}

return commands
