/**
 * The delivery gate of a run (before it existed, files went out before the dust pass, with
 * known leftovers, and with writes made after the "Final" snapshot).
 *
 * - One record per photo in the journal section "photos": what was done, its dust result, its 1:1 verdict, its
 *   section 4a review, and its **open** list (what failed and was left, what waits for the user). An empty list is
 *   written as empty: a list never written is not "nothing open".
 * - When a Final snapshot is taken for a run (create_snapshot with "run"), the server keeps a digest of the photo's
 *   whole Develop settings, masks and spots included, and a short hash per setting in `<run>.finals.json`.
 * - export_photos with "run" refuses a photo whose record is not ready or whose settings no longer match that
 *   digest, and names the settings that changed.
 *
 * - Every panel decided (an audit of one real run found 62 photos with neither Upright nor a
 *   straightening angle and nothing saying the horizon was checked): a panel of VERDICT_PANELS left at rest needs a
 *   one-line reason in the record's `panels` (keyed by panel group); the reason for Transform says how the horizon or
 *   verticals were checked. create_snapshot with "run" takes no Final while one is missing, and the export holds the
 *   photo back. A rendered file (PSD, TIFF) is judged on its raw copy, named in the record's `source`.
 *
 * - The server measures, the agent explains: a panel left **as the preset set it** needs its
 *   reason like one left at rest (the preset is the record's `preset`, else the one the bridge applied); and the
 *   record needs a `measured` review written by the server (review_photos with "run": whole-frame checks, gamut when
 *   its trigger holds, the tilt of the horizon and uprights) on the settings the photo has now. A tilt over its limit
 *   is held until `panels.transform` answers the figure.
 *
 * Server only: the settings are read with the plugin command the undo record already uses.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LrClient } from '../lr/client.js';
import { panelReports, VERDICT_PANELS } from '../tools/inspect.js';
import { readRun, runsDir, runSlug, updateRun } from './journal.js';
import { readStarted } from './started.js';

export const PHOTOS_SECTION = 'photos';
const READ_CHUNK = 20;
const READ_TIMEOUT_MS = 30_000;
/** How many changed settings a refusal names. */
const NAMED_CHANGES = 8;

export interface FinalMark {
  snapshot: string;
  at: string;
  digest: string;
}

/** The measured part of a photo's review, written by the server only (review_photos with "run"). */
export interface Measured {
  at: string;
  /** Digest of the photo's whole Develop settings when it was measured: a write since then makes it stale. */
  digest: string;
  /** Long edge of the render it was measured on. */
  size: number;
  /** The whole-frame checks of the render (statsChecks), as sentences; empty when none speaks. */
  checks: string[];
  /** Gamut, measured when its trigger holds; `note` says why it was not. */
  gamut?: { outsideSrgbPct: number; outsideP3Pct: number; over: boolean };
  gamutNote?: string;
  tilt: { horizon?: number; lean?: number; over: boolean; findings: string[]; text: string };
}

