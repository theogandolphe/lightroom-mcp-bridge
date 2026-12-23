/**
 * The dust map: which specks the finder sees are on the sensor, and which belong to the picture.
 *
 * Sensor dust sits on the sensor's filter stack, so its shadow falls at the same place of the camera frame on every
 * frame of a body, wherever the camera points; a mark on a wall or a fold of fabric moves with the scene. The finder
 * (src/image/dust-search.ts) cannot tell them apart on one frame: on 149 selects of a real series it took the
 * marks of plaster, pavement and parasol fabric for dust, and only about one speck in ten it found came back on
 * another frame.
 *
 * So every frame searched is kept as a survey: each speck with its place in the camera frame (where Lightroom stores
 * heal spots, before orientation, crop and warps) and the heal aimed at it. A place on the sensor is dust when two
 * frames of the same body, the same day, show a speck within DUST_MAP.tolerancePx of it, both taken at f/5.6 or
 * smaller (a dust shadow fades at wide apertures) and at least five minutes apart (a burst or a twin of the same
 * framing repeats the scene too). A speck of the photo being healed is dust when two OTHER frames confirm its place
 * (the photo's own speck never counts as a witness) and the photo and those frames span five minutes. Measured:
 * - on the selects' 748 specks of small-aperture frames (edited, denoised): the photo and one other frame confirmed
 *   47, none by chance (the same rule with one frame's specks mirrored or shifted confirms none);
 * - on eight unedited copies of one kite afternoon: two frames at f/22 eight minutes apart
 *   share 85 specks of the same size and depth (real dust, seen at 1:1), but an ISO 4000 frame gives 200 noise blobs,
 *   and a pair of such frames matches about one blob by chance (2.5 chance matches against 93 real over all pairs).
 *   With two witnesses besides the photo a chance heal needs two chance matches at one place: negligible.
 * Across days a match is chance about once in six, so the map is per day.
 *
 * Surveys live in `<home>/dust-maps/<body>.json`, one file per camera body, written whole after each change.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Point } from '../masks/geometry.js';

export const DUST_MAP = {
  /** Two specks closer than this on the sensor (pixels of the raw) are the same speck. */
  tolerancePx: 18,
  /** Frames this far apart at least count as two moments. */
  minGapMs: 5 * 60_000,
  /** Only frames at this f-number or smaller apertures confirm: a dust shadow fades away wider than that. */
  minAperture: 5.6
};

/** The heal aimed at a speck, in Lightroom's terms (camera fractions, radius a fraction of the long side). */
export interface SurveyAim {
  center: Point;
  source: Point;
  radius: number;
}

/** A speck found on the render as delivered, and where it is on the sensor when that is known. */
export interface SurveySpeck {
  /** Fractions of the render as delivered. */
  x: number;
  y: number;
  /** Pixels across and depth (levels) on that render. */
  d: number;
  depth: number;
  aim?: SurveyAim;
}

export interface Survey {
  id: number;
  /** The original file: virtual copies of one raw are one frame. */
  path: string;
  /** The camera model: one file per model. */
  body: string;
  /** The body's serial number when Lightroom gives it: two bodies of one model never confirm each other's dust. */
  serial?: string;
  /** Local date of capture, YYYY-MM-DD. */
  day: string;
  /** Capture time (ISO, as Lightroom gives it). */
  time: string;
  aperture?: number;
  lens?: string;
  /** The raw's size in pixels, long side first (the camera frame). */
  sensor: { width: number; height: number };
  /** Crop, orientation and warps when it was made: the delivered positions hold only while they do. */
  geometry: string;
  sensitivity: string;
  /** The delivered render it was made on. */
  render: { width: number; height: number };
  specks: SurveySpeck[];
  /** Areas healed by Lightroom's own Dust Removal when it was made (lightroomDustAreas): its dust is not seen there. */
  lightroomDust?: number;
  /** When the survey was made (ISO). */
  at: string;
}

/** Formats whose pixels are the sensor's: a rendered file (PSD, TIFF, JPEG) has no sensor frame. */
export function isSensorFrame(format: string | undefined): boolean {
  return format === 'RAW' || format === 'DNG';
}

/** One file per camera model (the serial number, when known, is kept on each survey). */
export function bodyKey(camera: string | undefined): string {
  return camera?.trim() || 'unknown camera';
}

/** Same body: same model, and the same serial number unless one of them is unknown. */
export function sameBody(a: Pick<Survey, 'body' | 'serial'>, b: Pick<Survey, 'body' | 'serial'>): boolean {
  return a.body === b.body && (!a.serial || !b.serial || a.serial === b.serial);
}

