/**
 * Lookup, validation and clamping of Develop settings.
 *
 * Lightroom stores out-of-range values as they are on photos that are not active in Develop, so every
 * value is clamped here before it reaches the plugin.
 */
import { LrError } from '../lr/errors.js';
import { GROUPS, PARAMS, type Group, type ParamDef } from './definitions.js';
import { swatchesText } from './point-color.js';
import { RANGE_TABLE, type ParamRange } from './ranges.generated.js';

export type SettingValue = number | string | boolean | number[];
export type Settings = Record<string, SettingValue>;

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const byKey = new Map<string, ParamDef>();
const byName = new Map<string, ParamDef>();
for (const def of PARAMS) {
  byKey.set(def.key, def);
  // First definition wins: `Saturation` stays the Basic panel slider, not an alias of another one.
  for (const name of [def.key, def.controller, def.label, ...def.aliases]) {
    const id = normalize(name);
    if (!byName.has(id)) byName.set(id, def);
  }
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        previous + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
      previous = current;
    }
  }
  return row[b.length] as number;
}

/** The setting keys whose names are closest to `name`. */
export function suggest(name: string, count = 3): string[] {
  const wanted = normalize(name);
  const scored = new Map<string, number>();
  for (const [id, def] of byName) {
    let score = distance(wanted, id);
    if (wanted.length >= 3 && (id.includes(wanted) || wanted.includes(id))) score = Math.min(score, 1);
    const best = scored.get(def.key);
    if (best === undefined || score < best) scored.set(def.key, score);
  }
  return [...scored.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, count)
    .map(([key]) => key);
}

/** Finds a setting by key, controller name, label or alias (case and punctuation ignored). */
export function findParam(name: string): ParamDef | undefined {
  return byKey.get(name) ?? byName.get(normalize(name));
}

export function resolveParam(name: string): ParamDef {
  const def = findParam(name);
  if (def) return def;
  throw new LrError(
    'INVALID_PARAMS',
    `Unknown Develop setting "${name}". Closest names: ${suggest(name).join(', ')}. Use get_param_range without a name to list them all.`
  );
}

export function rangeOf(def: ParamDef): ParamRange | undefined {
  return RANGE_TABLE.ranges[def.controller];
}

/** Group of any settings key, known or not. */
export function groupOf(key: string): Group {
  return byKey.get(key)?.group ?? 'other';
}

export function parseGroups(names: readonly string[]): Group[] {
  const out: Group[] = [];
  for (const name of names) {
    const found = GROUPS.find((g) => normalize(g) === normalize(name));
    if (!found) throw new LrError('INVALID_PARAMS', `Unknown settings group "${name}". Groups: ${GROUPS.join(', ')}.`);
    if (!out.includes(found)) out.push(found);
  }
  return out;
}

export function keysOfGroups(groups: readonly Group[]): string[] {
  return PARAMS.filter((p) => groups.includes(p.group)).map((p) => p.key);
}

export interface Clamped {
  key: string;
  requested: number;
  used: number;
  min: number;
  max: number;
}

function clampNumber(def: ParamDef, value: number, clamped: Clamped[]): number {
  const range = rangeOf(def);
  if (!range) return value;
  const used = Math.min(range.max, Math.max(range.min, value));
  if (used !== value) clamped.push({ key: def.key, requested: value, used, min: range.min, max: range.max });
  return used;
}

function checkCurve(def: ParamDef, value: unknown): number[] {
  const flat = Array.isArray(value) ? value.flat() : undefined;
  if (!flat || flat.length < 4 || flat.length % 2 !== 0 || !flat.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new LrError(
      'INVALID_PARAMS',
      `${def.key} must be a list of points [x1, y1, x2, y2, …] with at least 2 points, values 0–255 (e.g. [0, 0, 255, 255]).`
    );
  }
  const points = flat as number[];
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i] as number;
    const y = points[i + 1] as number;
    if (x < 0 || x > 255 || y < 0 || y > 255) {
      throw new LrError('INVALID_PARAMS', `${def.key}: curve values must stay within 0–255.`);
    }
    if (i >= 2 && x <= (points[i - 2] as number)) {
      throw new LrError('INVALID_PARAMS', `${def.key}: curve points must go from left to right (increasing x).`);
    }
  }
  return points;
}

function notWritable(def: ParamDef): LrError {
  const how =
    def.group === 'crop'
      ? 'Use set_crop.'
      : def.group === 'masks'
        ? 'Masks are edited with the mask tools.'
        : 'It can only be read.';
  return new LrError('INVALID_PARAMS', `${def.key} cannot be written with set_develop_settings. ${how}`);
}

/** Checks one value for a setting; numbers are clamped (and recorded in `clamped`). */
export function checkValue(def: ParamDef, value: unknown, clamped: Clamped[]): SettingValue {
  if (!def.writable) throw notWritable(def);
  switch (def.type) {
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new LrError('INVALID_PARAMS', `${def.key} expects a number.`);
      }
      return clampNumber(def, value, clamped);
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw new LrError('INVALID_PARAMS', `${def.key} expects true or false.`);
      return value;
    }
    case 'string': {
      if (typeof value !== 'string' || value === '') throw new LrError('INVALID_PARAMS', `${def.key} expects a text value.`);
      if (def.values) {
        const match = def.values.find((v) => normalize(v) === normalize(value));
        if (!match) {
          throw new LrError('INVALID_PARAMS', `${def.key} must be one of: ${def.values.join(', ')}.`);
        }
        return match;
      }
      return value;
    }
    case 'curve':
      return checkCurve(def, value);
    default:
      throw notWritable(def);
  }
}

