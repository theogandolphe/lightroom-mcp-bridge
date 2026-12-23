/**
 * remove_dust: sensor dust found and healed in Lightroom, on any photo, without going to Photoshop.
 *
 * - The search is the one of ps_remove_dust (src/image/dust-search.ts): a full-size render, the finder at the scale it
 *   was calibrated at, texture, dark areas, crowds, lines and deep objects (a bird, the kite) left alone.
 * - The finder alone cannot tell dust from a mark of the picture (plaster, pavement, fabric): what it finds is healed
 *   only when the dust map confirms it (src/retouch/dust-map.ts: two other frames of the same body, the same day, at
 *   f/5.6 or smaller, show a speck at its place on the sensor, five minutes or more from the photo or from each other),
 *   when it lies in `area` (the
 *   caller vouches for that part: the sky), or
 *   with `heal: "all"` (after a dry run was looked at).
 * - Every search of a raw is kept as a survey: each speck with its place on the sensor and the heal aimed at it. The
 *   surveys of a day are the map; map_dust makes them for a set of frames in one call.
 * - Heal spots are stored in the raw's camera frame, before the lens profile, Upright and Transform warp it
 *   (src/retouch/dust.ts): on a warped photo the warps are set to neutral for one render ("Claude – dust search
 *   (geometry off)"), the spots are aimed on it, and the warps go back in the same write as the spots ("Claude –
 *   remove dust N spots"). A photo whose survey is on disk and whose crop and warps have not changed since is aimed
 *   from it: no second geometry step.
 * - Each spot is a heal twice the speck's size, its source chosen on the render beside it (rankSources), all in one
 *   write. Then the photo is rendered and searched again: what is still there is said, circled and zoomed.
 * - New heal spots can put the photo's AI masks out of date, and Lightroom then exports nothing but its stored
 *   preview (measured: 50 of 149 selects, 46 right after the write, 4 a few seconds later). The tool lets Lightroom
 *   recompute them ("Claude – update AI masks (after dust)") before the render after and once more at the end, never
 *   takes a stored preview for a render, and never answers with an error once the spots are written.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import sharp from 'sharp';
import * as z from 'zod';
import {
  circled,
  densestWindow,
  DUST_SENSITIVITY,
  dustScale,
  type DustSensitivity,
  type FoundSpot,
  type ImageSearch,
  localContrast,
  type Mark,
  MIN_ELLIPSE,
  searchImage,
  spotEllipse
} from '../image/dust-search.js';
import { buildPair } from '../image/pair.js';
import type { Bounds } from '../image/selection.js';
import { LrError, toLrError } from '../lr/errors.js';
import { renderPreviews } from '../lr/render-cache.js';
import type { MaskFrame, Point } from '../masks/geometry.js';
import type { Raw } from '../masks/model.js';
import {
  apertureOf,
  bodyKey,
  dayCoverage,
  dayOf,
  DUST_MAP,
  dustStore,
  isSensorFrame,
  judgeSpecks,
  lightroomDustAreas,
  type SpeckVerdict,
  type Survey,
  type SurveyAim,
  type SurveySpeck
} from '../retouch/dust-map.js';
import { CROP_KEYS, fitWarp, pairSpots, WARP_READ_KEYS, warpState, type WarpFit, type WarpState } from '../retouch/dust.js';
import { buildSpot, chooseSource, decodePreview, readSpots, spotOnPreview, spotToCamera } from '../retouch/spots.js';
import { EditSession } from '../session.js';
import { parsePluginResult, type PhotoInfo, PhotoInfosSchema, photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, snapshotLine, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, readSettings } from './develop.js';
import { requestAiUpdate } from './mask-edit.js';
import { type ReadPhoto, readMasks } from './masks.js';
import { AreaSchema, boundsText, toBounds } from './ps-pixels.js';

/** More spots than this is a very dusty sensor or texture: nothing is written. */
export const MAX_DUST_SPOTS = 150;
/** A skip point takes the spots within this share of the frame width (or the spot's own size, if larger). */
export const SKIP_REACH = 0.01;
/** A spot is still there when the search after finds one within this share of the width (or its own size). */
const STILL_REACH = 0.006;
const OVERVIEW_EDGE = 1600;
const ZOOM_EDGE = 900;
/** The render sources are chosen on (long edge, pixels). */
const SOURCE_EDGE = 2048;
/** A full-size render of a 33 MP raw takes about 3 s. */
const FULL_TIMEOUT_MS = 120_000;
const LIST_MAX = 60;
const INFO_TIMEOUT_MS = 30_000;

const FULL = { maxSize: OVERVIEW_EDGE, quality: 0.92, mode: 'render' as const, timeoutMs: FULL_TIMEOUT_MS, full: true };

/** Lightroom gave its stored preview instead of a render (AI masks out of date, or the original offline). */
export const NOT_RENDERED = 'NOT_RENDERED';

async function renderFull(ctx: ToolContext, id: number, fresh: boolean, what: string): Promise<Buffer> {
  const [file] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [id], FULL, fresh);
  if (!file?.data) throw new LrError('FILE_MISSING', `Lightroom produced no full-size render ${what} (${file?.error ?? 'no preview'}).`);
  // A stored preview is small and may be out of date: dust is never searched, aimed or judged on it.
  if (file.source !== undefined && file.source !== 'render') {
    throw new LrError(NOT_RENDERED, `Lightroom did not render #${id} ${what}: ${file.warning ?? 'it gave its stored preview instead.'}`);
  }
  return file.data;
}

const AI_AFTER_DUST = 'Claude – update AI masks (after dust)';

