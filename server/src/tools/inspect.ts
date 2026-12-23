/**
 * inspect_photo: everything needed to judge one photo, in one call instead of four: the exact
 * render with its figures (as get_preview), every Develop panel with what is set in it or "nothing set" (as
 * get_develop_settings, plus the matched lens profile and what differs from a preset), the masks (as list_masks) and
 * the brief (style, look, notes). The plugin commands go out together: with the plugin's lanes the reads answer
 * while Lightroom renders.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { GROUP_LABELS, type Group } from '../params/definitions.js';
import { findParam, formatValue, groupOf, labelOf, rangeOf, sameValue } from '../params/params.js';
import { fitJpeg } from '../image/fit.js';
import { computeStats, statsChecks, statsText } from '../image/stats.js';
import { LrError, toLrError } from '../lr/errors.js';
import { keptText, renderPreviews } from '../lr/render-cache.js';
import { parsePluginResult, PhotoIdSchema, PhotoInfosSchema, photoInfoText, type PhotoInfo } from './catalog.js';
import { errorResult, READ_ONLY, type ToolContext } from './context.js';
import { groupSettings, readSettings } from './develop.js';
import { aiStatusLine, maskLine, POSITIONS_NOTE, readMasks, structuredMask, type ReadPhoto } from './masks.js';
import { getPreset } from './presets.js';
import { describe as describeFile, PreviewArgsSchema, previewResult } from './preview.js';
import { uprightName } from './upright.js';

const INFO_TIMEOUT_MS = 15_000;
/** inspect_photos: one export session for all the photos (about 1.1–1.5 s a photo, against 3.5–4.5 s one by one). */
export const MAX_INSPECT_PHOTOS = 8;
const BATCH_TIMEOUT_MS = 30_000;
const BATCH_TIMEOUT_PER_PHOTO_MS = 6_000;

/** The Develop panels, in the order a photo is edited (skill, section 4). */
export const PANELS: readonly Group[] = [
  'profile',
  'lens',
  'transform',
  'crop',
  'whiteBalance',
  'exposure',
  'tone',
  'presence',
  'toneCurve',
  'colorMixer',
  'colorGrading',
  'calibration',
  'detail',
  'effects'
];

/** Panels where "nothing set" is a finding (a panel left out), not the normal state of a slider group. */
export const VERDICT_PANELS: ReadonlySet<Group> = new Set(['lens', 'transform', 'crop', 'toneCurve', 'colorMixer', 'colorGrading', 'calibration', 'effects']);

/** Settings that describe a panel without being a decision (names, split points, versions). */
const NOT_A_DECISION = new Set([
  'ToneCurveName2012',
  'ProcessVersion',
  'LensProfileName',
  'CropLeft',
  'CropTop',
  'CropRight',
  'CropBottom',
  'CropConstrainToWarp',
  'ParametricShadowSplit',
  'ParametricMidtoneSplit',
  'ParametricHighlightSplit',
  'DefringePurpleHueLo',
  'DefringePurpleHueHi',
  'DefringeGreenHueLo',
  'DefringeGreenHueHi',
  'VignetteMidpoint',
  'LensProfileDistortionScale',
  'LensProfileVignettingScale'
]);

/** A grading hue colors nothing while its saturation is 0. */
const HUE_NEEDS: Record<string, string> = {
  SplitToningShadowHue: 'SplitToningShadowSaturation',
  ColorGradeMidtoneHue: 'ColorGradeMidtoneSat',
  SplitToningHighlightHue: 'SplitToningHighlightSaturation',
  ColorGradeGlobalHue: 'ColorGradeGlobalSat'
};

function isLinearCurve(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const flat = value.flat();
  return flat.length === 4 && flat[0] === 0 && flat[1] === 0 && flat[2] === 255 && flat[3] === 255;
}

/** Whether a stored value is the panel's resting state (slider at its default, straight curve, switch off). */
export function atRest(key: string, value: unknown): boolean {
  if (NOT_A_DECISION.has(key)) return true;
  const def = findParam(key);
  if (def?.type === 'curve') return isLinearCurve(value) || (Array.isArray(value) && value.length === 0);
  if (typeof value === 'number') {
    const range = def ? rangeOf(def) : undefined;
    if (range?.default !== undefined) return sameValue(value, range.default);
    return value === 0;
  }
  if (typeof value === 'boolean') return value === false;
  if (Array.isArray(value)) return value.length === 0;
  if (value !== null && typeof value === 'object') return Object.keys(value).length === 0;
  return value === undefined || value === null || value === '';
}