function fileOf(home: string, body: string): string {
  return join(home, 'dust-maps', `${body.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'body'}.json`);
}

/** "2026-07-30T09:34:29.260+01:00" → "2026-07-30" (the date where the photo was taken). */
export function dayOf(captureTime: string | undefined): string | undefined {
  const m = captureTime?.match(/^(\d{4}-\d{2}-\d{2})/);
  return m?.[1];
}

/** "1/250 sec at ƒ / 22" → 22. */
export function apertureOf(exposure: string | undefined): number | undefined {
  const m = exposure?.match(/[ƒf]\s*\/\s*([\d.]+)/i);
  const v = m ? Number(m[1]) : NaN;
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

const timeOf = (s: Pick<Survey, 'time'>): number => Date.parse(s.time);
const smallAperture = (s: Pick<Survey, 'aperture'>): boolean => (s.aperture ?? 0) >= DUST_MAP.minAperture;

/** Distance on the sensor, in pixels of the raw. */
export function sensorDistance(a: Point, b: Point, sensor: { width: number; height: number }): number {
  return Math.hypot((a[0] - b[0]) * sensor.width, (a[1] - b[1]) * sensor.height);
}

/** The frames (one survey each, by original file) other than `target`'s that show a speck within the tolerance of `at`. */
export function framesWithSpeck(target: Pick<Survey, 'path' | 'body' | 'serial' | 'day' | 'sensor'>, at: Point, others: readonly Survey[]): Survey[] {
  const hits = new Map<string, Survey>();
  for (const s of others) {
    if (s.path === target.path || !sameBody(s, target) || s.day !== target.day || hits.has(s.path)) continue;
    if (s.specks.some((k) => k.aim && sensorDistance(k.aim.center, at, target.sensor) <= DUST_MAP.tolerancePx)) hits.set(s.path, s);
  }
  return [...hits.values()];
}

/**
 * Dust for `target` when two of the other frames `witnesses` (one survey per original file) at f/5.6 or smaller show
 * it, and the target and those witnesses span five minutes or more: a burst or one framing held for a minute repeats
 * the scene too. The target's own speck is never a witness, but its time counts (measured: two witnesses three
 * minutes apart, eight minutes after the photo, are two moments away from it).
 */
export function confirmedBy(witnesses: ReadonlyArray<Pick<Survey, 'time' | 'aperture'>>, target?: Pick<Survey, 'time'>): boolean {
  const small = witnesses.filter(smallAperture).map(timeOf).filter(Number.isFinite);
  if (small.length < 2) return false;
  const own = target ? timeOf(target) : NaN;
  const times = Number.isFinite(own) ? [...small, own] : small;
  return Math.max(...times) - Math.min(...times) >= DUST_MAP.minGapMs;
}

/**
 * Lightroom Classic 16's own Dust Removal (Remove panel), stored as a `FilterList` filter (FilterID 6, title
 * "…/DustRemoval/…") with one image per area it healed: the number of areas, 0 when it is off. A frame carrying it shows
 * only the dust Lightroom left (measured: on one frame the finder found 9 specks on the crop, 30 or more once the
 * filter was gone), so it confirms what is left and says nothing of the rest. The SDK cannot drive it (goToRemove
 * offers manualRemove, reflectionRemoval and distractingPeopleRemoval only): the bridge only reads it.
 */
export function lightroomDustAreas(filterList: unknown): number {
  const filters = (filterList as { Filters?: unknown } | null)?.Filters;
  if (!Array.isArray(filters)) return 0;
  let areas = 0;
  for (const f of filters) {
    const filter = f as { FilterID?: unknown; Title?: unknown; Images?: unknown };
    if (filter?.FilterID === 6 || (typeof filter?.Title === 'string' && filter.Title.includes('DustRemoval'))) {
      areas += Array.isArray(filter.Images) ? Math.max(1, filter.Images.length) : 1;
    }
  }
  return areas;
}

export interface SpeckVerdict {
  /** On the dust map: two other frames of the day confirm its place. */
  dust: boolean;
  /** The other frames that show it (any aperture). */
  seenOn: number[];
}

/** For each speck of `target` with a place on the sensor: is it on the day's dust map? */
export function judgeSpecks(target: Survey, others: readonly Survey[]): Array<SpeckVerdict | undefined> {
  return target.specks.map((k) => {
    if (!k.aim) return undefined;
    const frames = framesWithSpeck(target, k.aim.center, others);
    return { dust: confirmedBy(frames, target), seenOn: frames.map((f) => f.id) };
  });
}

/** How much the day's map can say: frames of the body that day, those at a small aperture, those Lightroom dusted. */
export function dayCoverage(target: Pick<Survey, 'path' | 'body' | 'serial' | 'day'>, others: readonly Survey[]): { frames: number; small: number; lightroomDust: number } {
  const paths = new Map<string, Survey>();
  for (const s of others) if (sameBody(s, target) && s.day === target.day && s.path !== target.path) paths.set(s.path, s);
  const list = [...paths.values()];
  return { frames: list.length, small: list.filter(smallAperture).length, lightroomDust: list.filter((s) => (s.lightroomDust ?? 0) > 0).length };
}

export interface DustSpot {
  /** Mean place on the sensor (camera fractions). */
  at: Point;
  /** Frames that show it (one per original file). */
  frames: number[];
  /** On the map: for one of its frames at least, two others at f/5.6 or smaller confirm it (confirmedBy). */
  dust: boolean;
}

/** The day's specks gathered by place on the sensor (one per original file), confirmed or not. */
export function dayClusters(surveys: readonly Survey[]): DustSpot[] {
  // Every copy of a raw counts (one may carry Lightroom's Dust Removal, another not); a raw is one frame of a spot.
  const points: Array<{ at: Point; survey: Survey }> = [];
  for (const s of surveys) for (const k of s.specks) if (k.aim) points.push({ at: k.aim.center, survey: s });
  const parent = points.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i] as number)));
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      const a = points[i] as { at: Point; survey: Survey };
      const b = points[j] as { at: Point; survey: Survey };
      if (a.survey !== b.survey && sameBody(a.survey, b.survey) && sensorDistance(a.at, b.at, a.survey.sensor) <= DUST_MAP.tolerancePx) parent[find(i)] = find(j);
    }
  }
  const groups = new Map<number, Array<{ at: Point; survey: Survey }>>();
  points.forEach((p, i) => {
    const root = find(i);
    groups.set(root, [...(groups.get(root) ?? []), p]);
  });
  const out: DustSpot[] = [];
  for (const group of groups.values()) {
    const frames = [...new Map(group.map((p) => [p.survey.path, p.survey])).values()];
    const at: Point = [group.reduce((a, p) => a + p.at[0], 0) / group.length, group.reduce((a, p) => a + p.at[1], 0) / group.length];
    // Dust when remove_dust would heal it on one of its frames at least: two others confirm it there.
    const dust = frames.some((f) => confirmedBy(frames.filter((o) => o !== f), f));
    out.push({ at, frames: frames.map((f) => f.id), dust });
  }
  return out.sort((a, b) => Number(b.dust) - Number(a.dust) || b.frames.length - a.frames.length);
}