/** The photo reduced to `edge` px, upright: what circles are drawn on. */
async function overview(jpeg: Buffer, edge = OVERVIEW_EDGE): Promise<Buffer> {
  return sharp(jpeg).rotate().resize({ width: edge, height: edge, fit: 'inside' }).jpeg({ quality: 88 }).toBuffer();
}

/** A window of the photo (photo pixels), reduced to ZOOM_EDGE, in local contrast. */
async function windowView(jpeg: Buffer, window: Bounds): Promise<Buffer> {
  const size = await uprightSize(jpeg);
  const left = Math.max(0, Math.min(window.left, size.width - 1));
  const top = Math.max(0, Math.min(window.top, size.height - 1));
  const part = await sharp(jpeg)
    .rotate()
    .extract({ left, top, width: Math.max(1, Math.min(window.right, size.width) - left), height: Math.max(1, Math.min(window.bottom, size.height) - top) })
    .resize({ width: ZOOM_EDGE, height: ZOOM_EDGE, fit: 'inside' })
    .jpeg({ quality: 92 })
    .toBuffer();
  return localContrast(part);
}

const f3 = (v: number): string => v.toFixed(3);

function spotLine(n: number, s: FoundSpot, size: { width: number; height: number }, note = ''): string {
  return `  ${n}. (${f3(s.x / size.width)}, ${f3(s.y / size.height)}), ${s.d} px across, ${s.depth} levels deep${note}`;
}

function rejectedLine(search: ImageSearch): string {
  const r = search.rejected;
  return `Left alone (not dust): ${r.texture} on texture, ${r.dark} on dark areas, ${r.crowd} in crowds, ${r.deep} too deep, ${r.shape} not round.`;
}

/** The spots of `spots` near any of `points` (fractions), each point reaching `reach` of the width or the spot's size. */
function nearAny(spots: readonly FoundSpot[], points: ReadonlyArray<{ x: number; y: number }>, size: { width: number; height: number }, reach: number): Set<FoundSpot> {
  const out = new Set<FoundSpot>();
  for (const s of spots) {
    for (const p of points) {
      if (Math.hypot(s.x - p.x * size.width, s.y - p.y * size.height) <= Math.max(reach * size.width, s.d)) out.add(s);
    }
  }
  return out;
}

/** Width and height of a JPEG as shown upright (EXIF orientations 5 to 8 swap them). */
async function uprightSize(jpeg: Buffer): Promise<{ width: number; height: number }> {
  const meta = await sharp(jpeg).metadata();
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  return (meta.orientation ?? 1) >= 5 ? { width: h, height: w } : { width: w, height: h };
}

const fractions = (spots: readonly FoundSpot[], size: { width: number; height: number }): Point[] => spots.map((s) => [s.x / size.width, s.y / size.height]);

function images(list: Buffer[], text: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text }, ...list.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' }))],
    structuredContent: structured
  };
}

async function photoInfo(ctx: ToolContext, id: number): Promise<PhotoInfo> {
  const raw = await ctx.client.request('get_photo_info', { ids: [id] }, { timeoutMs: INFO_TIMEOUT_MS });
  const [info] = parsePluginResult(PhotoInfosSchema, raw, 'get_photo_info').photos;
  if (!info) throw new LrError('NOT_FOUND', `Photo ${id} not found.`);
  return info;
}

/**
 * Photo pixels per finder pixel on a full-size render of a raw: the scale of the whole sensor, whatever the crop. The
 * finder sets its scale from the image's short edge, so a crop was searched nearer full resolution than the frame it
 * comes from, and found other specks (measured: a crop of 2711 × 3389 at 1.16 found 2 of the 75 dust specks the
 * uncropped frame found at 2.0). Undefined for a rendered file.
 */
export function finderScale(info: Pick<PhotoInfo, 'format' | 'dimensions' | 'croppedDimensions'>, render: { width: number; height: number }): number | undefined {
  const dims = info.dimensions;
  if (!isSensorFrame(info.format) || !dims) return undefined;
  const sensor = dustScale({ width: dims.width, height: dims.height });
  const delivered = info.croppedDimensions ?? dims;
  const k = Math.max(render.width, render.height) / Math.max(delivered.width, delivered.height);
  return Math.max(1, sensor * (Number.isFinite(k) && k > 0 ? k : 1));
}

/** Bumped when the search changes: surveys made before are searched again. */
const SURVEY_VERSION = 2;

/** Crop, orientation and warps: the delivered positions of a survey hold while these do. */
export function geometryOf(settings: Record<string, unknown>, frame: MaskFrame, sensitivity: string): string {
  return JSON.stringify({
    v: SURVEY_VERSION,
    warp: WARP_READ_KEYS.map((key) => settings[key] ?? null),
    crop: CROP_KEYS.map((key) => settings[key] ?? null),
    orientation: frame.frame.orientation,
    sensitivity
  });
}

/** Geometry turned off for an aiming render and not put back yet. */
export interface Toggle {
  id: number;
  warp: WarpState;
  crop?: Record<string, unknown>;
}

/** One photo searched: the render as delivered, its specks, and where they are on the sensor when that is known. */
export interface Searched {
  photo: ReadPhoto;
  info: PhotoInfo;
  id: number;
  settings: Record<string, unknown>;
  existing: Raw[];
  warp: WarpState;
  before: Buffer;
  size: { width: number; height: number };
  /** Photo pixels per finder pixel used for every search of this photo (undefined: the image's own). */
  scale: number | undefined;
  found: ImageSearch;
  /** One per found spot, same order: with `aim` when its place on the sensor is known. */
  specks: SurveySpeck[];
  /** Kept in the dust map (raw files): undefined for a rendered file, or a warped raw on a dry run with no survey yet. */
  survey?: Survey;
  /** The survey was on disk already. */
  reused: boolean;
  fit?: WarpFit;
  cropMoved: boolean;
  updatedFirst: boolean;
  sensor: boolean;
  /** Areas healed by Lightroom's own Dust Removal on this photo (0: off). */
  lightroomDust: number;
}