/** Lightroom stores these two switches as 0 / 1. */
const SWITCHES = new Set(['LensProfileEnable', 'AutoLateralCA']);

function shown(key: string, value: unknown): string {
  if (SWITCHES.has(key) && typeof value === 'number') return value === 0 ? 'off' : 'on';
  if (key === 'PerspectiveUpright') return uprightName(value);
  return formatValue(key, value);
}

export type PanelState = 'nothing set' | 'as the preset' | 'own values' | 'set';

export interface PanelReport {
  group: Group;
  label: string;
  state: PanelState;
  /** Settings away from their resting state, as "Label value". */
  set: string[];
  /** With a preset: the settings that differ from it, as "Label value (preset value)". */
  own: string[];
  note?: string;
}

/** The crop in words, or nothing for the full frame. */
function cropText(settings: Record<string, unknown>): string | undefined {
  const num = (key: string, fallback: number): number => (typeof settings[key] === 'number' ? (settings[key] as number) : fallback);
  const width = Math.abs(num('CropRight', 1) - num('CropLeft', 0));
  const height = Math.abs(num('CropBottom', 1) - num('CropTop', 0));
  const angle = num('CropAngle', 0);
  const cropped = settings.HasCrop === true || width < 0.999 || height < 0.999 || Math.abs(angle) > 0.005;
  if (!cropped) return undefined;
  // CropAngle is the opposite of the Angle slider.
  return `keeps about ${Math.round(width * height * 100)} % of the frame` + (Math.abs(angle) > 0.005 ? `, angle ${formatValue('CropAngle', -angle)}` : '');
}

/**
 * One report per panel: what is set, and against a preset which of those values are the photo's own. A panel of
 * VERDICT_PANELS with nothing away from rest is "nothing set".
 */
export function panelReports(settings: Record<string, unknown>, preset?: Record<string, unknown>): PanelReport[] {
  const grouped = groupSettings(settings, PANELS);
  const presetByGroup: Partial<Record<Group, Record<string, unknown>>> = {};
  for (const [key, value] of Object.entries(preset ?? {})) {
    const group = groupOf(key);
    (presetByGroup[group] ??= {})[key] = value;
  }
  const reports: PanelReport[] = [];
  for (const group of PANELS) {
    const values = grouped[group] ?? {};
    const set: string[] = [];
    const own: string[] = [];
    const idle = (key: string): boolean => {
      const needs = HUE_NEEDS[key];
      return needs !== undefined && atRest(needs, values[needs]);
    };
    for (const [key, value] of Object.entries(values)) {
      if (atRest(key, value) || idle(key)) continue;
      set.push(`${labelOf(key)} ${shown(key, value)}`);
    }
    const fromPreset = presetByGroup[group] ?? {};
    if (preset) {
      for (const [key, value] of Object.entries(values)) {
        if (NOT_A_DECISION.has(key) || idle(key)) continue;
        const inPreset = Object.prototype.hasOwnProperty.call(fromPreset, key);
        if (inPreset) {
          if (!sameValue(value, fromPreset[key])) own.push(`${labelOf(key)} ${shown(key, value)} (preset ${shown(key, fromPreset[key])})`);
        } else if (!atRest(key, value)) {
          own.push(`${labelOf(key)} ${shown(key, value)}`);
        }
      }
    }
    if (group === 'crop') {
      // The rectangle is four numbers nobody reads: say how much of the frame is kept, and the angle.
      const crop = cropText(values);
      set.length = 0;
      own.length = 0;
      if (crop) {
        set.push(crop);
        if (preset) own.push(crop);
      }
    }
    let state: PanelState;
    if (set.length === 0) state = 'nothing set';
    else if (!preset) state = 'set';
    else state = own.length > 0 ? 'own values' : 'as the preset';
    reports.push({ group, label: GROUP_LABELS[group], state, set, own });
  }
  return reports;
}

