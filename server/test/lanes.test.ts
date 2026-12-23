/**
 * The plugin's lanes (plugin/ClaudeBridge.lrplugin/Queue.lua), run for real in a Lua VM (fengari, Lua 5.3; the
 * file is plain Lua 5.1 besides LrTasks). Each plugin task is a coroutine here: a command "runs" until the test
 * lets it end, so what runs beside what is exact.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const { lua, lauxlib, lualib, to_luastring } = require('fengari') as any;

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin', 'ClaudeBridge.lrplugin');

const HARNESS = `
local ready, parked, log = {}, {}, {}
problems = {}
local Tasks = {
  startAsyncTask = function(fn) ready[#ready + 1] = coroutine.create(fn) end,
  pcall = pcall,
}
function import(name)
  if name == 'LrTasks' then return Tasks end
  error('unexpected import ' .. tostring(name))
end
package.preload['Log.lua'] = function()
  local function note(format, ...) problems[#problems + 1] = string.format(format, ...) end
  return { warn = note, error = note, info = function() end, debug = function() end }
end
Queue = QUEUE_CHUNK()

local function drain()
  while #ready > 0 do
    local co = table.remove(ready, 1)
    local ok, err = coroutine.resume(co)
    if not ok then problems[#problems + 1] = 'task died: ' .. tostring(err) end
  end
end

--- photos: "1,2" ; lane "" = none named ; fail = "classify" | "run" | nil
function push(name, lane, photos, fail)
  local set = {}
  for key in (photos or ''):gmatch('[^,]+') do set[key] = true end
  Queue.push {
    name = name,
    classify = function()
      if fail == 'classify' then error('cannot read the command files') end
      if lane == '' then return nil, set end
      return lane, set
    end,
    fn = function()
      log[#log + 1] = '+' .. name
      if fail == 'run' then error('boom') end
      parked[name] = coroutine.running()
      coroutine.yield()
      log[#log + 1] = '-' .. name
    end,
  }
  drain()
end

function finish(name)
  local co = parked[name]
  if not co then error('not running: ' .. name) end
  parked[name] = nil
  ready[#ready + 1] = co
  drain()
end

function events()
  local out = table.concat(log, ' ')
  log = {}
  return out
end

function state()
  local d = Queue.describe()
  table.sort(d.running)
  return table.concat(d.running, ',') .. ' | waiting ' .. d.waiting .. ' | length ' .. Queue.length()
end
`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let L: any;

/** Runs Lua statements, then returns the value of `expr` as text. */
function run(statements: string, expr = 'events()'): string {
  const status = lauxlib.luaL_dostring(L, to_luastring(`${statements}\nreturn ${expr}`));
  const text = lua.lua_tojsstring(L, -1);
  lua.lua_settop(L, 0);
  if (status !== 0) throw new Error(`Lua: ${text}`);
  return text ?? '';
}

const push = (name: string, lane: string, photos = '', fail = ''): string =>
  run(`push('${name}', '${lane}', '${photos}', ${fail ? `'${fail}'` : 'nil'})`);
const finish = (name: string): string => run(`finish('${name}')`);
const state = (): string => run('', 'state()');
const problems = (): string => run('', "table.concat(problems, ' / ')");

beforeEach(() => {
  L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  const source = readFileSync(join(pluginDir, 'Queue.lua'), 'utf8');
  const loaded = lauxlib.luaL_loadbuffer(L, to_luastring(source), null, to_luastring('=Queue.lua'));
  if (loaded !== 0) throw new Error(`Queue.lua: ${lua.lua_tojsstring(L, -1)}`);
  lua.lua_setglobal(L, to_luastring('QUEUE_CHUNK'));
  const status = lauxlib.luaL_dostring(L, to_luastring(HARNESS));
  if (status !== 0) throw new Error(`harness: ${lua.lua_tojsstring(L, -1)}`);
});