export interface SearchNames {
  off: string;
  back: string;
  aiBefore: string;
}

export const DUST_NAMES: SearchNames = {
  off: 'Claude – dust search (geometry off)',
  back: 'Claude – dust search done (geometry back)',
  aiBefore: 'Claude – update AI masks (before dust)'
};

/**
 * Renders and searches one photo, and places its specks on the sensor: from its survey on disk when crop and warps are
 * unchanged, on the render itself when nothing warps it, else (only when `mayWrite`) on a render with the warps off,
 * which are then left off in `state.toggled` for the caller to put back. The survey of a raw is stored.
 */
export async function searchPhoto(
  ctx: ToolContext,
  session: EditSession,
  args: { id: number | string; sensitivity: DustSensitivity; mayWrite: boolean; fresh?: boolean; names: SearchNames },
  state: { toggled?: Toggle }
): Promise<Searched> {
  const [photo] = await readMasks(ctx, [args.id]);
  if (!photo) throw new LrError('NOT_FOUND', `Photo ${args.id} not found.`);
  if (photo.row.available === false) {
    throw new LrError('CATALOG_BUSY', `Lightroom is computing an AI edit on #${photo.row.id}: wait until it finishes, then try again.`);
  }
  const id = photo.row.id;
  let updatedFirst = false;
  if (photo.row.ai?.needsUpdate === true) {
    // Lightroom exports nothing of such a photo: the search would run on its stored preview.
    if (!args.mayWrite) {
      throw new LrError(NOT_RENDERED, `The AI masks of #${id} are out of date, so Lightroom does not render it: call update_ai_masks, then try again.`);
    }
    const first = await requestAiUpdate(ctx, session, [id], args.names.aiBefore);
    if (first.data.photos[0]?.ai?.needsUpdate === true) {
      throw new LrError(NOT_RENDERED, `The AI masks of #${id} are still out of date after an update (${first.data.photos[0]?.aiUpdate?.error ?? 'no reason given'}): use Update in Lightroom's AI Edit Status, then try again. Nothing was searched.`);
    }
    updatedFirst = true;
  }
  const info = await photoInfo(ctx, id);
  const options = DUST_SENSITIVITY[args.sensitivity];
  const [current] = await readSettings(ctx, [id], ['RetouchAreas', 'FilterList', ...WARP_READ_KEYS, ...CROP_KEYS]);
  const settings = current?.settings ?? {};
  const lightroomDust = lightroomDustAreas(settings.FilterList);
  const existing = readSpots(settings.RetouchAreas);
  const warp = warpState(settings);
  const sensor = isSensorFrame(info.format);

  const before = await renderFull(ctx, id, false, 'to search');
  session.rememberBefore(id, await overview(before));
  const size = await uprightSize(before);
  const scale = finderScale(info, size);
  const found = await searchImage(before, options, undefined, scale);
  const geometry = geometryOf(settings, photo.frame, args.sensitivity);
  const body = bodyKey(info.camera);
  const day = dayOf(info.captureTime);
  const dims = info.dimensions ?? photo.row.dimensions ?? undefined;
  const sensorSize = dims ? { width: Math.max(dims.width, dims.height), height: Math.min(dims.width, dims.height) } : { width: 1, height: 1 };
  const store = dustStore(ctx.config.home);
  const asSurvey = (specks: SurveySpeck[]): Survey | undefined =>
    sensor && day && info.path && dims
      ? {
          id,
          path: info.path,
          body,
          serial: info.serial,
          day,
          time: info.captureTime ?? '',
          aperture: apertureOf(info.exposure),
          lens: info.lens,
          sensor: sensorSize,
          geometry,
          sensitivity: args.sensitivity,
          render: size,
          specks,
          ...(lightroomDust > 0 ? { lightroomDust } : {}),
          at: new Date().toISOString()
        }
      : undefined;
  const plain = found.spots.map((s): SurveySpeck => ({ x: s.x / size.width, y: s.y / size.height, d: s.d, depth: s.depth }));
  const base = { photo, info, id, settings, existing, warp, before, size, scale, found, cropMoved: false, updatedFirst, sensor, lightroomDust };

  // 1. A survey on disk made on this very crop and geometry: its aims hold.
  const stored = sensor && !args.fresh ? await store.get(body, id) : undefined;
  if (stored && stored.geometry === geometry && stored.render.width === size.width && stored.render.height === size.height) {
    const specks = found.spots.map((s, i): SurveySpeck => {
      const reach = Math.max(STILL_REACH * size.width, s.d);
      const match = stored.specks.find((k) => k.aim && Math.hypot(k.x * size.width - s.x, k.y * size.height - s.y) <= reach);
      return match?.aim ? { ...(plain[i] as SurveySpeck), aim: match.aim } : (plain[i] as SurveySpeck);
    });
    const { lightroomDust: was, ...kept } = stored;
    // Lightroom's Dust Removal turned on or off since: the survey says so (its specks stay those of its search).
    if ((was ?? 0) !== lightroomDust) await store.put({ ...kept, ...(lightroomDust > 0 ? { lightroomDust } : {}) });
    return { ...base, specks, survey: { ...kept, specks, ...(lightroomDust > 0 ? { lightroomDust } : {}) }, reused: true };
  }

  // 2. Nothing warps it: aimed on the render itself.
  if (found.spots.length === 0 || warp.active.length === 0) {
    const px = found.spots.length > 0 ? await decodePreview(before, SOURCE_EDGE) : undefined;
    const targets = found.spots.map((s) => ({ at: [s.x / size.width, s.y / size.height] as Point, size: Math.max(2 * s.d, MIN_ELLIPSE * found.scale) / size.width }));
    const avoid = [...existing.map((s) => spotOnPreview(photo.frame, s)), ...targets].map((s) => ({ at: s.at, size: s.size }));
    const specks = targets.map((t, i): SurveySpeck => {
      const camera = spotToCamera(photo.frame, { at: t.at, size: t.size, from: chooseSource(px as NonNullable<typeof px>, t.at, t.size, avoid.filter((o) => o.at !== t.at)) });
      return { ...(plain[i] as SurveySpeck), aim: { center: camera.center, source: camera.source, radius: camera.radius } };
    });
    const survey = asSurvey(specks);
    if (survey) await store.put(survey);
    return { ...base, specks, survey, reused: false };
  }

  // 3. Warped, on a dry run: the place on the sensor stays unknown (finding it needs the warps off: a write).
  if (!args.mayWrite) return { ...base, specks: plain, survey: undefined, reused: false };

  // 4. Warped: aimed on a render with the warps off, left off for the caller.
  const off = await applyRawSettings(ctx, session, [{ id, settings: warp.neutral }], args.names.off);
  state.toggled = { id, warp };
  const appliedOff = off.data.photos[0]?.applied ?? {};
  for (const [key, value] of Object.entries(warp.neutral)) {
    if (typeof appliedOff[key] === 'number' && Math.abs((appliedOff[key] as number) - value) > 1e-6) {
      throw new LrError('LR_ERROR', `Lightroom kept ${key} at ${String(appliedOff[key])} instead of ${value}: the spots cannot be aimed.`);
    }
  }
  const [cropNow] = await readSettings(ctx, [id], CROP_KEYS);
  const crop = Object.fromEntries(CROP_KEYS.filter((key) => key in settings).map((key) => [key, settings[key]]));
  const cropMoved = CROP_KEYS.some((key) => JSON.stringify(cropNow?.settings[key]) !== JSON.stringify(settings[key]));
  if (cropMoved) state.toggled.crop = crop;
  const [reread] = await readMasks(ctx, [id]);
  if (!reread) throw new LrError('NOT_FOUND', `Photo ${id} disappeared during the search.`);
  const aimFrame = reread.frame;
  const aimJpeg = await renderFull(ctx, id, true, 'with the geometry off');
  const aimSize = await uprightSize(aimJpeg);
  const unwarped = await searchImage(aimJpeg, options, undefined, scale);
  const fit = fitWarp(fractions(unwarped.spots, aimSize), fractions(found.spots, size));
  const paired = pairSpots(fractions(found.spots, size), fractions(unwarped.spots, aimSize), fit);
  const targets = paired.map((index) => {
    if (index === undefined) return undefined;
    const o = unwarped.spots[index] as FoundSpot;
    return { at: [o.x / aimSize.width, o.y / aimSize.height] as Point, size: Math.max(2 * o.d, MIN_ELLIPSE * unwarped.scale) / aimSize.width };
  });
  const px = await decodePreview(aimJpeg, SOURCE_EDGE);
  const aimed = targets.filter((t): t is { at: Point; size: number } => t !== undefined);
  const avoid = [...existing.map((s) => spotOnPreview(aimFrame, s)), ...aimed].map((s) => ({ at: s.at, size: s.size }));
  const specks = targets.map((t, i): SurveySpeck => {
    if (!t) return plain[i] as SurveySpeck;
    const camera = spotToCamera(aimFrame, { at: t.at, size: t.size, from: chooseSource(px, t.at, t.size, avoid.filter((o) => o.at !== t.at)) });
    return { ...(plain[i] as SurveySpeck), aim: { center: camera.center, source: camera.source, radius: camera.radius } };
  });
  const survey = asSurvey(specks);
  if (survey) await store.put(survey);
  return { ...base, specks, survey, reused: false, fit, cropMoved };
}