/** A photo's record in the journal. The gate reads `open`, `dust`, `verdict`, `review`, `panels`, `measured` and `final`; the rest is free. */
export interface PhotoRecord {
  open?: string[];
  dust?: string;
  verdict?: string;
  review?: string;
  final?: FinalMark;
  /** Why a panel was left at rest, keyed by panel group ("transform": "horizon level as shot, measured 0.1°"). */
  panels?: Record<string, string>;
  /** For a rendered file (PSD, TIFF): the raw copy that holds its Lightroom edit. */
  source?: number | string;
  /** The preset the edit started from ("none" when it started from none); else the one the bridge applied is used. */
  preset?: string;
  measured?: Measured;
  delivered?: { at: string; path: string };
  /** Every file the photo became in a delivery of the run, oldest first. */
  deliveries?: Array<{ at: string; path: string }>;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface Held {
  id: number | string;
  reasons: string[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** JSON with the keys of every object in order, so two reads of the same settings give the same text. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The digest of whole Develop settings, and a short hash per setting (to name what changed, not to compare). */
export function settingsDigest(settings: Record<string, unknown>): { digest: string; keys: Record<string, string> } {
  const keys: Record<string, string> = {};
  for (const key of Object.keys(settings).sort()) keys[key] = hash(stableJson(settings[key])).slice(0, 8);
  return { digest: hash(stableJson(settings)), keys };
}

/** The settings whose value differs between two per-setting hash tables, in name order. */
export function changedKeys(before: Record<string, string>, after: Record<string, string>): string[] {
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...names].filter((name) => before[name] !== after[name]).sort();
}

/** Whole Develop settings of the photos, masks included, by photo id. */
export async function readSettings(client: LrClient, ids: ReadonlyArray<number | string>): Promise<Map<string, Record<string, unknown>>> {
  const out = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const raw = await client.request('get_develop_settings', { ids: ids.slice(i, i + READ_CHUNK), includeMasks: true }, { timeoutMs: READ_TIMEOUT_MS });
    const photos = asRecord(raw).photos;
    if (!Array.isArray(photos)) throw new Error('get_develop_settings returned no photos');
    for (const photo of photos) {
      const row = asRecord(photo);
      if (typeof row.id === 'number' || typeof row.id === 'string') out.set(String(row.id), asRecord(row.settings));
    }
  }
  return out;
}

/** What a record still lacks before its photo may be delivered; empty when it is ready (the Final aside). */
export function recordProblems(record: PhotoRecord | undefined): string[] {
  if (record === undefined) return ['no record in the journal (run_journal "photo")'];
  const out: string[] = [];
  if (!Array.isArray(record.open)) out.push('its open list was never written ("open": [] says nothing is open)');
  else if (record.open.length > 0) out.push(`open: ${record.open.join('; ')}`);
  if (!record.dust) out.push('no dust result ("dust")');
  if (!record.verdict) out.push('no 1:1 verdict on its critical point ("verdict")');
  if (!record.review) out.push('section 4a not recorded ("review")');
  return out;
}

/** A reason shorter than this says nothing ("ok", "n/a"). */
const MIN_REASON = 8;
/** The Transform reason must say how the alignment was checked. */
const ALIGNMENT_WORDS = /level|horizon|vertical|straight|tilt|line|upright|perspective|plumb|lean/i;
/** A reason that answers a measured tilt names a figure. */
const NAMES_A_FIGURE = /\d/;

export interface StartingPreset {
  name: string;
  settings: Record<string, unknown>;
}

/**
 * The panels of one photo that were not decided for it and have no reason: left at rest, or left as the preset set
 * them (when the preset the edit started from is known). `settings` are those of the photo, or of its raw copy for a
 * rendered file; the reasons are read from the photo's record and then its source's.
 */
export function panelProblems(settings: Record<string, unknown>, record: PhotoRecord | undefined, sourceRecord?: PhotoRecord, preset?: StartingPreset): string[] {
  const reasons: Record<string, unknown> = { ...asRecord(sourceRecord?.panels), ...asRecord(record?.panels) };
  const out: string[] = [];
  const undecided = panelReports(settings, preset?.settings).filter(
    (report) => VERDICT_PANELS.has(report.group) && (report.state === 'nothing set' || report.state === 'as the preset')
  );
  for (const report of undecided) {
    const how = report.state === 'nothing set' ? 'at rest' : `as the preset "${preset?.name ?? ''}" set it`;
    const reason = reasons[report.group];
    if (typeof reason !== 'string' || reason.trim().length < MIN_REASON) {
      out.push(
        `${report.label} left ${how} with no reason (panels.${report.group}` +
          (report.state === 'as the preset' ? ": what this picture needs there, or why the preset's values fit it)" : ')')
      );
    } else if (report.group === 'transform' && !ALIGNMENT_WORDS.test(reason)) {
      out.push(`the reason for ${report.label} ${how} does not say how the horizon or verticals were checked (panels.transform)`);
    }
  }
  const atRest = undecided.filter((report) => report.state === 'nothing set');
  if (out.length > 0 && atRest.length === VERDICT_PANELS.size && record?.source === undefined) {
    out.push('every panel is at rest: a rendered file (PSD, TIFF) names its raw copy in "source"');
  }
  return out;
}

/**
 * What the measured review of a photo still lacks: none written by the server, one taken before the photo's last
 * Develop write (`digest` is that of its settings now), or a tilt over its limit that panels.transform does not answer.
 */
export function measuredProblems(record: PhotoRecord | undefined, digest: string | undefined, sourceRecord?: PhotoRecord): string[] {
  const measured = record?.measured;
  if (measured === undefined || typeof measured !== 'object' || typeof measured.digest !== 'string') {
    return ['no measured review (review_photos with "run": the server measures the render and writes it in the record)'];
  }
  const out: string[] = [];
  if (digest === undefined) out.push('its Develop settings could not be read, so its measured review cannot be checked');
  else if (digest !== measured.digest) out.push(`its measured review of ${measured.at.slice(0, 16).replace('T', ' ')} UTC is older than its last Develop write: review_photos again`);
  if (measured.tilt?.over === true) {
    const reason = { ...asRecord(sourceRecord?.panels), ...asRecord(record?.panels) }.transform;
    if (typeof reason !== 'string' || reason.trim().length < MIN_REASON || !ALIGNMENT_WORDS.test(reason) || !NAMES_A_FIGURE.test(reason)) {
      out.push(
        `the measured tilt is over its limit (${(measured.tilt.findings ?? []).join('; ') || measured.tilt.text}) and panels.transform does not answer it: ` +
          'straighten it and review again, or write what the line is with the figure measured (run_journal "photo", "panels": {"transform": "…"})'
      );
    }
  }
  return out;
}

async function readPreset(client: LrClient, name: string): Promise<StartingPreset> {
  const raw = asRecord(await client.request('get_preset', { preset: name, includeFile: false }, { timeoutMs: READ_TIMEOUT_MS }));
  return { name: typeof raw.name === 'string' ? raw.name : name, settings: asRecord(raw.settings) };
}

/** The preset a photo's edit started from: the record's own word, its source's, else the one the bridge applied. */
export function startingPresetName(records: Record<string, PhotoRecord>, started: Record<string, string>, id: number | string): string | undefined {
  const record = records[String(id)];
  const source = record?.source;
  const named = record?.preset ?? (source !== undefined ? records[String(source)]?.preset : undefined) ?? started[String(source ?? id)];
  return typeof named === 'string' && named.trim() !== '' && named.trim().toLowerCase() !== 'none' ? named.trim() : undefined;
}

/**
 * What the server itself finds wrong with each photo before a Final or a delivery: panels not decided (read from
 * Lightroom, a rendered file through its `source`, against its starting preset) and the measured review.
 */
export async function reviewCheck(client: LrClient, home: string, records: Record<string, PhotoRecord>, ids: ReadonlyArray<number | string>): Promise<Map<string, string[]>> {
  const target = (id: number | string): number | string => records[String(id)]?.source ?? id;
  const settings = await readSettings(client, [...new Set([...ids, ...ids.map(target)].map(String))].map((id) => (/^\d+$/.test(id) ? Number(id) : id)));
  const started = readStarted(home);
  const presets = new Map<string, StartingPreset | Error>();
  const out = new Map<string, string[]>();
  for (const id of ids) {
    const record = records[String(id)];
    const source = target(id);
    const problems: string[] = [];
    const read = settings.get(String(source));
    if (!read) problems.push(`the Develop settings of ${source === id ? 'the photo' : `its source #${source}`} could not be read`);
    else {
      const name = startingPresetName(records, started, id);
      let preset: StartingPreset | undefined;
      if (name !== undefined) {
        if (!presets.has(name)) presets.set(name, await readPreset(client, name).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))));
        const found = presets.get(name);
        if (found instanceof Error) problems.push(`the preset "${name}" its edit started from could not be read (${found.message}): name the right one in the record ("preset"), or "none"`);
        else preset = found;
      }
      problems.push(...panelProblems(read, record, source === id ? undefined : records[String(source)], preset));
    }
    const own = settings.get(String(id));
    problems.push(...measuredProblems(record, own ? settingsDigest(own).digest : undefined, source === id ? undefined : records[String(source)]));
    out.set(String(id), problems);
  }
  return out;
}