export interface Resolved {
  settings: Settings;
  clamped: Clamped[];
  /** Settings added by the bridge because another one needs them (e.g. WhiteBalance = Custom). */
  added: string[];
}

function addDependencies(settings: Settings, added: string[]): void {
  // A hand-set temperature or tint only makes sense with the "Custom" white balance.
  if ((settings.Temperature !== undefined || settings.Tint !== undefined) && settings.WhiteBalance === undefined) {
    settings.WhiteBalance = 'Custom';
    added.push('WhiteBalance');
  }
}

/** Absolute values: `{ "Exposure": 0.3, "Orange saturation": -10 }` → checked settings keyed by settings key. */
export function resolveSettings(input: Record<string, unknown>): Resolved {
  const settings: Settings = {};
  const clamped: Clamped[] = [];
  const seen = new Map<string, string>();
  for (const [name, value] of Object.entries(input)) {
    const def = resolveParam(name);
    const first = seen.get(def.key);
    if (first !== undefined) {
      throw new LrError('INVALID_PARAMS', `"${first}" and "${name}" are the same setting (${def.key}).`);
    }
    seen.set(def.key, name);
    settings[def.key] = checkValue(def, value, clamped);
  }
  const added: string[] = [];
  addDependencies(settings, added);
  return { settings, clamped, added };
}

/** Relative changes: `{ "Exposure": 0.3 }` → deltas keyed by settings key. Numbers only. */
export function resolveDeltas(input: Record<string, unknown>): Record<string, number> {
  const deltas: Record<string, number> = {};
  for (const [name, value] of Object.entries(input)) {
    const def = resolveParam(name);
    if (!def.writable) throw notWritable(def);
    if (def.type !== 'number') {
      throw new LrError('INVALID_PARAMS', `${def.key} is not a slider: give it an absolute value in "set".`);
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new LrError('INVALID_PARAMS', `${def.key} expects a number (the change to apply).`);
    }
    if (deltas[def.key] !== undefined) {
      throw new LrError('INVALID_PARAMS', `${def.key} is given twice in "adjust".`);
    }
    deltas[def.key] = value;
  }
  return deltas;
}

/** Applies deltas to the current values of one photo, then clamps. */
export function applyDeltas(current: Record<string, unknown>, deltas: Record<string, number>): Resolved {
  const settings: Settings = {};
  const clamped: Clamped[] = [];
  for (const [key, delta] of Object.entries(deltas)) {
    const def = resolveParam(key);
    const now = current[key];
    if (typeof now !== 'number') {
      throw new LrError('INVALID_PARAMS', `${key} has no numeric value on this photo: give it an absolute value in "set".`);
    }
    // Avoids 0.1 + 0.2 = 0.30000000000000004 in the history and the readback.
    settings[key] = clampNumber(def, Math.round((now + delta) * 1000) / 1000, clamped);
  }
  const added: string[] = [];
  addDependencies(settings, added);
  return { settings, clamped, added };
}

function trim(value: number): string {
  return String(Math.round(value * 100) / 100);
}

/** `+15`, `-0.3`, `5500`, `Custom`, `4 points`. */
export function formatValue(key: string, value: unknown): string {
  if (typeof value === 'number') {
    const def = byKey.get(key);
    const range = def ? rangeOf(def) : undefined;
    const signed = range !== undefined && range.min < 0;
    return signed && value > 0 ? `+${trim(value)}` : trim(value);
  }
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (key === 'PointColors') return swatchesText(value);
  if (Array.isArray(value)) {
    const flat = value.flat();
    if (flat.length === 0) return 'none';
    return flat.every((n) => typeof n === 'number') ? `${flat.length / 2} points` : `list (${value.length})`;
  }
  if (value !== null && typeof value === 'object') {
    // The profile ("Look") table: show its name.
    const name = (value as Record<string, unknown>).Name;
    return typeof name === 'string' ? name : 'table';
  }
  if (value === undefined || value === null) return '—';
  return String(value);
}

/** Short name of a setting for texts: the label when known, else the key. */
export function labelOf(key: string): string {
  return byKey.get(key)?.label ?? key;
}

/** `Exposure +0.3, Shadows +20, Orange saturation -10 (+2 more)` — used for history names. */
export function summarize(settings: Record<string, unknown>, max = 3): string {
  const entries = Object.entries(settings);
  const shown = entries.slice(0, max).map(([key, value]) => `${labelOf(key)} ${formatValue(key, value)}`);
  const more = entries.length - shown.length;
  return shown.join(', ') + (more > 0 ? ` (+${more} more)` : '');
}

/** True when two setting values are the same for a readback (numbers within a slider step). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 0.006;
  if (Array.isArray(a) && Array.isArray(b)) {
    const fa = a.flat();
    const fb = b.flat();
    return fa.length === fb.length && fa.every((v, i) => sameValue(v, fb[i]));
  }
  return a === b;
}
