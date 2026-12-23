/**
 * Reads the real slider ranges from Lightroom and rewrites src/params/ranges.generated.ts.
 *
 *   npm run gen:params -- <photoId>             (ranges only; nothing is written to the photo)
 *   npm run gen:params -- <photoId> --defaults  (also the default values)
 *
 * Lightroom switches to Develop on that photo. With --defaults the photo is reset for a moment and then
 * restored, so the plugin only accepts a virtual copy.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { LrClient } from '../src/lr/client.js';
import { silentLogger } from '../src/log.js';
import { controllerNames } from '../src/params/definitions.js';
import { RANGE_TABLE, type ParamRange, type RangeTable } from '../src/params/ranges.generated.js';

const AS_SHOT = new Set(['Temperature', 'Tint']);
const MARKER = 'export const RANGE_TABLE: RangeTable = ';
const target = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'src', 'params', 'ranges.generated.ts');

const argv = process.argv.slice(2);
const withDefaults = argv.includes('--defaults');
const idArg = argv.find((a) => !a.startsWith('--'));
if (!idArg) {
  console.error('Usage: npm run gen:params -- <photoId> [--defaults]');
  process.exit(2);
}
const id: number | string = /^\d+$/.test(idArg) ? Number(idArg) : idArg;

interface Dump {
  photo?: { id?: number; fileName?: string; format?: string; virtualCopy?: boolean };
  processVersion?: string;
  ranges: Record<string, { min?: number; max?: number; value?: unknown; default?: unknown; type?: string }>;
  failed?: string[];
  restored?: boolean;
}

const client = new LrClient({ ...loadConfig(), log: silentLogger, clientName: 'clb-gen-params', clientVersion: '0' });
try {
  const names = [...new Set(controllerNames())];
  const dump = await client.request<Dump>('dump_param_ranges', { id, params: names, defaults: withDefaults }, { timeoutMs: 40_000 });
  const ranges: Record<string, ParamRange> = {};
  const unverified: string[] = [];
  for (const name of names) {
    const read = dump.ranges[name];
    const previous = RANGE_TABLE.ranges[name];
    if (read && typeof read.min === 'number' && typeof read.max === 'number') {
      const entry: ParamRange = { min: read.min, max: read.max };
      const fallback = AS_SHOT.has(name) ? undefined : previous?.default;
      // Temperature and tint reset to the photo's as-shot values: not a default worth keeping.
      if (AS_SHOT.has(name)) delete entry.default;
      else if (typeof read.default === 'number') entry.default = read.default;
      else if (fallback !== undefined) entry.default = fallback;
      ranges[name] = entry;
      if (previous && (previous.min !== entry.min || previous.max !== entry.max || previous.default !== entry.default)) {
        console.log(`changed  ${name}: ${JSON.stringify(previous)} → ${JSON.stringify(entry)}`);
      }
    } else if (previous) {
      ranges[name] = previous;
      unverified.push(name);
    } else {
      console.log(`no range ${name}`);
    }
  }
  const table: RangeTable = {
    source: 'lightroom',
    lrVersion: client.session?.lrVersion,
    processVersion: dump.processVersion,
    photoFormat: dump.photo?.format,
    generatedAt: new Date().toISOString().slice(0, 10),
    ranges
  };
  if (unverified.length > 0) table.unverified = unverified;
  table.defaultsRead = withDefaults;

  const source = readFileSync(target, 'utf8');
  const at = source.indexOf(MARKER);
  if (at < 0) throw new Error(`Marker not found in ${target}`);
  writeFileSync(target, `${source.slice(0, at)}${MARKER}${JSON.stringify(table, null, 2)};\n`);

  console.log(
    `${Object.keys(ranges).length} ranges written to ${target} (photo #${dump.photo?.id ?? '?'} ${dump.photo?.fileName ?? ''}, ` +
      `process version ${dump.processVersion ?? '?'}).`
  );
  if (unverified.length > 0) console.log(`Kept from the previous table (Lightroom gave no range): ${unverified.join(', ')}`);
  if (dump.failed && dump.failed.length > 0) console.log(`Unknown to Lightroom: ${dump.failed.join(', ')}`);
  if (withDefaults) console.log(dump.restored ? 'Photo settings restored.' : 'WARNING: the photo settings may not be fully restored, check its history.');
} finally {
  client.close();
}
