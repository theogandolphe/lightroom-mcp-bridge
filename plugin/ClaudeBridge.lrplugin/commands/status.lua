--[[
  "status" command: state of Lightroom and of the bridge. Read-only.

  Command file: receives the Dispatcher context (`...`) and returns
  a table name → function(payload, message). Hot-reloaded in developer mode.
]]

local ctx = ...
local LrApplication = ctx.import 'LrApplication'
local LrApplicationView = ctx.import 'LrApplicationView'
local LrPathUtils = ctx.import 'LrPathUtils'

local commands = {}

function commands.status()
  local runtime = ctx.runtime()
  local result = {
    pluginVersion = runtime.pluginVersion,
    lrVersion = ctx.config.lrVersion(),
    lrBuild = ctx.config.lrBuild(),
    module = LrApplicationView.getCurrentModuleName(),
    devMode = runtime.devMode,
    queueLength = runtime.queueLength,
    lanes = runtime.lanes,
    uptimeSeconds = runtime.uptimeSeconds,
  }

  local catalog = LrApplication.activeCatalog()
  if catalog then
    local path = catalog:getPath()
    result.catalog = {
      name = LrPathUtils.removeExtension(LrPathUtils.leafName(path)),
      path = path,
    }
    -- getTargetPhotos() returns the whole filmstrip when nothing is selected:
    -- the selection only counts when there is an active photo.
    local active = catalog:getTargetPhoto()
    local selection = { count = 0 }
    if active then
      selection.count = #catalog:getTargetPhotos()
      selection.activePhoto = {
        id = active.localIdentifier,
        fileName = active:getFormattedMetadata('fileName'),
      }
    end
    result.selection = selection
  end

  return result
end

return commands