/** The lens panel in words: is a profile matched, is chromatic aberration removed. */
export function lensNote(settings: Record<string, unknown>): string {
  const enabled = settings.LensProfileEnable === 1 || settings.LensProfileEnable === true;
  const name = typeof settings.LensProfileName === 'string' && settings.LensProfileName !== '' ? settings.LensProfileName : undefined;
  const ca = settings.AutoLateralCA === 1 || settings.AutoLateralCA === true;
  const parts: string[] = [];
  if (!enabled) parts.push('profile corrections are off');
  else if (name) parts.push(`profile matched: "${name}"`);
  else {
    parts.push(
      'profile corrections are on but no profile name is stored for this lens (a built-in profile, or none matched): ' +
        'check a straight line near an edge, and say which it is'
    );
  }
  parts.push(ca ? 'chromatic aberration removed' : 'chromatic aberration not removed');
  return parts.join('; ');
}

function transformNote(settings: Record<string, unknown>): string | undefined {
  return atRest('PerspectiveUpright', settings.PerspectiveUpright) ? 'Upright off' : undefined;
}

function panelLine(report: PanelReport, verdict: boolean): string | undefined {
  if (report.state === 'nothing set') {
    if (!verdict && !report.note) return undefined;
    return `  ${report.label}: nothing set${report.note ? ` (${report.note})` : ''}.`;
  }
  const head = `  ${report.label}: ${report.set.join(', ')}`;
  const note = report.note ? ` (${report.note})` : '';
  if (report.state === 'as the preset') return `${head}${note} — as the preset, nothing of this photo's own.`;
  if (report.state === 'own values') {
    // Nothing of the panel is in the preset: the list above is already the photo's own.
    const allOwn = report.own.length === report.set.length && report.own.every((entry, index) => entry === report.set[index]);
    return allOwn ? `${head}${note} — not in the preset.` : `${head}${note} — own: ${report.own.join(', ')}.`;
  }
  return `${head}${note}.`;
}

interface Evidence {
  lines: string[];
  structured: Record<string, unknown>;
}

/** Panels, masks and brief of one photo, as text and as structured data. */
export function photoEvidence(input: {
  settings?: Record<string, unknown>;
  masks?: ReadPhoto | Error;
  preset?: { name: string; settings: Record<string, unknown> };
  info?: PhotoInfo;
  fileName?: string;
}): Evidence {
  const { settings, masks, preset, info } = input;
  const rendered = RENDERED_FILE.test(input.fileName ?? '');
  const lines: string[] = [];
  const structured: Record<string, unknown> = {};
  if (settings) {
    const reports = panelReports(settings, preset?.settings);
    for (const report of reports) {
      if (report.group === 'lens') report.note = lensNote(settings);
      if (report.group === 'transform') report.note = transformNote(settings);
    }
    if (rendered) {
      lines.push('A rendered file (its edit is in the pixels): the panels below are only what Lightroom adds on top of it.');
    }
    lines.push(preset ? `Develop panels, compared with the preset "${preset.name}":` : 'Develop panels:');
    for (const report of reports) {
      const line = panelLine(report, VERDICT_PANELS.has(report.group));
      if (line) lines.push(line);
    }
    const untouched = reports.filter((r) => VERDICT_PANELS.has(r.group) && r.state === 'nothing set').map((r) => r.label);
    const presetOnly = reports.filter((r) => VERDICT_PANELS.has(r.group) && r.state === 'as the preset').map((r) => r.label);
    if (untouched.length > 0 && !rendered) lines.push(`Nothing set in: ${untouched.join(', ')}. Decide each for this picture, or say why it stays.`);
    if (presetOnly.length > 0) lines.push(`Only the preset's values in: ${presetOnly.join(', ')}. A preset is where a photo starts.`);
    structured.panels = reports.map(({ group, state, set, own, note }) => ({
      panel: group,
      state,
      set,
      ...(preset ? { own } : {}),
      ...(note ? { note } : {})
    }));
    structured.lensProfile = typeof settings.LensProfileName === 'string' ? settings.LensProfileName : null;
    structured.untouchedPanels = untouched;
    structured.renderedFile = rendered;
    structured.presetOnlyPanels = presetOnly;
    if (preset) structured.preset = preset.name;
  }
  if (masks instanceof Error) {
    lines.push(`Masks not read: ${masks.message}`);
  } else if (masks) {
    lines.push(masks.masks.length === 0 ? 'Masks: none.' : `Masks: ${masks.masks.length}.`);
    const status = aiStatusLine(masks.row);
    if (status) lines.push(status);
    for (const mask of masks.masks) lines.push(maskLine(masks.frame, mask));
    structured.maskList = masks.masks.map((m) => structuredMask(masks.frame, m));
    structured.needsAIUpdate = masks.row.ai?.needsUpdate ?? null;
  }
  if (info) {
    lines.push('Photo:', photoInfoText(info));
    structured.photo = info;
  }
  return { lines, structured };
}