/** Writes the server's measured review of photos into their records. */
export async function recordMeasured(home: string, run: string, reviews: ReadonlyArray<{ id: number | string; measured: Measured; preset?: string | undefined }>): Promise<void> {
  if (reviews.length === 0) return;
  await updateRun(home, run, (file) => {
    const records = photoRecords(file.sections);
    for (const { id, measured, preset } of reviews) {
      records[String(id)] = { ...(records[String(id)] ?? {}), measured, ...(preset !== undefined ? { preset } : {}), updatedAt: measured.at };
    }
    file.sections[PHOTOS_SECTION] = records;
  });
}

export function photoRecords(sections: Record<string, unknown>): Record<string, PhotoRecord> {
  return asRecord(sections[PHOTOS_SECTION]) as Record<string, PhotoRecord>;
}

/** Adds or replaces fields of one photo's record; a field given as null is removed. */
export async function mergePhotoRecord(home: string, run: string, id: number | string, fields: Record<string, unknown>): Promise<PhotoRecord> {
  let result: PhotoRecord = {};
  await updateRun(home, run, (file) => {
    const photos = photoRecords(file.sections);
    const record: PhotoRecord = { ...(photos[String(id)] ?? {}) };
    for (const [key, value] of Object.entries(fields)) {
      if (value === null) delete record[key];
      else if (key === 'panels') {
        // Reasons are merged one panel at a time; a panel given as null loses its reason.
        const panels: Record<string, string> = { ...asRecord(record.panels) } as Record<string, string>;
        for (const [group, reason] of Object.entries(asRecord(value))) {
          if (reason === null) delete panels[group];
          else panels[group] = String(reason);
        }
        record.panels = panels;
      } else record[key] = value;
    }
    record.updatedAt = new Date().toISOString();
    photos[String(id)] = record;
    file.sections[PHOTOS_SECTION] = photos;
    result = record;
  });
  return result;
}

