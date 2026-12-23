--[[
  Claude Bridge — plugin description for Lightroom Classic.

  The bridge starts with Lightroom (LrInitPlugin + LrForceInitPlugin) and stops cleanly
  when Lightroom quits (LrShutdownApp / LrShutdownPlugin) or when the plugin is disabled.
  Menus: File > Plug-in Extras > Claude Bridge.
  Metadata panel: Claude style, Claude look, Claude notes (MetadataDefinition.lua).
]]

return {
  LrSdkVersion = 15.0,
  LrSdkMinimumVersion = 11.0,

  LrToolkitIdentifier = 'com.claude-lightroom-bridge.plugin',
  LrPluginName = 'Claude Bridge',

  LrInitPlugin = 'Init.lua',
  LrForceInitPlugin = true,
  LrEnablePlugin = 'Init.lua',
  LrDisablePlugin = 'Disable.lua',
  LrShutdownPlugin = 'Shutdown.lua',
  LrShutdownApp = 'Shutdown.lua',

  LrPluginInfoProvider = 'PluginInfo.lua',

  -- Claude style / look / notes in the Metadata panel
  LrMetadataProvider = 'MetadataDefinition.lua',
  LrMetadataTagsetFactory = { 'MetadataTagset.lua' },

  LrExportMenuItems = {
    { title = 'Start bridge', file = 'MenuStart.lua' },
    { title = 'Stop bridge', file = 'MenuStop.lua' },
    { title = 'Bridge status…', file = 'MenuStatus.lua' },
  },

  VERSION = { major = 0, minor = 12, revision = 1, build = 1 },
}
