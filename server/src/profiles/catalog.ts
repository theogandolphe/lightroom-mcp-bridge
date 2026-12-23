/**
 * Lightroom's profiles (the Profile Browser), read from Adobe's own profile files.
 *
 * A profile file is an .xmp with crs:PresetType="Look": attributes on one rdf:Description, Name and Group as
 * rdf:Alt, point curves as rdf:Seq of "x, y", and the color tables as crs:Table_<hash> blobs.
 * The `Look` entry of a photo's Develop settings is the same data as a table; written whole with
 * photo:applyDevelopSettings it changes the profile (checked on Lightroom Classic 15.6):
 *   { Name, UUID, Amount, SupportsAmount, SupportsMonochrome, SupportsOutputReferred, Group = { ["x-default"] = … },
 *     Parameters = { Version, ProcessVersion, ConvertToGrayscale, LookTable = <hash>, ToneCurvePV2012…, sliders… } }
 * The table blobs are not needed: Lightroom finds them by hash for an installed profile. A Look with only a name
 * and a UUID does not resolve (the photo stays on its old rendering).
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ProfileDef {
  name: string;
  /** Group in the Profile Browser: "Adobe Raw", "Artistic", "B&W", "Modern", "Vintage". */
  group: string;
  uuid: string;
  /** The profile renders in black & white (it carries ConvertToGrayscale). */
  monochrome: boolean;
  /** The Amount slider applies (0–200 %). */
  supportsAmount: boolean;
  file: string;
  /** The Look table without Amount. */
  look: Record<string, unknown>;
}

/** Attributes that describe the file, not the rendering. */
const META = new Set([
  'PresetType',
  'Cluster',
  'UUID',
  'CameraModelRestriction',
  'Copyright',
  'ContactInfo',
  'HasSettings',
  'Name',
  'ShortName',
  'SortName',
  'Group',
  'Description'
]);
/** Attributes that stay texts even when they look like numbers. */
const TEXT = new Set(['Version', 'ProcessVersion', 'LookTable', 'RGBTable', 'RGBTables', 'ProfileGainTableMap', 'CameraProfile', 'ToneCurveName2012']);
/** Folders that are not offered: camera-matching profiles are tied to one camera model. */
const SKIPPED_FOLDERS = new Set(['camera']);
/** Profiles Lightroom computes with AI: writing their table does not run the computation. */
const SKIPPED_GROUPS = new Set(['adaptive']);

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function altText(xml: string, tag: string): string {
  const match = new RegExp(`<crs:${tag}>\\s*<rdf:Alt>\\s*<rdf:li xml:lang="x-default"(?:/>|>([^<]*)</rdf:li>)`).exec(xml);
  return unescapeXml(match?.[1] ?? '').trim();
}

