--[[
  "Claude Bridge" section of the Plug-in Manager:
  bridge status, developer mode, ports, restart button.

  Observed: Lightroom runs this script again each time the Plug-in Manager opens.
]]

local LrView = import 'LrView'

local Bridge = require 'Bridge.lua'
local Config = require 'Config.lua'

local bind = LrView.bind

--- Initial values (observed: the section can be built before startDialog has set them).
local function fill(propertyTable)
  if propertyTable.devMode == nil then
    propertyTable.devMode = Config.devMode()
  end
  local ports = Config.ports()
  if propertyTable.receivePort == nil then
    propertyTable.receivePort = ports.receive
  end
  if propertyTable.sendPort == nil then
    propertyTable.sendPort = ports.send
  end
end

--- Saves the panel values to the plugin preferences (only valid values).
local function save(propertyTable)
  local prefs = Config.prefs()
  if propertyTable.devMode == true or propertyTable.devMode == false then
    prefs.devMode = propertyTable.devMode
  end
  local receive = Config.validPort(propertyTable.receivePort)
  local send = Config.validPort(propertyTable.sendPort)
  if receive and send and receive ~= send then
    prefs.receivePort = receive
    prefs.sendPort = send
  end
end

return {
  startDialog = function(propertyTable)
    fill(propertyTable)
  end,

  endDialog = function(propertyTable)
    save(propertyTable)
  end,

  sectionsForTopOfDialog = function(f, propertyTable)
    fill(propertyTable)
    local info = Bridge.describe()
    return {
      {
        title = 'Claude Bridge',
        synopsis = info.summary,
        f:column {
          bind_to_object = propertyTable,
          spacing = f:control_spacing(),
          fill_horizontal = 1,
          f:static_text {
            title = info.text,
            fill_horizontal = 1,
            height_in_lines = 7,
          },
          f:checkbox {
            title = 'Developer mode: reload commands on every call and write a detailed log',
            value = bind 'devMode',
          },
          f:row {
            f:static_text { title = 'Command port:', width_in_chars = 14 },
            f:edit_field { value = bind 'receivePort', width_in_digits = 6, precision = 0, min = 1024, max = 65535 },
            f:static_text { title = 'Response port:' },
            f:edit_field { value = bind 'sendPort', width_in_digits = 6, precision = 0, min = 1024, max = 65535 },
          },
          f:static_text {
            title = 'Port changes take effect the next time the bridge restarts.',
            fill_horizontal = 1,
          },
          f:row {
            f:push_button {
              title = 'Restart bridge',
              action = function()
                save(propertyTable)
                Bridge.restart()
              end,
            },
          },
        },
      },
    }
  end,
}
