--[[
  Lanes: which commands run side by side.

  Until 0.11 one task ran every command in arrival order, so a 20 ms read waited behind a render or a three
  minute Denoise. Measured on Lightroom Classic 16.0.1: reads answer in a few
  milliseconds while renders, a held write block or Denoise run; several export sessions started together
  finish about three times sooner than in a row; a second write block waits for the first by itself.

  Each command file says in which lane its commands run (`commands._lanes`, read by Dispatcher.lua):

    read    nothing is changed (settings, masks, info, lists)                         8 at a time
    render  an export session (previews, exports)                                      4 at a time
    write   a catalog write block, no Develop module, no selection                     2 at a time
    ui      the Develop module, the selection or the Library source (Denoise, spots,
            snapshots restored, virtual copies…): Lightroom has one of each           1 at a time
    alone   runs with nothing else in flight (removing photos, probes, and every
            command that names no lane)                                                1, and nothing beside it

  Order is kept where it matters: a command waits for every command that arrived before it and names one of
  the same photos, when one of the two changes the photo (lanes write, ui, alone). Two reads or renders of one
  photo run together. So "write, then render" on one photo always renders the written state, whoever sent them.

  Fast commands (hello, ping, bye, status) do not come through here.

  The scheduling pass runs in a task (never in the socket callback); a failure in it is logged and never
  stops the lanes. Pure Lua besides LrTasks: server/test/lanes.test.ts runs this file in a Lua VM.
]]

local LrTasks = import 'LrTasks'

local Log = require 'Log.lua'

local Queue = {}

Queue.LANES = {
  read = { limit = 8 },
  render = { limit = 4 },
  write = { limit = 2, writer = true },
  ui = { limit = 1, writer = true },
  alone = { limit = 1, writer = true, alone = true },
}
Queue.DEFAULT_LANE = 'alone'

local waiting = {} -- jobs not started, in arrival order
local running = {} -- jobs in flight
local counts = {} -- lane → jobs in flight
local pumping = false
local again = false
local serial = false

local function spec(job)
  return Queue.LANES[job.lane] or Queue.LANES[Queue.DEFAULT_LANE]
end

local function shares(a, b)
  if type(a.photos) ~= 'table' or type(b.photos) ~= 'table' then
    return false
  end
  for key in pairs(a.photos) do
    if b.photos[key] then
      return true
    end
  end
  return false
end

--- Must `job` wait for `earlier` (arrived before it, not finished)?
local function conflicts(job, earlier)
  local mine, theirs = spec(job), spec(earlier)
  if mine.alone or theirs.alone then
    return true
  end
  if not (mine.writer or theirs.writer) then
    return false
  end
  return shares(job, earlier)
end

--- Fills job.lane and job.photos once, in a task (the command files are read there).
local function classify(job)
  job.classified = true
  if type(job.classify) == 'function' then
    local ok, lane, photos = LrTasks.pcall(job.classify)
    if ok then
      job.lane, job.photos = lane, photos
    else
      Log.warn('lanes: cannot classify "%s": %s', tostring(job.name), tostring(lane))
    end
  end
  if serial or type(job.lane) ~= 'string' or not Queue.LANES[job.lane] then
    job.lane = Queue.DEFAULT_LANE
  end
end

local pump

local function finish(job)
  for index, other in ipairs(running) do
    if other == job then
      table.remove(running, index)
      break
    end
  end
  counts[job.lane] = math.max(0, (counts[job.lane] or 1) - 1)
end

local function start(job)
  running[#running + 1] = job
  counts[job.lane] = (counts[job.lane] or 0) + 1
  LrTasks.startAsyncTask(function()
    local ok, err = LrTasks.pcall(job.fn, job)
    if not ok then
      Log.error('task "%s" interrupted: %s', tostring(job.name), tostring(err))
    end
    finish(job)
    pump()
  end, 'ClaudeBridge.' .. tostring(job.name))
end

local function pass()
  local index = 1
  while index <= #waiting do
    local job = waiting[index]
    if not job.classified then
      classify(job)
    end
    local free = (counts[job.lane] or 0) < spec(job).limit
    if free then
      for _, other in ipairs(running) do
        if conflicts(job, other) then
          free = false
          break
        end
      end
    end
    if free then
      for earlier = 1, index - 1 do
        if conflicts(job, waiting[earlier]) then
          free = false
          break
        end
      end
    end
    if free then
      table.remove(waiting, index)
      start(job)
    else
      index = index + 1
    end
  end
end

--- Starts every command that may run now. Safe to call from several tasks: one pass at a time.
pump = function()
  if pumping then
    again = true
    return
  end
  pumping = true
  local rounds = 0
  repeat
    again = false
    rounds = rounds + 1
    local ok, err = LrTasks.pcall(pass)
    if not ok then
      Log.error('lanes: scheduling pass failed: %s', tostring(err))
    end
  until not again or rounds >= 50
  pumping = false
end

--- job: { name, fn(job), classify() → lane, photos (set of photo keys) }. Returns at once.
function Queue.push(job)
  job.classified = false
  waiting[#waiting + 1] = job
  LrTasks.startAsyncTask(pump, 'ClaudeBridge.lanes')
end

--- true: every command runs alone, in arrival order (the behaviour before lanes). For a problem in the field:
--- an empty file named ".serial" in the plugin folder turns it on (Config.serial()).
function Queue.setSerial(value)
  serial = value == true
end

--- Number of commands waiting or running.
function Queue.length()
  return #waiting + #running
end

--- { waiting = n, running = { name… }, serial }
function Queue.describe()
  local names = {}
  for index, job in ipairs(running) do
    names[index] = tostring(job.name)
  end
  return { waiting = #waiting, running = names, serial = serial }
end

--- First running command, as before lanes (kept for callers that show one name).
function Queue.current()
  return running[1] and running[1].name or nil
end

return Queue