async function readInfos(ctx: ToolContext, ids: ReadonlyArray<number | string>): Promise<PhotoInfo[]> {
  try {
    const raw = await ctx.client.request('get_photo_info', { ids }, { timeoutMs: INFO_TIMEOUT_MS });
    return parsePluginResult(PhotoInfosSchema, raw, 'get_photo_info').photos;
  } catch (error) {
    ctx.log.warn('inspect: photo details not read', toLrError(error).message);
    return [];
  }
}

/** PSD, TIFF, JPEG…: the look was made before the file; untouched panels are no finding there. */
const RENDERED_FILE = /\.(psd|psb|tiff?|jpe?g|png|heic)$/i;

const sameId = (a: unknown, b: unknown): boolean => String(a) === String(b);

const PRESET_ARG = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe(
    "A preset name (as apply_preset takes it): each panel then says whether its values are the preset's or the photo's own. " +
      'Give the preset the edit started from, to see which panels were worked for this picture.'
  );

export const InspectArgsSchema = PreviewArgsSchema.extend({
  stats: z.boolean().default(true).describe('Histogram, clipping, color figures and checks of the render (default on).'),
  preset: PRESET_ARG,
  brief: z.boolean().default(true).describe('Also the photo details and the brief (Claude style, look, notes, stars, label, keywords).')
});
export type InspectArgs = z.infer<typeof InspectArgsSchema>;

export const InspectManyArgsSchema = z.strictObject({
  ids: z.array(PhotoIdSchema).min(1).max(MAX_INSPECT_PHOTOS).describe(`1 to ${MAX_INSPECT_PHOTOS} photo ids, rendered together in one pass.`),
  size: z
    .number()
    .int()
    .min(256)
    .max(1600)
    .default(1000)
    .describe('Long edge in pixels. 1000 is enough to judge tone, color and composition; details are judged with get_preview zoom.'),
  stats: z.boolean().default(true).describe('Histogram, clipping, color figures and checks of each render.'),
  preset: PRESET_ARG,
  brief: z.boolean().default(false).describe('Also the photo details and the brief of each photo.'),
  fresh: z.boolean().default(false).describe('Render again even where the server kept an exact render (after an edit made by hand in Lightroom).')
});
export type InspectManyArgs = z.infer<typeof InspectManyArgsSchema>;

