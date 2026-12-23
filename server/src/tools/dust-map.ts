/**
 * map_dust: the dust map of a day, built from its frames, so remove_dust heals dust and leaves the picture alone.
 *
 * Each photo given is searched as remove_dust searches it (searchPhoto in ./dust.ts) and kept as a survey: every speck
 * with its place on the sensor. remove_dust heals a speck of a photo when two other frames of its body, the same day,
 * at f/5.6 or smaller show a speck at its place on the sensor, and the photo and those frames span five minutes or
 * more (src/retouch/dust-map.ts). Nothing is healed here.
 * - A frame carrying Lightroom's own Dust Removal shows only the dust Lightroom left: it is surveyed and said.
 *
 * - Placing a speck on the sensor needs the lens profile, Upright and Transform off for one render when they are on:
 *   on a virtual copy the tool turns them off ("Claude – dust map (geometry off)") and back at once ("Claude – dust map
 *   done (geometry back)"); a master is never written, so a warped master is skipped (survey a copy of it).
 * - A rendered file (PSD, TIFF, JPEG) is not the sensor's frame: skipped.
 * - A photo whose survey is on disk and whose crop and warps have not changed is not rendered again (`fresh` forces it).
 * - It runs as a job: a large set answers "still mapping", and the same call follows it.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import sharp from 'sharp';
import * as z from 'zod';
import type { DustSensitivity } from '../image/dust-search.js';
import type { LrClient } from '../lr/client.js';
import { LrError, toLrError } from '../lr/errors.js';
import {
  apertureOf,
  bodyKey,
  dayClusters,
  DUST_MAP,
  dustStore,
  type DustSpot,
  isSensorFrame,
  judgeSpecks,
  lightroomDustAreas,
  type Survey
} from '../retouch/dust-map.js';
import { CROP_KEYS, WARP_READ_KEYS, warpState } from '../retouch/dust.js';
import { EditSession } from '../session.js';
import { parsePluginResult, PhotoIdSchema, PhotoInfosSchema } from './catalog.js';
import { errorResult, HANDS_OFF, textResult, WRITE, type ToolContext } from './context.js';
import { readSettings } from './develop.js';
import { geometryOf, putGeometryBack, searchPhoto, type SearchNames, settleAI, type Toggle } from './dust.js';
import { readMasks } from './masks.js';

export const MAX_MAP_PHOTOS = 200;
/** Photos searched side by side (Lightroom renders four at a time). */
const WORKERS = 4;
const INFO_TIMEOUT_MS = 30_000;
const PLOT_WIDTH = 1200;
const MAX_PLOTS = 4;

const MAP_NAMES: SearchNames = {
  off: 'Claude – dust map (geometry off)',
  back: 'Claude – dust map done (geometry back)',
  aiBefore: 'Claude – update AI masks (before dust map)'
};
const AI_AFTER_MAP = 'Claude – update AI masks (after dust map)';

interface PhotoOutcome {
  id: number;
  name: string;
  status: 'surveyed' | 'reused' | 'skipped' | 'failed';
  reason?: string;
  survey?: Survey;
  geometry?: boolean;
  aiUpdated?: boolean;
}

interface Job {
  key: string;
  startedAt: number;
  total: number;
  done: number;
  promise: Promise<PhotoOutcome[]>;
}

const jobs = new WeakMap<LrClient, Map<string, Job>>();

const pct = (v: number): string => v.toFixed(3);

/** The day's dust drawn on the sensor (landscape, as the camera sees it): green dust, orange seen twice, grey once. */
export async function sensorPlot(day: string, body: string, spots: readonly DustSpot[], sensor: { width: number; height: number }): Promise<Buffer> {
  const w = PLOT_WIDTH;
  const h = Math.round((PLOT_WIDTH * sensor.height) / sensor.width);
  const dots = spots
    .map((s) => {
      const color = s.dust ? '#00d65a' : s.frames.length > 1 ? '#ff9a1a' : '#8a8a8a';
      const r = s.dust || s.frames.length > 1 ? 5 + Math.min(10, s.frames.length * 1.5) : 3;
      return `<circle cx="${(s.at[0] * w).toFixed(1)}" cy="${(s.at[1] * h).toFixed(1)}" r="${r.toFixed(1)}" fill="none" stroke="${color}" stroke-width="${s.dust ? 3 : 2}"/>`;
    })
    .join('');
  const escape = (t: string): string => t.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c] as string);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h + 40}">` +
    `<rect width="${w}" height="${h + 40}" fill="#1e1e1e"/><rect x="0" y="40" width="${w}" height="${h}" fill="#2c2c2c" stroke="#555"/>` +
    `<text x="12" y="27" font-family="Segoe UI, Arial" font-size="20" fill="#ddd">${escape(`${body} · ${day} · sensor as the camera sees it · green dust, orange seen twice, grey once`)}</text>` +
    `<g transform="translate(0,40)">${dots}</g></svg>`;
  return sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
}

