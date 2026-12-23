-- Menu File > Plug-in Extras > Claude Bridge > Stop bridge

local LrDialogs = import 'LrDialogs'

local Bridge = require 'Bridge.lua'

Bridge.stop()
LrDialogs.showBezel('Claude Bridge: bridge stopped', 2)