describe('plugin lanes (Queue.lua)', () => {
  it('runs reads beside a render, a write and a Develop command on other photos', () => {
    expect(push('denoise', 'ui', '1')).toBe('+denoise');
    expect(push('render', 'render', '2')).toBe('+render');
    expect(push('write', 'write', '3')).toBe('+write');
    expect(push('read', 'read', '4')).toBe('+read');
    expect(state()).toBe('denoise,read,render,write | waiting 0 | length 4');
    expect(finish('read')).toBe('-read');
    expect(finish('denoise')).toBe('-denoise');
    expect(problems()).toBe('');
  });

  it('keeps arrival order on one photo when one of the two changes it', () => {
    expect(push('write-a', 'write', '7')).toBe('+write-a');
    expect(push('render-a', 'render', '7')).toBe('');
    expect(push('read-a', 'read', '7')).toBe('');
    // Another photo is not held back.
    expect(push('read-b', 'read', '8')).toBe('+read-b');
    expect(finish('write-a')).toBe('-write-a +render-a +read-a');
  });

  it('lets two reads or renders of one photo run together, and makes the next write wait for both', () => {
    expect(push('render-1', 'render', '7')).toBe('+render-1');
    expect(push('read-1', 'read', '7')).toBe('+read-1');
    expect(push('write-1', 'write', '7')).toBe('');
    // A read that arrived after the write waits for it: the write is never starved.
    expect(push('read-2', 'read', '7')).toBe('');
    expect(finish('render-1')).toBe('-render-1');
    expect(finish('read-1')).toBe('-read-1 +write-1');
    expect(finish('write-1')).toBe('-write-1 +read-2');
  });

  it('holds each lane to its limit and starts the next in arrival order', () => {
    const limit = Number(run('', 'Queue.LANES.render.limit'));
    expect(limit).toBe(4);
    for (let i = 1; i <= limit; i++) expect(push(`r${i}`, 'render', String(i))).toBe(`+r${i}`);
    expect(push('r5', 'render', '50')).toBe('');
    expect(push('r6', 'render', '60')).toBe('');
    expect(finish('r2')).toBe('-r2 +r5');
    expect(finish('r1')).toBe('-r1 +r6');
  });

  it('runs one Develop command at a time, and a waiting one does not hold a later one on another photo', () => {
    expect(push('read-x', 'read', '1')).toBe('+read-x');
    // Waits for the read of its photo.
    expect(push('spots', 'ui', '1')).toBe('');
    // Arrived later, other photo: takes the Develop lane now.
    expect(push('denoise', 'ui', '2')).toBe('+denoise');
    expect(finish('read-x')).toBe('-read-x');
    expect(state()).toBe('denoise | waiting 1 | length 2');
    expect(finish('denoise')).toBe('-denoise +spots');
  });

  it('runs a command that names no lane alone: it waits for everything before it and holds everything after', () => {
    expect(push('read-1', 'read', '1')).toBe('+read-1');
    expect(push('probe', '', '')).toBe('');
    expect(push('read-2', 'read', '2')).toBe('');
    expect(finish('read-1')).toBe('-read-1 +probe');
    expect(state()).toBe('probe | waiting 1 | length 2');
    expect(finish('probe')).toBe('-probe +read-2');
  });

  it('treats an unknown lane name as alone', () => {
    expect(push('odd', 'turbo', '1')).toBe('+odd');
    expect(push('read', 'read', '2')).toBe('');
    expect(finish('odd')).toBe('-odd +read');
  });

  it('writes on different photos overlap up to the write limit; without photos nothing orders them', () => {
    expect(push('w1', 'write', '1')).toBe('+w1');
    expect(push('w2', 'write', '2')).toBe('+w2');
    expect(push('w3', 'write', '3')).toBe('');
    expect(push('collection', 'write', '')).toBe('');
    expect(finish('w1')).toBe('-w1 +w3');
    expect(finish('w2')).toBe('-w2 +collection');
  });

  it('goes on after a command that throws, and after command files that cannot be read', () => {
    expect(push('bad', 'write', '1', 'run')).toBe('+bad');
    expect(state()).toBe(' | waiting 0 | length 0');
    // Unclassified: runs alone, and the lanes go on.
    expect(push('unreadable', 'read', '1', 'classify')).toBe('+unreadable');
    expect(push('read', 'read', '2')).toBe('');
    expect(finish('unreadable')).toBe('-unreadable +read');
    expect(problems()).toContain('boom');
    expect(problems()).toContain('cannot classify');
  });

  it('serial mode puts every command back in one queue', () => {
    run('Queue.setSerial(true)', "''");
    expect(push('a', 'read', '1')).toBe('+a');
    expect(push('b', 'read', '2')).toBe('');
    expect(push('c', 'render', '3')).toBe('');
    expect(finish('a')).toBe('-a +b');
    expect(finish('b')).toBe('-b +c');
    expect(finish('c')).toBe('-c');
    run('Queue.setSerial(false)', "''");
    expect(push('d', 'read', '4')).toBe('+d');
    expect(push('e', 'render', '5')).toBe('+e');
  });

  it('empties a long mixed backlog without losing or repeating a command', () => {
    const lanes = ['read', 'render', 'write', 'ui', 'read', 'read', 'render', ''];
    const started: string[] = [];
    const names: string[] = [];
    for (let i = 0; i < 60; i++) {
      const name = `c${i}`;
      names.push(name);
      const out = push(name, lanes[i % lanes.length]!, String(i % 5));
      started.push(...out.split(' ').filter((e) => e.startsWith('+')).map((e) => e.slice(1)));
    }
    const ended = new Set<string>();
    let guard = 0;
    while (ended.size < names.length && guard++ < 500) {
      const next = started.find((name) => !ended.has(name));
      if (!next) throw new Error(`nothing running, ${names.length - ended.size} commands left: ${state()}`);
      ended.add(next);
      const out = finish(next);
      started.push(...out.split(' ').filter((e) => e.startsWith('+')).map((e) => e.slice(1)));
    }
    expect(ended.size).toBe(60);
    expect(new Set(started).size).toBe(60);
    expect(started.length).toBe(60);
    expect(state()).toBe(' | waiting 0 | length 0');
    expect(problems()).toBe('');
  });
});

