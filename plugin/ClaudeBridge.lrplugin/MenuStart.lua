-- Menu File > Plug-in Extras > Claude Bridge > Start bridge

local LrDialogs = import 'LrDialogs'

local Bridge = require 'Bridge.lua'

if Bridge.start() then
  LrDialogs.showBezel('Claude Bridge: bridge started', 2)
else
  LrDialogs.showBezel('Claude Bridge: already running', 2)
end
