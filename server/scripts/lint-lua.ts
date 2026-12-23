/**
 * Checks the plugin Lua code without an interpreter:
 * - Lua 5.1 syntax (luaparse, then the SDK luac 5.1.5 when present);
 * - assignments to global variables (a frequent source of bugs in Lightroom);
 * - reads of unknown globals (typo in a name, function missing from Lightroom);
 * - every Lightroom function called exists in the SDK API reference.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import luaparse from 'luaparse';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pluginDir = join(repo, 'plugin');

/** Globals a Lightroom plugin is allowed to define. */
const ALLOWED_GLOBALS = new Set<string>([]);

/**
 * Globals readable in Lightroom Classic (SDK guide, "Using built-in Lua features"):
 * the Lua functions and namespaces available, plus those added by Lightroom.
 * setfenv, getfenv, module, collectgarbage… are missing from Lightroom: left out on purpose.
 */
const KNOWN_GLOBALS = new Set<string>([
  'assert', 'dofile', 'error', 'getmetatable', 'ipairs', 'load', 'loadfile', 'loadstring', 'next',
  'pairs', 'pcall', 'rawequal', 'rawget', 'rawset', 'select', 'setmetatable', 'tonumber', 'tostring',
  'type', 'unpack', 'io', 'math', 'string', 'table', 'os', 'coroutine', 'debug', '_G', '_VERSION',
  'import', 'require', '_PLUGIN', 'LOC', 'WIN_ENV', 'MAC_ENV'
]);

/** Third-party files checked for syntax only. */
const SYNTAX_ONLY = [/[\\/]json\.lua$/];

function walk(dir: string): string[] {
  let out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out = out.concat(walk(full));
    else if (entry.endsWith('.lua')) out.push(full);
  }
  return out;
}

interface Node {
  type: string;
  [key: string]: unknown;
}

type Visitor = (node: Node, parent: Node | undefined, key: string | undefined) => void;

function visit(node: unknown, fn: Visitor, parent?: Node, key?: string): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) visit(child, fn, parent, key);
    return;
  }
  const n = node as Node;
  if (typeof n.type === 'string') fn(n, parent, key);
  for (const [childKey, value] of Object.entries(n)) {
    // `globals` (added by luaparse with scope: true) repeats nodes already visited.
    if (childKey === 'loc' || childKey === 'range' || childKey === 'globals') continue;
    visit(value, fn, typeof n.type === 'string' ? n : parent, childKey);
  }
}

function lineOf(node: Node): number | string {
  return (node.loc as { start: { line: number } } | undefined)?.start.line ?? '?';
}

const luac = join(repo, 'docs', 'lr-sdk', 'Lua Compiler', 'win', 'luac.exe');
const haveLuac = existsSync(luac);

/**
 * API reference (docs/lr-sdk/API Reference/modules/*.html): every documented function
 * has an anchor `name="LrTasks.sleep"` (namespace) or `name="catalog:getPath"` (method).
 */
const apiDir = join(repo, 'docs', 'lr-sdk', 'API Reference', 'modules');
const haveApi = existsSync(apiDir);
const namespaceMembers = new Map<string, Set<string>>();
const sdkMethods = new Set<string>();
if (haveApi) {
  for (const entry of readdirSync(apiDir)) {
    if (!entry.endsWith('.html')) continue;
    const html = readFileSync(join(apiDir, entry), 'utf8');
    for (const m of html.matchAll(/name="([A-Za-z_]\w*)([.:])([A-Za-z_]\w*)"/g)) {
      const [, owner, sep, member] = m as unknown as [string, string, string, string];
      if (sep === ':') sdkMethods.add(member);
      else if (owner.startsWith('Lr')) {
        if (!namespaceMembers.has(owner)) namespaceMembers.set(owner, new Set());
        namespaceMembers.get(owner)?.add(member);
      }
    }
  }
}
/** Lua methods callable with `:` (strings and io files). */
const LUA_METHODS = new Set<string>([
  'byte', 'find', 'format', 'gmatch', 'gsub', 'len', 'lower', 'match', 'rep', 'reverse', 'sub', 'upper',
  'close', 'flush', 'lines', 'read', 'seek', 'setvbuf', 'write'
]);

function stringValue(node: Node | undefined): string | undefined {
  if (!node || node.type !== 'StringLiteral') return undefined;
  if (typeof node.value === 'string') return node.value;
  const raw = node.raw as string;
  return raw.slice(1, -1);
}

