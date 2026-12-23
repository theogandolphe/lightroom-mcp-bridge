--[[
  Claude Bridge — a Metadata panel tagset (drop-down at the top left of the panel) with the photo's name and
  the Claude fields. The fields also appear in Lightroom's "All Plug-in Metadata" tagset.
]]

return {
  title = 'Claude Bridge',
  id = 'ClaudeBridgeTagset',
  items = {
    'com.adobe.filename',
    'com.adobe.copyname',
    'com.adobe.folder',
    'com.adobe.separator',
    'com.claude-lightroom-bridge.plugin.*',
  },
}