/** Puts back geometry left off by searchPhoto (its own write); true when Lightroom holds the old values again. */
export async function putGeometryBack(ctx: ToolContext, session: EditSession, toggle: Toggle, historyName: string): Promise<boolean> {
  const restore = { ...toggle.warp.saved, ...(toggle.crop ?? {}) };
  const { data } = await applyRawSettings(ctx, session, [{ id: toggle.id, settings: restore }], historyName);
  const applied = data.photos[0]?.applied ?? {};
  return Object.entries(toggle.warp.saved).every(([key, value]) => typeof applied[key] !== 'number' || Math.abs((applied[key] as number) - value) < 1e-6);
}

/** Lets Lightroom recompute the AI masks of a photo it flags after a write; true when it did. */
export async function settleAI(ctx: ToolContext, session: EditSession, id: number, historyName: string): Promise<boolean> {
  const [now] = await readMasks(ctx, [id]);
  if (now?.row.ai?.needsUpdate !== true) return false;
  const done = await requestAiUpdate(ctx, session, [id], historyName);
  const row = done.data.photos[0];
  if (row?.ai?.needsUpdate === true) throw new LrError('LR_ERROR', `the AI masks are still out of date after an update (${row.aiUpdate?.error ?? 'no reason given'})`);
  return true;
}