// ---------------------------------------------------------------------------------------------------------------
// The files

interface BodyFile {
  version: 1;
  body: string;
  surveys: Record<string, Survey>;
}

/** Surveys on disk, one file per body; writes of one file go one at a time. */
export class DustStore {
  private readonly files = new Map<string, BodyFile>();
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(private readonly home: string) {}

  private async load(body: string): Promise<BodyFile> {
    const kept = this.files.get(body);
    if (kept) return kept;
    let data: BodyFile = { version: 1, body, surveys: {} };
    try {
      const parsed = JSON.parse(await readFile(fileOf(this.home, body), 'utf8')) as BodyFile;
      if (parsed && typeof parsed === 'object' && parsed.surveys && typeof parsed.surveys === 'object') data = { version: 1, body, surveys: parsed.surveys };
    } catch {
      // no file yet, or unreadable: start empty (the next write replaces it)
    }
    this.files.set(body, data);
    return data;
  }

  private serial<T>(body: string, work: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(body) ?? Promise.resolve()).then(work, work);
    this.queues.set(body, next.catch(() => undefined));
    return next;
  }

  async get(body: string, id: number): Promise<Survey | undefined> {
    return this.serial(body, async () => (await this.load(body)).surveys[String(id)]);
  }

  /** The surveys of a body on a day (all its frames). */
  async day(body: string, day: string): Promise<Survey[]> {
    return this.serial(body, async () => Object.values((await this.load(body)).surveys).filter((s) => s.day === day));
  }

  async put(survey: Survey): Promise<void> {
    await this.serial(survey.body, async () => {
      const data = await this.load(survey.body);
      data.surveys[String(survey.id)] = survey;
      const file = fileOf(this.home, survey.body);
      await mkdir(join(this.home, 'dust-maps'), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      await writeFile(temp, JSON.stringify(data));
      await rename(temp, file);
    });
  }
}

const stores = new Map<string, DustStore>();

/** The store of a shared folder (one per server process, so its writes are queued together). */
export function dustStore(home: string): DustStore {
  let store = stores.get(home);
  if (!store) {
    store = new DustStore(home);
    stores.set(home, store);
  }
  return store;
}
