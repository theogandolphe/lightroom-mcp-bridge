-- Menu File > Plug-in Extras > Claude Bridge > Bridge status…

local LrDialogs = import 'LrDialogs'

local Bridge = require 'Bridge.lua'

local info = Bridge.describe()
LrDialogs.message('Claude Bridge — ' .. info.summary, info.text, 'info')