describe('lane of each plugin command', () => {
  const files = ['catalog', 'collections', 'crop', 'develop', 'enhance', 'export', 'library', 'masks', 'metadata', 'presets',
    'preview', 'profiles', 'remove', 'retouch', 'snapshots'];
  const LANES = new Set(['read', 'render', 'write', 'ui', 'alone']);

  it('every command file names lanes that exist, for commands it defines', () => {
    for (const file of files) {
      const source = readFileSync(join(pluginDir, 'commands', `${file}.lua`), 'utf8');
      const block = /commands\._lanes = \{([\s\S]*?)\n\}/.exec(source);
      expect(block, `${file}.lua has no _lanes`).not.toBeNull();
      const defined = new Set([...source.matchAll(/^function commands\.(\w+)\(/gm)].map((m) => m[1]));
      const named = [...block![1]!.matchAll(/(\w+) = (?:'(\w+)'|function)/g)];
      expect(named.length).toBeGreaterThan(0);
      for (const [, name, lane] of named) {
        expect(defined.has(name), `${file}.lua: _lanes names "${name}", which it does not define`).toBe(true);
        if (lane) expect(LANES.has(lane), `${file}.lua: unknown lane "${lane}"`).toBe(true);
      }
    }
  });

  it('a command that uses the Develop module or the selection is never in a lane that runs beside others of its kind', () => {
    // Read from the sources: a command whose own body calls Develop.ensure or Photos.select must be "ui" or alone.
    for (const file of files) {
      const source = readFileSync(join(pluginDir, 'commands', `${file}.lua`), 'utf8');
      const lanes = new Map([...(/commands\._lanes = \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '').matchAll(/(\w+) = '(\w+)'/g)].map((m) => [m[1]!, m[2]!]));
      const bodies = source.split(/\n(?=function commands\.)/).slice(1);
      for (const body of bodies) {
        const name = /^function commands\.(\w+)\(/.exec(body)![1]!;
        const end = body.search(/\nend\n/);
        const own = end > 0 ? body.slice(0, end) : body;
        if (/Develop\.ensure\(|Photos\.select\(|LrDevelopController\.|switchToModule/.test(own)) {
          const lane = lanes.get(name) ?? 'alone';
          expect(['ui', 'alone'], `${file}.lua ${name} drives the Lightroom interface but is in lane "${lane}"`).toContain(lane);
        }
      }
    }
  });
});