export function registerInspectTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'inspect_photo',
    {
      title: 'Inspect a photo (one call)',
      description:
        'Everything needed to judge ONE photo in one call, instead of get_preview + get_develop_settings + list_masks + get_photo_info: ' +
        'the exact render with its statistics and checks (regions, zoom, guides, masks and gamut as in get_preview), then every Develop panel in editing order ' +
        '(profile, lens corrections with the matched lens profile, transform, crop, white balance, exposure, tone, presence, tone curve, color mixer, ' +
        'color grading, calibration, detail, effects) with what is set in it, or "nothing set" for a panel left untouched; with "preset", which values are ' +
        "the preset's and which are the photo's own; then the masks with their adjustments, and the brief. " +
        'Use it when starting on a photo, when coming back to one, and as the last look before calling it done: a panel that says "nothing set" or ' +
        '"as the preset" was not decided for this picture. Reuses the kept render like get_preview (fresh: true renders again). ' +
        'Several photos at once: inspect_photos.',
      inputSchema: InspectArgsSchema,
      annotations: { title: 'Inspect a photo (one call)', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        const { preset: presetName, brief, ...previewArgs } = args;
        // Sent together: the plugin's lanes answer the reads while Lightroom renders.
        const [preview, rows, maskPhotos, preset, infos] = await Promise.all([
          previewResult(ctx, previewArgs),
          readSettings(ctx, [args.id]),
          readMasks(ctx, [args.id]).catch((error: unknown) => toLrError(error)),
          presetName ? getPreset(ctx, presetName) : Promise.resolve(undefined),
          brief ? readInfos(ctx, [args.id]) : Promise.resolve([])
        ]);
        const evidence = photoEvidence({
          settings: rows[0]?.settings,
          fileName: rows[0]?.fileName,
          masks: maskPhotos instanceof Error ? maskPhotos : maskPhotos[0],
          preset,
          info: infos[0]
        });
        if (!(maskPhotos instanceof Error) && (maskPhotos[0]?.masks.length ?? 0) > 0) evidence.lines.push(POSITIONS_NOTE);
        return {
          ...preview,
          content: [...preview.content, { type: 'text', text: evidence.lines.join('\n') }],
          structuredContent: {
            ...((preview.structuredContent as Record<string, unknown> | undefined) ?? {}),
            ...evidence.structured,
            elapsedMs: Date.now() - started
          }
        };
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'inspect_photos',
    {
      title: 'Inspect several photos (one render pass)',
      description:
        `The same evidence as inspect_photo for 1 to ${MAX_INSPECT_PHOTOS} photos, rendered together in one export pass: about three times faster a photo ` +
        'than one call each (about 1.1 s a photo at 1000 px). Per photo: the render, its statistics and checks, every Develop panel with what is set or ' +
        '"nothing set" (lens profile matched, chromatic aberration, Upright mode, crop), with "preset" what is the photo\'s own, and its masks. ' +
        'Use it to read the photos of a scene before editing them, to review a batch after editing, and to compare frames of one moment. ' +
        'No regions, zoom, guides or gamut here: those are inspect_photo and get_preview, one photo at a time.',
      inputSchema: InspectManyArgsSchema,
      annotations: { title: 'Inspect several photos (one render pass)', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        const ids = args.ids;
        const [files, rows, maskPhotos, preset, infos] = await Promise.all([
          renderPreviews(
            ctx.client,
            ctx.config.home,
            ctx.renders,
            ids,
            { maxSize: args.size, quality: 0.85, mode: 'render', timeoutMs: BATCH_TIMEOUT_MS + BATCH_TIMEOUT_PER_PHOTO_MS * ids.length },
            args.fresh
          ),
          readSettings(ctx, ids),
          readMasks(ctx, ids).catch((error: unknown) => toLrError(error)),
          args.preset ? getPreset(ctx, args.preset) : Promise.resolve(undefined),
          args.brief ? readInfos(ctx, ids) : Promise.resolve([])
        ]);
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
        const photos: Array<Record<string, unknown>> = [];
        let rendered = 0;
        for (const id of ids) {
          const file = files.find((f) => sameId(f.id, id));
          const lines: string[] = [];
          const structured: Record<string, unknown> = { id };
          if (file?.data) {
            if (!file.kept) rendered += 1;
            if (file.source === 'render') ctx.session?.rememberBefore(file.id, file.data);
            const image = await fitJpeg(file.data, { maxEdge: args.size });
            content.push({ type: 'image', data: image.data.toString('base64'), mimeType: 'image/jpeg' });
            lines.push(
              `${describeFile(file)} — ${image.width} × ${image.height} px, ` +
                (file.kept ? keptText(file) : 'rendered with the current Develop settings') +
                '.'
            );
            if (file.warning) lines.push(`Warning: ${file.warning}`);
            Object.assign(structured, { fileName: file.fileName, width: image.width, height: image.height, kept: file.kept === true });
            if (args.stats) {
              const stats = await computeStats(file.data);
              lines.push(statsText(stats));
              structured.stats = stats;
              structured.checks = statsChecks(stats);
            }
          } else {
            lines.push(`#${String(id)}: no render (${file?.error ?? 'Lightroom returned no preview for it'}).`);
            structured.error = file?.error ?? 'no preview';
          }
          const evidence = photoEvidence({
            settings: rows.find((r) => sameId(r.id, id))?.settings,
            fileName: rows.find((r) => sameId(r.id, id))?.fileName,
            masks: maskPhotos instanceof Error ? maskPhotos : maskPhotos.find((m) => sameId(m.row.id, id)),
            preset,
            info: infos.find((i) => sameId(i.id, id))
          });
          content.push({ type: 'text', text: [...lines, ...evidence.lines].join('\n') });
          photos.push({ ...structured, ...evidence.structured });
        }
        if (content.length === 0) throw new LrError('PROTOCOL', 'The Lightroom plugin returned nothing for these photos.');
        const elapsedMs = Date.now() - started;
        content.push({
          type: 'text',
          text: `${ids.length} photo(s), ${rendered} rendered in one pass, ${ids.length - rendered} from kept renders, in ${(elapsedMs / 1000).toFixed(1)} s.`
        });
        return { content, structuredContent: { photos, rendered, elapsedMs } };
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