export function registerDustMapTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();
  const store = dustStore(ctx.config.home);
  const running = (): Map<string, Job> => {
    let map = jobs.get(ctx.client);
    if (!map) {
      map = new Map();
      jobs.set(ctx.client, map);
    }
    return map;
  };

  const surveyOne = async (raw: number | string, sensitivity: DustSensitivity, fresh: boolean): Promise<PhotoOutcome> => {
    const state: { toggled?: Toggle } = {};
    let id = typeof raw === 'number' ? raw : 0;
    let name = `#${raw}`;
    try {
      const info = parsePluginResult(PhotoInfosSchema, await ctx.client.request('get_photo_info', { ids: [raw] }, { timeoutMs: INFO_TIMEOUT_MS }), 'get_photo_info').photos[0];
      if (!info) return { id, name, status: 'failed', reason: 'not found' };
      id = info.id;
      name = `#${id} ${info.fileName ?? ''}${info.copyName ? ` (${info.copyName})` : ''}`.trim();
      if (!isSensorFrame(info.format)) return { id, name, status: 'skipped', reason: `a ${info.format ?? 'rendered'} file, not the sensor's frame` };
      const [photo] = await readMasks(ctx, [id]);
      if (!photo) return { id, name, status: 'failed', reason: 'not found' };
      const [current] = await readSettings(ctx, [id], ['FilterList', ...WARP_READ_KEYS, ...CROP_KEYS]);
      const settings = current?.settings ?? {};
      const copy = info.virtualCopy === true;
      const warp = warpState(settings);
      if (!fresh) {
        const stored = await store.get(bodyKey(info.camera), id);
        if (stored && stored.geometry === geometryOf(settings, photo.frame, sensitivity)) {
          // Lightroom's Dust Removal turned on or off since: said, the specks stay those of the search.
          const lightroomDust = lightroomDustAreas(settings.FilterList);
          if ((stored.lightroomDust ?? 0) === lightroomDust) return { id, name, status: 'reused', survey: stored };
          const { lightroomDust: _was, ...kept } = stored;
          const survey = { ...kept, ...(lightroomDust > 0 ? { lightroomDust } : {}) };
          await store.put(survey);
          return { id, name, status: 'reused', survey };
        }
      }
      if (!copy && warp.active.length > 0) {
        return { id, name, status: 'skipped', reason: `a master with ${warp.active.join(', ')} on: placing its specks needs them off for one render, and a master is never written. Survey a virtual copy of it.` };
      }
      if (!copy && photo.row.ai?.needsUpdate === true) {
        return { id, name, status: 'skipped', reason: 'a master whose AI masks are out of date: Lightroom does not render it, and a master is never written' };
      }
      const searched = await searchPhoto(ctx, session, { id, sensitivity, mayWrite: copy, fresh, names: MAP_NAMES }, state);
      let geometry = false;
      if (state.toggled) {
        const toggle = state.toggled;
        state.toggled = undefined;
        geometry = true;
        if (!(await putGeometryBack(ctx, session, toggle, MAP_NAMES.back))) {
          return { id, name, status: 'failed', reason: 'the geometry was NOT put back as it was: check the Transform and Lens Corrections panels', survey: searched.survey, geometry };
        }
      }
      const aiUpdated = copy ? await settleAI(ctx, session, id, AI_AFTER_MAP) : false;
      if (!searched.survey) return { id, name, status: 'failed', reason: 'no survey made (capture date or file path unknown)' };
      return { id, name, status: 'surveyed', survey: searched.survey, geometry, aiUpdated: aiUpdated || searched.updatedFirst };
    } catch (error) {
      if (state.toggled) {
        const toggle = state.toggled;
        try {
          await putGeometryBack(ctx, session, toggle, MAP_NAMES.back);
        } catch (again) {
          const values = Object.entries({ ...toggle.warp.saved, ...(toggle.crop ?? {}) })
            .map(([key, value]) => `${key} ${JSON.stringify(value)}`)
            .join(', ');
          return { id, name, status: 'failed', reason: `${toLrError(error).message} The geometry could NOT be put back (${toLrError(again).message}): set ${values} on #${toggle.id}.` };
        }
      }
      return { id, name, status: 'failed', reason: toLrError(error).message };
    }
  };

  const work = async (ids: Array<number | string>, sensitivity: DustSensitivity, fresh: boolean, job: { done: number }): Promise<PhotoOutcome[]> => {
    const out: PhotoOutcome[] = new Array(ids.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= ids.length) return;
        out[i] = await surveyOne(ids[i] as number | string, sensitivity, fresh);
        job.done++;
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, ids.length) }, worker));
    return out;
  };

  server.registerTool(
    'map_dust',
    {
      title: 'Map sensor dust',
      description:
        'Builds the dust map of a day so remove_dust heals dust and nothing else. Searches each photo given (1 to ' +
        `${MAX_MAP_PHOTOS}, raw files) over the whole frame at full size as remove_dust does, and keeps every speck with its place on ` +
        'the sensor (a survey, on disk). remove_dust heals a speck of a photo when two other frames of the same camera body, the ' +
        `same day, at f/${DUST_MAP.minAperture} or smaller, show a speck within ${DUST_MAP.tolerancePx} px of its place on the sensor, and the photo ` +
        `and those frames span ${DUST_MAP.minGapMs / 60_000} minutes or more (wide apertures hide dust; a burst repeats the scene), so a day needs ` +
        "three such frames or more. A frame with Lightroom's own Dust Removal on shows only the dust it left (said in the answer). " +
        'Give it the frames of a day, the more at small ' +
        'apertures the better (a shoot at f/8 to f/22 maps itself; a day at f/2 has no map). It heals nothing. On a virtual ' +
        'copy with a lens profile, Upright or Transform it turns them off for one render and back at once (history steps ' +
        '"Claude – dust map (geometry off)" and "… done (geometry back)"); a master with those on is skipped (a master is never ' +
        'written: survey a virtual copy of it); PSD, TIFF and JPEG files are skipped. A photo surveyed before on the same crop ' +
        'and geometry is not rendered again (fresh: true forces it), and remove_dust then aims its spots from the survey ' +
        'with no geometry step. Returns per day the dust spots (sensor fractions, the frames showing each) and a plot of the ' +
        'sensor, per photo the specks found and how many are dust. About 4 to 8 s per photo, four at a time: a large set ' +
        `answers "still mapping", and the same call follows it. ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_MAP_PHOTOS).describe('Photo ids (the #numbers from list_photos): the frames of one day or several, one body or several.'),
        sensitivity: z.enum(['normal', 'high']).default('normal').describe('As remove_dust: use the one remove_dust will use (a survey is kept per sensitivity).'),
        fresh: z.boolean().default(false).describe('Search again photos already surveyed on the same crop and geometry.')
      }),
      annotations: { title: 'Map sensor dust', ...WRITE }
    },
    async (args): Promise<CallToolResult> => {
      try {
        const key = JSON.stringify([args.ids, args.sensitivity, args.fresh]);
        const map = running();
        let job = map.get(key);
        if (!job) {
          const other = [...map.values()][0];
          if (other) {
            throw new LrError('BUSY', `A dust map is still being made (${other.done} of ${other.total} photos): one at a time. Call map_dust with the same arguments as that call to follow it.`);
          }
          const state = { key, startedAt: Date.now(), total: args.ids.length, done: 0 } as Job;
          state.promise = work(args.ids, args.sensitivity, args.fresh, state);
          state.promise.catch(() => undefined);
          job = state;
          map.set(key, job);
        }
        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([
          job.promise.then((data) => ({ data })),
          new Promise<{ data?: undefined }>((resolve) => {
            timer = setTimeout(() => resolve({}), ctx.config.longWaitMs);
          })
        ])
          .catch((error: unknown) => {
            map.delete(key);
            throw error;
          })
          .finally(() => clearTimeout(timer));
        if (!waited.data) {
          return textResult(
            `Still mapping: ${job.done} of ${job.total} photo(s) after ${Math.round((Date.now() - job.startedAt) / 1000)} s. Call map_dust again with the same arguments to follow it; the surveys made so far are kept.`,
            { running: true, done: job.done, total: job.total, elapsedMs: Date.now() - job.startedAt }
          );
        }
        map.delete(key);
        const outcomes = waited.data;
        const elapsed = ((Date.now() - job.startedAt) / 1000).toFixed(0);

        // The days touched, with every survey of them on disk (frames mapped in earlier calls count too).
        const days = new Map<string, { body: string; day: string; sensor: { width: number; height: number } }>();
        for (const o of outcomes) if (o.survey) days.set(`${o.survey.body}|${o.survey.day}`, { body: o.survey.body, day: o.survey.day, sensor: o.survey.sensor });
        const dayLines: string[] = [];
        const plots: Buffer[] = [];
        const structuredDays: Array<Record<string, unknown>> = [];
        const verdictsById = new Map<number, { dust: number; specks: number }>();
        for (const { body, day, sensor } of [...days.values()].sort((a, b) => a.day.localeCompare(b.day))) {
          const all = await store.day(body, day);
          const spots = dayClusters(all);
          const dust = spots.filter((s) => s.dust);
          const twice = spots.filter((s) => !s.dust && s.frames.length > 1);
          const frames = new Set(all.map((s) => s.path)).size;
          const small = new Set(all.filter((s) => (s.aperture ?? 0) >= DUST_MAP.minAperture).map((s) => s.path)).size;
          const dusted = new Set(all.filter((s) => (s.lightroomDust ?? 0) > 0).map((s) => s.path)).size;
          for (const o of outcomes) {
            if (!o.survey || o.survey.body !== body || o.survey.day !== day) continue;
            const verdicts = judgeSpecks(o.survey, all.filter((s) => s.id !== o.survey?.id));
            verdictsById.set(o.id, { dust: verdicts.filter((v) => v?.dust).length, specks: o.survey.specks.length });
          }
          dayLines.push(
            `${day} · ${body}: ${frames} frame(s) surveyed (${small} at f/${DUST_MAP.minAperture} or smaller` +
              `${dusted > 0 ? `, ${dusted} with Lightroom's own Dust Removal on: they show only the dust it left` : ''}) → ${dust.length} dust spot(s) confirmed` +
              (twice.length > 0 ? `, ${twice.length} more seen on two frames or more but not confirmed (wide aperture or one moment)` : '') +
              (small < 3 ? `. Fewer than three small-aperture frames: remove_dust cannot confirm dust on this day (two frames besides the photo); heal with area (the sky) instead.` : '.')
          );
          for (const s of dust.slice(0, 20)) dayLines.push(`  dust at (${pct(s.at[0])}, ${pct(s.at[1])}) of the sensor, on ${s.frames.length} frame(s): ${s.frames.map((f) => `#${f}`).join(', ')}`);
          if (dust.length > 20) dayLines.push(`  … and ${dust.length - 20} more (in the structured result).`);
          if (plots.length < MAX_PLOTS && spots.length > 0) plots.push(await sensorPlot(day, body, spots, sensor));
          structuredDays.push({
            body,
            day,
            frames,
            smallAperture: small,
            lightroomDust: dusted,
            dust: dust.map((s) => ({ x: +s.at[0].toFixed(4), y: +s.at[1].toFixed(4), frames: s.frames })),
            seenTwice: twice.length
          });
        }

        const photoLines = outcomes.map((o) => {
          if (o.status === 'skipped' || o.status === 'failed') return `  ${o.name}: ${o.status} — ${o.reason}`;
          const v = verdictsById.get(o.id);
          const ap = o.survey?.aperture ? `f/${o.survey.aperture}` : 'aperture unknown';
          return (
            `  ${o.name}: ${o.status === 'reused' ? 'survey on disk' : 'surveyed'}, ${ap}, ${v?.specks ?? 0} speck(s), ${v?.dust ?? 0} on the dust map` +
            (o.geometry ? ' (geometry off and back)' : '') +
            ((o.survey?.lightroomDust ?? 0) > 0 ? ` (Lightroom's Dust Removal on, ${o.survey?.lightroomDust} area(s))` : '') +
            (o.aiUpdated ? ' (AI masks recomputed)' : '')
          );
        });
        const count = (status: PhotoOutcome['status']): number => outcomes.filter((o) => o.status === status).length;
        const lines = [
          `Dust map: ${count('surveyed')} photo(s) surveyed, ${count('reused')} from disk, ${count('skipped')} skipped, ${count('failed')} failed (${elapsed} s). Nothing was healed.`,
          ...dayLines,
          'Photos:',
          ...photoLines,
          plots.length > 0 ? `Image${plots.length > 1 ? 's' : ''}: the sensor of each day (as the camera sees it, before rotation and crop), green dust, orange seen twice but not confirmed, grey once.` : '',
          'Next: remove_dust on each photo heals the specks on the map (a dry run first shows them green, the others grey).'
        ].filter(Boolean);
        return {
          content: [{ type: 'text', text: lines.join('\n') }, ...plots.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' }))],
          structuredContent: {
            running: false,
            days: structuredDays,
            photos: outcomes.map((o) => ({ id: o.id, status: o.status, reason: o.reason, specks: verdictsById.get(o.id)?.specks, dust: verdictsById.get(o.id)?.dust, aperture: o.survey?.aperture, day: o.survey?.day })),
            lines
          }
        };
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