/** "Dust map of ILCE-7M4 on 2026-07-31: 12 other frames, 7 at f/5.6 or smaller." */
function mapLine(s: Searched, coverage: { frames: number; small: number; lightroomDust: number } | undefined): string {
  if (!s.sensor) return 'A rendered file (not a raw): its pixels are not the sensor\'s, so the dust map cannot speak for it.';
  if (!s.survey || !coverage) return '';
  return (
    `Dust map of ${s.survey.body} on ${s.survey.day}: ${coverage.frames} other frame(s) surveyed, ${coverage.small} at f/${DUST_MAP.minAperture} or smaller` +
    ` (this one ${s.survey.aperture ? `f/${s.survey.aperture}` : 'aperture unknown'})` +
    `${coverage.lightroomDust > 0 ? `, ${coverage.lightroomDust} with Lightroom's own Dust Removal on (they show only the dust it left)` : ''}. ` +
    `A speck is dust when two other frames at f/${DUST_MAP.minAperture} or smaller show a speck within ${DUST_MAP.tolerancePx} px of it on the sensor, ` +
    `and this photo and those frames span ${DUST_MAP.minGapMs / 60_000} minutes or more.`
  );
}

/** Lightroom's own Dust Removal on the photo searched. */
function lightroomDustLine(s: Searched): string {
  return s.lightroomDust > 0
    ? `Lightroom's own Dust Removal is on this photo (${s.lightroomDust} area${s.lightroomDust === 1 ? '' : 's'} healed, Remove panel): the dust it removed is gone from the render; what is found here is what it left.`
    : '';
}

