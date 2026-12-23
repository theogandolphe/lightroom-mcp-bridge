--[[
  Profiles (the Profile Browser of the Basic panel).

  The SDK has no function that lists or applies a profile. A profile is the `Look` table of the Develop settings;
  written whole through photo:applyDevelopSettings it changes the profile (checked on 15.6).
  The server builds that table from Lightroom's own profile files (.xmp, crs:PresetType="Look"), which it reads
  itself: this command only tells it where they are.

  profile_folders → { folders = { 'C:\\…\\Settings\\Adobe\\Profiles', … } }  (existing folders only)
]]

local ctx = ...
local LrApplication = ctx.import 'LrApplication'
local LrFileUtils = ctx.import 'LrFileUtils'
local LrPathUtils = ctx.import 'LrPathUtils'
local LrTasks = ctx.import 'LrTasks'

local commands = {}

--- The folder of Adobe's profiles sits beside the folder of Adobe's presets: …\Settings\Adobe\Presets\<group>\x.xmp
local function besideAdobePresets()
  for _, folder in ipairs(LrApplication.developPresetFolders() or {}) do
    for _, preset in ipairs(folder:getDevelopPresets() or {}) do
      local ok, file = LrTasks.pcall(function() return preset:getFile() end)
      if ok and type(file) == 'string' then
        local lower = file:lower():gsub('/', '\\')
        local at = lower:find('\\settings\\adobe\\presets\\', 1, true)
        if at then
          return file:sub(1, at - 1) .. '\\Settings\\Adobe\\Profiles'
        end
      end
    end
  end
  return nil
end

function commands.profile_folders()
  if ctx.state.profileFolders then
    return { folders = ctx.state.profileFolders }
  end
  local candidates = {}
  local beside = besideAdobePresets()
  if beside then
    candidates[#candidates + 1] = beside
  end
  -- Camera Raw keeps its updated copy under ProgramData, on the drive Lightroom is installed on
  -- (Lightroom's Lua has no os.getenv).
  local drive = beside and beside:match('^(%a:)')
  if drive then
    local path = drive .. '\\ProgramData'
    for _, part in ipairs({ 'Adobe', 'CameraRaw', 'Settings', 'Adobe', 'Profiles' }) do
      path = LrPathUtils.child(path, part)
    end
    candidates[#candidates + 1] = path
  end
  local folders, seen = {}, {}
  for _, path in ipairs(candidates) do
    local key = path:lower()
    if not seen[key] and LrFileUtils.exists(path) == 'directory' then
      seen[key] = true
      folders[#folders + 1] = path
    end
  end
  ctx.state.profileFolders = folders
  return { folders = folders }
end

--- Lanes (Queue.lua): which of these commands may run beside others. A command not named here runs alone.
commands._lanes = {
  profile_folders = 'read',
}

return commands
