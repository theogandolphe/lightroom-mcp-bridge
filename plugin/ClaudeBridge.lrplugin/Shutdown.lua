--[[
  Lightroom quitting or plugin unloading: stop the bridge and wait (3 s at most)
  for the sockets to close and bridge.json to say running=false.
]]

local LrDate = import 'LrDate'
local LrTasks = import 'LrTasks'

local Bridge = require 'Bridge.lua'

return {
  LrShutdownFunction = function(doneFunction, progressFunction)
    LrTasks.startAsyncTask(function()
      local start = LrDate.currentTime()
      progressFunction(0)
      Bridge.stop()
      while not Bridge.isStopped() and LrDate.currentTime() - start < 3 do
        progressFunction(math.min(1, (LrDate.currentTime() - start) / 3))
        LrTasks.sleep(0.1)
      end
      progressFunction(1)
      doneFunction()
    end)
  end,
}