export function registerDustTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'remove_dust',
    {
      title: 'Remove sensor dust',
      description:
        'Finds sensor dust on one photo in Lightroom (soft, faint dark specks, 2 to 14 levels) over the whole frame at full ' +
        'size, as ps_remove_dust does, and heals in one write ("Claude – remove dust N spots", heal spots added to the ' +
        'existing ones) only what is dust: a speck the dust map confirms (two other frames of the same camera body, the same ' +
        'day, at f/5.6 or smaller, show a speck at the same place on the sensor, and this photo and those frames span 5 ' +
        "minutes or more: build the " +
        "day's map with map_dust first), every speck inside `area` (you vouch for it: the sky, flat water), or with " +
        'heal: "all" every speck found (after you looked at a dry run). The finder alone takes plaster, pavement, fabric ' +
        'and skin marks for dust: off the map and outside `area` nothing is healed and the answer lists them (grey). A ' +
        'rendered file (PSD, TIFF, JPEG) has no dust map: give `area` or heal "all". Lightroom\'s own Dust Removal (Remove ' +
        'panel) is read, not driven: on a photo that has it the finder sees only the dust it left. On a photo with Upright, Transform ' +
        'or a lens profile the spots would land 1–4 % off: the tool aims them on a render with those off (history step ' +
        '"Claude – dust search (geometry off)") and puts them back in the write of the spots, unless map_dust already ' +
        'surveyed the photo on its present crop. New spots can put the AI masks out of date: the tool lets Lightroom ' +
        'recompute them. Afterwards it renders and searches again and says which specks are still there; if that check ' +
        'cannot run, the answer says "NOT CHECKED" and the spots stay written. Returns the photo with the spots circled ' +
        '(green healed, red still there, yellow written but not checked, orange not aimed, grey found but not dust by the ' +
        'map) and a grey local-contrast zoom where they are densest, before and after. dry_run: true circles and numbers ' +
        'what it found and what it would heal, and changes nothing; skip leaves found spots alone (their x, y from the dry ' +
        `run). A hair, a scratch or a thin curl is not round: remove it with remove_spots. More than ${MAX_DUST_SPOTS} spots ` +
        `to heal: nothing is written. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        area: AreaSchema.optional().describe('Heal every speck found here (fractions of the photo as get_preview shows it), whether the map knows it or not: the sky, flat water. Specks outside it are left alone.'),
        heal: z
          .enum(['map', 'all'])
          .default('map')
          .describe('"map" (default): only specks the dust map confirms (and any inside area). "all": every speck found, as a dry run listed them (minus skip).'),
        skip: z
          .array(z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }))
          .max(50)
          .optional()
          .describe(`Found spots to leave alone: their x, y from a dry run (fractions of the photo). Takes any spot within ${SKIP_REACH * 100} % of the width.`),
        sensitivity: z.enum(['normal', 'high']).default('normal').describe('"high" finds fainter spots and spots on rougher areas (haze over hills); check its circles.'),
        dry_run: z.boolean().default(false).describe('Find, number and circle the spots, say which the map confirms; write nothing.')
      }),
      annotations: { title: 'Remove sensor dust', ...WRITE }
    },
    async (args) => {
      const started = Date.now();
      const seconds = (): string => `(${((Date.now() - started) / 1000).toFixed(1)} s)`;
      const state: { toggled?: Toggle } = {};
      try {
        const s = await searchPhoto(ctx, session, { id: args.id, sensitivity: args.sensitivity, mayWrite: !args.dry_run, names: DUST_NAMES }, state);
        const { id, photo, size, found, before, existing, warp } = s;
        const area = args.area ? toBounds(args.area, size) : undefined;
        const inArea = (sp: FoundSpot): boolean => !area || (sp.x >= area.left && sp.x < area.right && sp.y >= area.top && sp.y < area.bottom);
        const index = new Map(found.spots.map((sp, i) => [sp, i]));
        const candidates = found.spots.filter(inArea);
        const skipped = args.skip ? nearAny(candidates, args.skip, size, SKIP_REACH) : new Set<FoundSpot>();
        const kept = candidates.filter((sp) => !skipped.has(sp));
        const speckOf = (sp: FoundSpot): SurveySpeck => s.specks[index.get(sp) as number] as SurveySpeck;

        // Which of them are dust.
        let verdicts: Array<SpeckVerdict | undefined> = [];
        let coverage: { frames: number; small: number; lightroomDust: number } | undefined;
        if (s.survey) {
          const others = (await dustStore(ctx.config.home).day(s.survey.body, s.survey.day)).filter((o) => o.id !== id);
          verdicts = judgeSpecks({ ...s.survey, specks: s.specks }, others);
          coverage = dayCoverage(s.survey, others);
        }
        const verdictOf = (sp: FoundSpot): SpeckVerdict | undefined => verdicts[index.get(sp) as number];
        const trustAll = args.heal === 'all' || area !== undefined;
        const isDust = (sp: FoundSpot): boolean => trustAll || verdictOf(sp)?.dust === true;
        const toHeal = kept.filter((sp) => isDust(sp));
        const offMap = kept.filter((sp) => !isDust(sp));
        const unknownPlace = !trustAll && s.sensor && !s.survey && kept.length > 0;

        const searched = `${args.sensitivity} sensitivity, ${found.tiles} tile${found.tiles === 1 ? '' : 's'} at 1/${found.scale.toFixed(1)}${area ? `, area ${boundsText(area, size)}` : ''}`;
        const k = OVERVIEW_EDGE / Math.max(size.width, size.height);
        const window = densestWindow(toHeal.length > 0 ? toHeal : kept.length > 0 ? kept : found.spots, size, Math.max(1200, Math.round(Math.min(size.width, size.height) / 3.5)));
        const ellipse = (sp: FoundSpot): Bounds => spotEllipse(sp, size, found.scale);
        const noteOf = (sp: FoundSpot): string => {
          if (trustAll) return '';
          const v = verdictOf(sp);
          if (!v) return unknownPlace ? ' — place on the sensor unknown on a dry run' : ' — not placed on the sensor';
          return v.dust ? ` — dust (also on ${v.seenOn.map((o) => `#${o}`).join(', ')})` : v.seenOn.length > 0 ? ` — seen on ${v.seenOn.map((o) => `#${o}`).join(', ')}, not confirmed` : ' — not on the dust map';
        };
        const list = (spots: readonly FoundSpot[], note?: (sp: FoundSpot) => string): string[] => {
          const lines = spots.slice(0, LIST_MAX).map((sp, i) => spotLine(i + 1, sp, size, note?.(sp) ?? ''));
          if (spots.length > LIST_MAX) lines.push(`  … and ${spots.length - LIST_MAX} more (in the structured result).`);
          return lines;
        };
        const structuredSpots = (spots: readonly FoundSpot[]) =>
          spots.map((sp, i) => ({ n: i + 1, x: +(sp.x / size.width).toFixed(4), y: +(sp.y / size.height).toFixed(4), d: sp.d, depth: sp.depth, dust: isDust(sp), seenOn: verdictOf(sp)?.seenOn ?? [] }));
        const warpLine =
          warp.active.length > 0
            ? s.reused
              ? `This photo has ${warp.active.join(', ')}: the spots are aimed from its survey on disk (same crop and geometry), no geometry step needed.`
              : `This photo has ${warp.active.join(', ')}: spots placed on the render would land 1–4 % off, so the search that aims them turns ${warp.active.length === 1 ? 'it' : 'them'} off for one render and puts ${warp.active.length === 1 ? 'it' : 'them'} back with the spots.`
            : 'No lens distortion, Upright or Transform on this photo: the spots are aimed on the render itself.';
        const whyNone = (): string => {
          if (kept.length === 0) return '';
          if (!s.sensor) return 'A rendered file has no dust map: give area (the sky) or heal: "all" once a dry run shows the circles sit on dust.';
          if (unknownPlace) return 'On a dry run the place of these specks on the sensor is unknown (the photo is warped): map_dust over the day\'s frames places them and says which are dust.';
          if (coverage && coverage.small < 2) return `Fewer than two other frames of this body that day at f/${DUST_MAP.minAperture} or smaller are surveyed (${coverage.small}): run map_dust over the day's frames, or give area (the sky).`;
          return 'None of them is on the dust map: plaster, pavement, fabric and skin marks look like dust to the finder. Heal real dust the map does not know with area or remove_spots.';
        };
        const lineMap = mapLine(s, coverage);
        const common = {
          id,
          found: kept.length,
          skipped: skipped.size,
          dust: toHeal.length,
          notDust: offMap.length,
          spots: structuredSpots(kept),
          rejected: found.rejected,
          warps: warp.active,
          lightroomDust: s.lightroomDust,
          map: s.survey && coverage ? { body: s.survey.body, day: s.survey.day, otherFrames: coverage.frames, smallAperture: coverage.small, lightroomDust: coverage.lightroomDust, reusedSurvey: s.reused } : undefined
        };

        const tooMany = toHeal.length > MAX_DUST_SPOTS;
        if (args.dry_run || toHeal.length === 0 || tooMany) {
          let wroteBack: boolean | undefined;
          if (state.toggled) {
            const toggle = state.toggled;
            state.toggled = undefined;
            wroteBack = await putGeometryBack(ctx, session, toggle, DUST_NAMES.back);
          }
          const marks: Mark[] = [
            ...kept.map((sp, i) => ({ box: ellipse(sp), label: String(i + 1), color: isDust(sp) ? '#00ff66' : '#9a9a9a' })),
            ...[...skipped].map((sp) => ({ box: ellipse(sp), color: '#5a5a5a' }))
          ];
          const views = [await circled(await overview(before), marks, { left: 0, top: 0 }, k)];
          if (kept.length > 0) views.push(await circled(await windowView(before, window), marks, window, ZOOM_EDGE / (window.right - window.left)));
          const head =
            kept.length === 0
              ? `No dust found on #${id} (${searched})${skipped.size > 0 ? `; ${skipped.size} spot(s) skipped as asked` : ''}. Nothing was written.`
              : tooMany
                ? `${toHeal.length} spots to heal on #${id} (${searched}): more than ${MAX_DUST_SPOTS} is texture or a very dusty sensor, not something to heal blind. ` +
                  'Nothing was written. Search a smaller area (the sky), or take the photo to Photoshop (ps_remove_dust).'
                : args.dry_run
                  ? `Found ${kept.length} spot${kept.length === 1 ? '' : 's'} on #${id} (${searched}); ${toHeal.length} would be healed (green), ${offMap.length} left alone (grey). Nothing was written (dry run).`
                  : `Found ${kept.length} spot${kept.length === 1 ? '' : 's'} on #${id} (${searched}), none to heal. Nothing was healed.`;
          const lines = [
            head,
            photoLine(photo.row),
            ...(kept.length > 0 ? ['Spots (x, y as fractions of the photo):', ...list(kept, noteOf)] : []),
            toHeal.length === 0 ? whyNone() : '',
            lightroomDustLine(s),
            lineMap,
            skipped.size > 0 ? `Skipped (dark grey circles): ${skipped.size}.` : '',
            kept.length > 0 ? `Image 1: the photo with each spot circled and numbered (green: would be healed, grey: left alone); image 2: local contrast (grey) where they are densest, ${boundsText(window, size)}.` : 'Image: the photo.',
            rejectedLine(found),
            wroteBack === false ? 'The geometry was NOT put back as it was: check the Transform and Lens Corrections panels.' : wroteBack ? 'The geometry turned off to place the specks was put back (history step "Claude – dust search done (geometry back)").' : '',
            kept.length > 0 && toHeal.length > 0 && !tooMany ? warpLine : '',
            seconds()
          ].filter(Boolean);
          return images(views, lines.join('\n'), { ...common, dryRun: args.dry_run, written: false, geometryRestored: wroteBack, lines });
        }

        // Aims of the specks to heal; those whose place on the sensor stayed unknown are not aimed.
        const healed: FoundSpot[] = [];
        const notAimed: FoundSpot[] = [];
        const aims: SurveyAim[] = [];
        for (const sp of toHeal) {
          const aim = speckOf(sp).aim;
          if (aim) {
            healed.push(sp);
            aims.push(aim);
          } else notAimed.push(sp);
        }
        const spots = aims.map((a) => buildSpot({ type: 'heal', center: a.center, source: a.source, radius: a.radius, opacity: 1 }));
        const historyName = `Claude – remove dust ${spots.length} spot${spots.length === 1 ? '' : 's'}`;
        const toggle = state.toggled;
        const restore = toggle ? { ...toggle.warp.saved, ...(toggle.crop ?? {}) } : {};
        if (spots.length === 0 && !toggle) throw new LrError('INTERNAL', 'No spot could be aimed.');
        const { data, snapshotName } = await applyRawSettings(
          ctx,
          session,
          [{ id, settings: { ...(spots.length > 0 ? { RetouchAreas: [...existing, ...spots] } : {}), ...restore } }],
          spots.length > 0 ? historyName : DUST_NAMES.back
        );
        const applied = data.photos[0]?.applied ?? {};
        const back = toggle ? Object.entries(toggle.warp.saved).every(([key, value]) => typeof applied[key] !== 'number' || Math.abs((applied[key] as number) - value) < 1e-6) : true;
        state.toggled = undefined;
        const stored = readSpots(applied.RetouchAreas).length;

        // What is left. From here on the spots are written: a failure is said in the answer, never thrown.
        let after: Buffer | undefined;
        let again: ImageSearch | undefined;
        let aiUpdated = false;
        let unverified = '';
        try {
          // The flag can come a moment after the write: a render refused for it is tried once more after an update.
          for (let round = 0; after === undefined; round++) {
            aiUpdated = (await settleAI(ctx, session, id, AI_AFTER_DUST)) || aiUpdated;
            try {
              after = await renderFull(ctx, id, true, 'after the spots');
            } catch (error) {
              if (round > 0 || toLrError(error).code !== NOT_RENDERED) throw error;
            }
          }
          again = await searchImage(after, DUST_SENSITIVITY[args.sensitivity], undefined, s.scale);
          // A flag that came during the search: the photo is left renderable.
          aiUpdated = (await settleAI(ctx, session, id, AI_AFTER_DUST)) || aiUpdated;
        } catch (error) {
          const e = toLrError(error);
          unverified = e.code === 'STILL_RUNNING' ? 'Lightroom is still computing the AI masks of this photo' : e.message;
          ctx.log?.warn?.(`remove_dust #${id}: spots written, check after failed: ${e.code} ${e.message}`);
        }
        const checked = again !== undefined && !unverified;
        const still = again && checked ? nearAny(healed, fractions(again.spots, size).map(([x, y]) => ({ x, y })), size, STILL_REACH) : new Set<FoundSpot>();
        const left = healed.filter((sp) => still.has(sp));
        const marks: Mark[] = [
          ...healed.map((sp) => ({ box: ellipse(sp), color: !checked ? '#ffe14d' : still.has(sp) ? '#ff3b3b' : '#00ff66' })),
          ...notAimed.map((sp) => ({ box: ellipse(sp), color: '#ffa31a' })),
          ...offMap.map((sp) => ({ box: ellipse(sp), color: '#9a9a9a' }))
        ];
        const views: Buffer[] = [];
        try {
          views.push(await circled(await overview(after ?? before), marks, { left: 0, top: 0 }, k));
          if (after) views.push((await buildPair(await windowView(before, window), await windowView(after, window), ZOOM_EDGE)).data);
        } catch (error) {
          ctx.log?.warn?.(`remove_dust #${id}: views failed: ${toLrError(error).message}`);
        }

        const lines = [
          spots.length > 0
            ? `Healed ${spots.length} dust spot${spots.length === 1 ? '' : 's'} on #${id} — history step "${data.historyName ?? historyName}" (${searched}).`
            : `No spot was written on #${id}: none of the ${toHeal.length} to heal could be aimed.`,
          photoLine(photo.row),
          trustAll ? (area ? 'Healed every speck found inside area, as asked.' : 'Healed every speck found (heal: "all"), as asked.') : `Healed only the specks the dust map confirms; ${offMap.length} other(s) left alone (grey).`,
          ...(!trustAll && healed.length > 0 ? ['Healed:', ...list(healed, noteOf)] : []),
          ...(offMap.length > 0 ? ['Left alone (grey; heal one that is dust with area or remove_spots):', ...list(offMap, noteOf)] : []),
          lightroomDustLine(s),
          lineMap,
          warp.active.length > 0 && toggle
            ? `Aimed on a render with ${warp.active.join(', ')} off (history step "${DUST_NAMES.off}"), ` +
              `paired with the photo as delivered by a ${s.fit?.kind ?? 'none'} map over ${s.fit?.pairs ?? 0} specks; ${back ? 'put back' : 'NOT put back as they were: check the Transform and Lens Corrections panels'} in the same write as the spots.`
            : warp.active.length > 0 && s.reused
              ? `Aimed from the survey on disk (${warp.active.join(', ')} unchanged since): no geometry step.`
              : '',
          s.cropMoved ? 'Lightroom moved the crop when the geometry went off: the crop was put back as it was in the same write.' : '',
          s.updatedFirst ? `The AI masks of this photo were out of date (Lightroom renders nothing then): updated first, history step "${DUST_NAMES.aiBefore}".` : '',
          aiUpdated ? `The new spots put the AI masks out of date: Lightroom recomputed them (history step "${AI_AFTER_DUST}", then its own "Update AI Settings").` : '',
          existing.length > 0 ? `The photo already had ${existing.length} spot(s): they are kept.` : '',
          stored > 0 && stored !== existing.length + spots.length ? `Lightroom holds ${stored} spot(s), not the ${existing.length + spots.length} expected: check with get_preview.` : '',
          notAimed.length > 0
            ? `Not aimed (orange): ${notAimed.length} spot(s) not found again on the search with the geometry off (at an edge, or too faint there): heal them with remove_spots and verify: true.`
            : '',
          !checked
            ? `NOT CHECKED: the spots are written, but the search after could not run (${unverified || 'no render'}). ` +
              'Check with remove_dust dry_run: true once list_masks says the AI masks are up to date (update_ai_masks if not).'
            : left.length === 0
              ? `Searched again after: none of the healed specks is still there${(again?.spots.length ?? 0) > 0 ? ` (${again?.spots.length} other spot(s) found; a dry run lists them)` : ''}.`
              : `Searched again after: ${left.length} of ${healed.length} still there (red): ${left
                  .slice(0, 8)
                  .map((sp) => `(${f3(sp.x / size.width)}, ${f3(sp.y / size.height)})`)
                  .join(', ')}${left.length > 8 ? '…' : ''}. Call again (a second pass), or heal them with remove_spots and verify: true.`,
          views.length === 2
            ? `Image 1: the photo after, each spot circled (green healed, red still there, orange not aimed, grey not dust by the map); image 2: local contrast (grey), left before, right after, ${boundsText(window, size)}.`
            : views.length === 1
              ? `Image: the photo ${after ? 'after' : 'before'}, each spot circled (${checked ? 'green healed, red still there' : 'yellow written, not checked'}, orange not aimed, grey not dust by the map).`
              : '',
          rejectedLine(found),
          data.snapshots ? snapshotLine(snapshotName, data.snapshots, 'change') : '',
          'Undo in Lightroom: Edit > Undo (Ctrl+Z).',
          seconds()
        ].filter(Boolean);
        return images(views, lines.join('\n'), {
          ...common,
          dryRun: false,
          written: spots.length > 0,
          historyName: spots.length > 0 ? (data.historyName ?? historyName) : undefined,
          healed: spots.length,
          checked,
          notChecked: checked ? undefined : unverified || 'no render',
          aiMasksUpdated: aiUpdated || s.updatedFirst,
          stillThere: checked ? structuredSpots(left) : null,
          notAimed: structuredSpots(notAimed),
          fit: s.fit ? { kind: s.fit.kind, pairs: s.fit.pairs, rms: +s.fit.rms.toFixed(4) } : undefined,
          geometryRestored: back,
          stored,
          lines
        });
      } catch (error) {
        if (state.toggled) {
          const toggle = state.toggled;
          try {
            await putGeometryBack(ctx, session, toggle, DUST_NAMES.back);
          } catch (again) {
            const values = Object.entries({ ...toggle.warp.saved, ...(toggle.crop ?? {}) })
              .map(([key, value]) => `${key} ${JSON.stringify(value)}`)
              .join(', ');
            return errorResult(
              new LrError(
                toLrError(error).code,
                `${toLrError(error).message} The geometry could NOT be put back (${toLrError(again).message}): set ${values} on #${toggle.id} (Transform and Lens Corrections panels), or restore the "Claude – before" snapshot.`
              ),
              ctx.log
            );
          }
        }
        return errorResult(error, ctx.log);
      }
    }
  );
}