const finalsPath = (home: string, run: string): string => join(runsDir(home), `${runSlug(run)}.finals.json`);

type Finals = Record<string, { digest: string; keys: Record<string, string> }>;

async function readFinals(home: string, run: string): Promise<Finals> {
  try {
    return asRecord(JSON.parse(await readFile(finalsPath(home, run), 'utf8'))) as Finals;
  } catch {
    return {};
  }
}

const finalsQueue = new Map<string, Promise<unknown>>();

/**
 * Records the Final state of photos for a run: their settings as they are now. Called right after the Final
 * snapshot is created, so the digest is the snapshot's. Returns the ids recorded.
 */
export async function recordFinals(client: LrClient, home: string, run: string, photos: ReadonlyArray<{ id: number | string; snapshot: string }>): Promise<Array<number | string>> {
  if (photos.length === 0) return [];
  const settings = await readSettings(client, photos.map((photo) => photo.id));
  const at = new Date().toISOString();
  const marks = new Map<string, { mark: FinalMark; keys: Record<string, string> }>();
  for (const photo of photos) {
    const read = settings.get(String(photo.id));
    if (!read) continue;
    const { digest, keys } = settingsDigest(read);
    marks.set(String(photo.id), { mark: { snapshot: photo.snapshot, at, digest }, keys });
  }
  if (marks.size === 0) return [];
  const path = finalsPath(home, run);
  const next = (finalsQueue.get(path) ?? Promise.resolve()).then(async () => {
    const finals = await readFinals(home, run);
    for (const [id, { mark, keys }] of marks) finals[id] = { digest: mark.digest, keys };
    await mkdir(runsDir(home), { recursive: true });
    const temp = `${path}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(finals), 'utf8');
    await rename(temp, path);
  });
  finalsQueue.set(
    path,
    next.catch(() => undefined)
  );
  await next;
  await updateRun(home, run, (file) => {
    const records = photoRecords(file.sections);
    for (const [id, { mark }] of marks) records[id] = { ...(records[id] ?? {}), final: mark, updatedAt: at };
    file.sections[PHOTOS_SECTION] = records;
  });
  return photos.filter((photo) => marks.has(String(photo.id))).map((photo) => photo.id);
}

/**
 * The gate: which of these photos may be delivered for the run, and why the others are held back. A photo is ready
 * when its record has nothing open, a dust result, a 1:1 verdict, a section 4a review, a reason for every panel left
 * at rest or as the preset, the server's measured review of its present settings (a tilt over its limit answered)
 * and a Final, and its Develop settings are still those of that Final.
 */
export async function checkDelivery(client: LrClient, home: string, run: string, ids: ReadonlyArray<number | string>): Promise<{ ready: Array<number | string>; held: Held[] }> {
  const file = await readRun(home, run);
  if (!file) return { ready: [], held: ids.map((id) => ({ id, reasons: [`no run named "${run}" (run_journal list shows the runs)`] })) };
  const records = photoRecords(file.sections);
  const withFinal = ids.filter((id) => records[String(id)]?.final !== undefined);
  const settings = withFinal.length > 0 ? await readSettings(client, withFinal) : new Map<string, Record<string, unknown>>();
  const finals = withFinal.length > 0 ? await readFinals(home, run) : {};
  const panels = await reviewCheck(client, home, records, ids);
  const ready: Array<number | string> = [];
  const held: Held[] = [];
  for (const id of ids) {
    const record = records[String(id)];
    const reasons = [...recordProblems(record), ...(panels.get(String(id)) ?? [])];
    const final = record?.final;
    if (record !== undefined && final === undefined) reasons.push('no Final snapshot taken for this run (create_snapshot with "run")');
    if (final !== undefined) {
      const now = settings.get(String(id));
      if (!now) reasons.push('its Develop settings could not be read');
      else {
        const current = settingsDigest(now);
        if (current.digest !== final.digest) {
          const names = changedKeys(finals[String(id)]?.keys ?? {}, current.keys);
          const shown = names.slice(0, NAMED_CHANGES).join(', ');
          reasons.push(
            `changed since its Final snapshot "${final.snapshot}"${names.length > 0 ? ` (${shown}${names.length > NAMED_CHANGES ? `, and ${names.length - NAMED_CHANGES} more` : ''})` : ''}: ` +
              'take a new Final (create_snapshot with "run"), then export'
          );
        }
      }
    }
    if (reasons.length > 0) held.push({ id, reasons });
    else ready.push(id);
  }
  return { ready, held };
}

/** Marks photos as delivered in their records (the file each one became). */
export async function recordDelivered(home: string, run: string, files: ReadonlyArray<{ id: number | string; path: string }>): Promise<void> {
  if (files.length === 0) return;
  const at = new Date().toISOString();
  await updateRun(home, run, (file) => {
    const records = photoRecords(file.sections);
    for (const { id, path } of files) {
      const record = records[String(id)] ?? {};
      const deliveries = [...(Array.isArray(record.deliveries) ? record.deliveries : []), { at, path }].slice(-20);
      records[String(id)] = { ...record, delivered: { at, path }, deliveries };
    }
    file.sections[PHOTOS_SECTION] = records;
  });
}