/** `import 'LrX'` or `ctx.import 'LrX'` → 'LrX'. */
function importedNamespace(node: Node | undefined): string | undefined {
  if (!node) return undefined;
  const base = node.base as Node | undefined;
  const isImport =
    (base?.type === 'Identifier' && base.name === 'import') ||
    (base?.type === 'MemberExpression' && (base.identifier as Node).name === 'import');
  if (!isImport) return undefined;
  if (node.type === 'StringCallExpression') return stringValue(node.argument as Node);
  if (node.type === 'CallExpression') return stringValue((node.arguments as Node[])[0]);
  return undefined;
}
const files = walk(pluginDir);
let errors = 0;
let warnings = 0;

for (const file of files) {
  const rel = relative(repo, file);
  const code = readFileSync(file, 'utf8').replace(/^﻿/, '');
  let ast: unknown;
  try {
    ast = luaparse.parse(code, { luaVersion: '5.1', locations: true, scope: true, comments: false });
  } catch (error) {
    const e = error as { line?: number; column?: number; message: string };
    console.error(`${rel}:${e.line ?? '?'}:${e.column ?? '?'}  ERROR  ${e.message}`);
    errors += 1;
    continue;
  }
  if (haveLuac) {
    const run = spawnSync(luac, ['-p', file], { encoding: 'utf8' });
    if (run.status !== 0) {
      console.error(`${rel}  ERROR luac  ${(run.stderr || run.stdout).trim()}`);
      errors += 1;
      continue;
    }
  }
  if (SYNTAX_ONLY.some((re) => re.test(file))) continue;

  const assigned = new Set<Node>();
  visit(ast, (node) => {
    const targets: Node[] = [];
    if (node.type === 'AssignmentStatement') targets.push(...((node.variables as Node[]) ?? []));
    if (node.type === 'FunctionDeclaration' && node.isLocal === false && node.identifier) {
      targets.push(node.identifier as Node);
    }
    for (const target of targets) {
      if (target.type !== 'Identifier' || target.isLocal) continue;
      assigned.add(target);
      const name = target.name as string;
      if (ALLOWED_GLOBALS.has(name)) continue;
      console.error(`${rel}:${lineOf(target)}  WARNING  assignment to global "${name}" (missing local?)`);
      warnings += 1;
    }
  });

  visit(ast, (node, parent, key) => {
    if (node.type !== 'Identifier' || node.isLocal || assigned.has(node)) return;
    // `a.b` / `a:b`: b is not a variable; `{ b = 1 }`: b is a key.
    if (parent?.type === 'MemberExpression' && key === 'identifier') return;
    if (parent?.type === 'TableKeyString' && key === 'key') return;
    const name = node.name as string;
    if (KNOWN_GLOBALS.has(name) || ALLOWED_GLOBALS.has(name)) return;
    console.error(`${rel}:${lineOf(node)}  WARNING  read of unknown global "${name}" (typo? missing local?)`);
    warnings += 1;
  });

  if (!haveApi) continue;

  // Lightroom functions: every `LrX.member` and every `object:method()` must exist in the reference.
  const imports = new Map<string, string>();
  visit(ast, (node) => {
    if (node.type !== 'LocalStatement') return;
    const variables = node.variables as Node[];
    const init = (node.init as Node[]) ?? [];
    variables.forEach((variable, index) => {
      const ns = importedNamespace(init[index]);
      if (ns) imports.set(variable.name as string, ns);
    });
  });
  visit(ast, (node) => {
    if (node.type !== 'MemberExpression') return;
    const base = node.base as Node;
    const member = (node.identifier as Node).name as string;
    if (node.indexer === ':') {
      if (!sdkMethods.has(member) && !LUA_METHODS.has(member)) {
        console.error(`${rel}:${lineOf(node)}  WARNING  method ":${member}()" missing from the SDK reference`);
        warnings += 1;
      }
      return;
    }
    if (base.type !== 'Identifier') return;
    const ns = imports.get(base.name as string);
    if (!ns) return;
    const members = namespaceMembers.get(ns);
    if (!members) {
      console.error(`${rel}:${lineOf(node)}  WARNING  namespace "${ns}" missing from the SDK reference`);
      warnings += 1;
    } else if (!members.has(member)) {
      console.error(`${rel}:${lineOf(node)}  WARNING  "${ns}.${member}" missing from the SDK reference`);
      warnings += 1;
    }
  });
}

const tools = [haveLuac ? 'luac 5.1.5 + luaparse' : 'luaparse only', haveApi ? 'API checked' : 'API not checked (SDK missing)'];
console.log(
  `${tools.join(', ')} — ${files.length} Lua file(s): ${errors} error(s), ${warnings} warning(s).`
);
process.exitCode = errors > 0 || warnings > 0 ? 1 : 0;