function typed(key: string, raw: string): unknown {
  const text = unescapeXml(raw);
  if (TEXT.has(key)) return text;
  if (text === 'True') return true;
  if (text === 'False') return false;
  if (/^[+-]?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/** Reads one profile file; undefined when it is not a profile or lacks a name or a UUID. */
export function parseProfileXmp(xml: string, file = ''): ProfileDef | undefined {
  const start = xml.indexOf('<rdf:Description');
  const end = start < 0 ? -1 : xml.indexOf('>', start);
  if (start < 0 || end < 0) return undefined;
  const head = xml.slice(start, end);
  const attributes: Record<string, string> = {};
  for (const match of head.matchAll(/crs:([A-Za-z0-9_]+)="([^"]*)"/g)) {
    attributes[match[1] as string] = match[2] as string;
  }
  if (attributes.PresetType !== 'Look') return undefined;
  const name = altText(xml, 'Name');
  const uuid = attributes.UUID ?? '';
  if (name === '' || !/^[0-9A-Fa-f]{32}$/.test(uuid)) return undefined;

  const parameters: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(attributes)) {
    if (META.has(key) || key.startsWith('Supports') || key.startsWith('Table_')) continue;
    parameters[key] = typed(key, raw);
  }
  for (const match of xml.matchAll(/<crs:(ToneCurvePV2012(?:Red|Green|Blue)?)>\s*<rdf:Seq>([\s\S]*?)<\/rdf:Seq>/g)) {
    const points: number[] = [];
    for (const li of (match[2] as string).matchAll(/<rdf:li>\s*(\d+)\s*,\s*(\d+)\s*<\/rdf:li>/g)) {
      points.push(Number(li[1]), Number(li[2]));
    }
    if (points.length >= 4) parameters[match[1] as string] = points;
  }

  const flag = (key: string): boolean => attributes[key] === 'True';
  // Adobe's basic set is filed under "Profiles"; the Profile Browser shows it as "Adobe Raw".
  const fileGroup = altText(xml, 'Group') || 'Profiles';
  const group = fileGroup === 'Profiles' ? 'Adobe Raw' : fileGroup;
  return {
    name,
    group,
    uuid: uuid.toUpperCase(),
    monochrome: parameters.ConvertToGrayscale === true,
    supportsAmount: flag('SupportsAmount'),
    file,
    look: {
      Name: name,
      UUID: uuid.toUpperCase(),
      SupportsAmount: flag('SupportsAmount'),
      SupportsMonochrome: flag('SupportsMonochrome'),
      SupportsOutputReferred: flag('SupportsOutputReferred'),
      Group: { 'x-default': fileGroup },
      Parameters: parameters
    }
  };
}

async function xmpFiles(folder: string, depth = 0): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      if (depth < 3 && !SKIPPED_FOLDERS.has(entry.name.toLowerCase())) out.push(...(await xmpFiles(path, depth + 1)));
    } else if (entry.name.toLowerCase().endsWith('.xmp')) {
      out.push(path);
    }
  }
  return out;
}

/** All profiles of the given folders, the first folder winning for a name found twice; sorted by group, then name. */
export async function loadProfiles(folders: readonly string[]): Promise<ProfileDef[]> {
  const byName = new Map<string, ProfileDef>();
  for (const folder of folders) {
    for (const file of await xmpFiles(folder)) {
      let xml: string;
      try {
        xml = await readFile(file, 'utf8');
      } catch {
        continue;
      }
      const def = parseProfileXmp(xml, file);
      if (!def || SKIPPED_GROUPS.has(def.group.toLowerCase())) continue;
      const key = def.name.toLowerCase();
      if (!byName.has(key)) byName.set(key, def);
    }
  }
  const collator = new Intl.Collator('en', { numeric: true });
  const rank = (group: string): number => (group === 'Adobe Raw' ? 0 : 1);
  return [...byName.values()].sort(
    (a, b) => rank(a.group) - rank(b.group) || collator.compare(a.group, b.group) || collator.compare(a.name, b.name)
  );
}

/** Finds a profile by name: exact (case-insensitive) first, then a single name that contains the text. */
export function findProfile(profiles: readonly ProfileDef[], wanted: string): { profile?: ProfileDef; candidates: ProfileDef[] } {
  const text = wanted.trim().toLowerCase();
  const exact = profiles.find((p) => p.name.toLowerCase() === text);
  if (exact) return { profile: exact, candidates: [exact] };
  const partial = profiles.filter((p) => p.name.toLowerCase().includes(text));
  return partial.length === 1 ? { profile: partial[0], candidates: partial } : { candidates: partial };
}

export const PROFILE_AMOUNT = { min: 0, max: 200, defaultValue: 100 } as const;

/** The settings to write for a profile: its Look (with the amount, 100 = as designed) and the black & white switch. */
export function profileSettings(def: ProfileDef, amountPercent: number = PROFILE_AMOUNT.defaultValue): Record<string, unknown> {
  const amount = def.supportsAmount ? Math.min(PROFILE_AMOUNT.max, Math.max(PROFILE_AMOUNT.min, amountPercent)) / 100 : 1;
  return {
    Look: { ...def.look, Amount: Math.round(amount * 100) / 100 },
    ConvertToGrayscale: def.monochrome
  };
}
