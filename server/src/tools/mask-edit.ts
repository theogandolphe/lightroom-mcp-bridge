/**
 * Mask writes through the settings table: the server reads the full mask table, changes it, and the plugin writes
 * it back after checking that nothing changed in between (mask_write). One named history step per photo.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import {
  addPointColor,
  AMOUNT,
  checkCurve,
  CURVE_CHANNELS,
  type CurveChannel,
  curveAt,
  type CurvePoint,
  type Curves,
  curvesText,
  findLocal,
  findMask,
  formatAdjustment,
  type LocalClamp,
  LOCAL_PARAMS,
  MAX_CURVE_POINTS,
  MAX_LOCAL_POINT_COLORS,
  type MaskInfo,
  POINT_COLOR_SLIDERS,
  type PointColorSlider,
  type Raw,
  readPointColors,
  resolveAdjustments,
  setAdjustments,
  setPointColor,
  structureOf,
  writeCurve
} from '../masks/model.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, requestLong, snapshotLine, textResult, type ToolContext, UNDO_HINT, WRITE } from './context.js';
import { levelReport, maskBeyondLevel } from '../style/levels.js';
import { aiStatusLine, maskLine, MaskRowSchema, type ReadPhoto, readMasks, toReadPhoto } from './masks.js';
import { checkColors, ColorSchema, type PickedColor, pickColors } from './point-color.js';
import { swatchText } from '../params/point-color.js';
import { refuseMasksOnRendered } from './rendered.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const WRITE_TIMEOUT_MS = 30_000;
export const MAX_TABLE_PHOTOS = 50;
export const MAX_AI_PHOTOS = 5;

export const HANDS_OFF_MASKS = 'While this runs, do not edit the masks of these photos in Lightroom.';

const MaskWriteSchema = z.object({
  photos: z.array(MaskRowSchema),
  historyName: z.string().optional(),
  snapshots: z.number().optional(),
  settled: z.boolean().optional()
});

/**
 * Lets Lightroom recompute the AI masks it flags as out of date on these photos (≤ MAX_AI_PHOTOS), with the session's
 * "Claude – before" snapshot where none was taken yet. Throws STILL_RUNNING when Lightroom needs longer than the long
 * wait (landscape masks): the update goes on.
 */
export async function requestAiUpdate(
  ctx: ToolContext,
  session: EditSession,
  ids: Array<number | string>,
  historyName = 'Claude – update AI masks'
): Promise<{ data: z.infer<typeof MaskWriteSchema>; snapshotName: string; historyName: string }> {
  const snapshotIds = session.pending(ids);
  const snapshotName = session.snapshotName();
  const payload: Record<string, unknown> = { ids, historyName };
  if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
  const raw = await requestLong(ctx, 'mask_update_ai', payload, {
    what: `the AI masks of ${ids.map((id) => `#${id}`).join(', ')}`,
    onDone: () => session.mark(ids)
  });
  const data = parsePluginResult(MaskWriteSchema, raw, 'mask_update_ai');
  session.mark(ids);
  return { data, snapshotName, historyName };
}

export interface MaskWriteItem {
  photo: ReadPhoto;
  /** The full new table (every mask of the photo). */
  table: Raw[];
}

export interface MaskWriteOutcome {
  photos: Array<ReadPhoto & { skipped: boolean }>;
  historyName: string;
  snapshots: number;
  snapshotName: string;
  settled: boolean;
}

/** Writes full mask tables (built from `item.photo`, which the plugin checks is still current), with the session snapshot. */
export async function writeMasks(
  ctx: ToolContext,
  session: EditSession,
  items: readonly MaskWriteItem[],
  historyName: string,
  options: { updateAI?: boolean; removing?: boolean } = {}
): Promise<MaskWriteOutcome> {
  // A mask is a grade: none is written on a PSD or TIFF (deleting one is allowed).
  if (!options.removing) refuseMasksOnRendered(ctx, items.map((i) => ({ id: i.photo.row.id, fileName: i.photo.row.fileName })), 'This mask');
  const ids = items.map((i) => i.photo.row.id);
  const snapshotIds = session.pending(ids);
  const snapshotName = session.snapshotName();
  const payload: Record<string, unknown> = {
    items: items.map((i) => ({ id: i.photo.row.id, masks: i.table, expect: structureOf(i.photo.table) })),
    historyName,
    updateAI: options.updateAI === true
  };
  if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
  // AI masks can outlast the call (Landscape kinds: about a minute per photo): the write is recorded when Lightroom is done.
  const raw = options.updateAI
    ? await requestLong(ctx, 'mask_write', payload, { what: `the AI masks of ${ids.map((id) => `#${id}`).join(', ')}`, onDone: () => session.mark(ids) })
    : await ctx.client.request('mask_write', payload, { timeoutMs: WRITE_TIMEOUT_MS });
  const data = parsePluginResult(MaskWriteSchema, raw, 'mask_write');
  session.mark(ids);
  return {
    photos: data.photos.map((row) => ({ ...toReadPhoto(row), skipped: row.skipped === true })),
    historyName: data.historyName ?? historyName,
    snapshots: data.snapshots ?? 0,
    snapshotName,
    settled: data.settled !== false
  };
}

/** Refuses photos Lightroom is computing on, before anything is planned. */
export function checkAvailable(photos: readonly ReadPhoto[]): void {
  const busy = photos.filter((p) => p.row.available === false).map((p) => `#${p.row.id}`);
  if (busy.length > 0) {
    throw new LrError('CATALOG_BUSY', `Lightroom is computing an AI edit on ${busy.join(', ')}: wait until it finishes, then try again.`);
  }
}

/** "Exposure +0.30 EV, Shadows +20" for exactly these adjustments (even when 0). */
function listedText(values: Record<string, number>): string {
  return LOCAL_PARAMS.filter((p) => values[p.name] !== undefined)
    .map((p) => `${p.label} ${formatAdjustment(p.name, values[p.name] as number)}`)
    .join(', ');
}

function clampText(c: LocalClamp): string {
  const param = findLocal(c.name);
  return `${param?.label ?? c.name} ${c.requested} → ${c.used} (range ${c.min} to ${c.max})`;
}

/** A skin mask below this saturation is reported (seat 07 of the skill's standards: never below −10). */
export const SKIN_SATURATION_FLOOR = -10;

/**
 * Strong local edits the skill warns about: reported, not blocked. `curves` = the mask's curves after the change;
 * `pointColorSats` = the saturation shifts of the mask's point color samples after the change.
 */
export function maskWarnings(
  mask: Pick<MaskInfo, 'name' | 'components'>,
  adjustments: Record<string, number>,
  curves: Curves = {},
  pointColorSats: number[] = []
): string[] {
  const out: string[] = [];
  const exposure = adjustments.exposure ?? 0;
  if (exposure > 1 && mask.components.some((c) => c.kind === 'subject')) {
    out.push(`Exposure ${formatAdjustment('exposure', exposure)} on a subject mask is strong: a natural lift is +0.2 to +0.5 EV.`);
  }
  const temperature = adjustments.temperature ?? 0;
  if (temperature > 15) out.push(`Temp ${formatAdjustment('temperature', temperature)} in a mask risks the "everything turns orange" look.`);
  // Skin desaturated past −10 goes grey while its cast stays in the base. Applied and reported, never refused.
  // The floor is the total: a point color sample inside the skin mask cuts the skin on top of the slider (measured on two portraits:
  // −10 plus samples at −28 to −35 left grey faces with orange lips and beard, which Face Skin leaves out).
  const saturation = adjustments.saturation ?? 0;
  const samples = Math.min(0, ...pointColorSats);
  const total = saturation + samples;
  if (total < SKIN_SATURATION_FLOOR && mask.components.some((c) => c.kind === 'face_skin' || c.kind === 'body_skin')) {
    const what =
      samples < 0
        ? `Saturation ${formatAdjustment('saturation', saturation)} and a point color sample at ${Math.round(samples)} on the skin mask "${mask.name}" cut the skin by ${Math.round(total)} in total, past ${SKIN_SATURATION_FLOOR}`
        : `Saturation ${formatAdjustment('saturation', saturation)} on the skin mask "${mask.name}" is past ${SKIN_SATURATION_FLOOR}`;
    out.push(
      `${what}: skin turns grey before a cast leaves it, and lips, beard and brows (outside Face Skin) keep their color and read orange next to it. ` +
        'When −10 does not bring the skin inside its target, the cause is in the base (Orange saturation, white balance, a warm grade): correct it there. Applied as asked.'
    );
  }
  for (const channel of CURVE_CHANNELS) {
    const points = curves[channel];
    if (!points) continue;
    const shift = Math.round(((curveAt(points, 128) - 128) / 255) * 100);
    if (channel === 'main' && shift > 15) {
      out.push(`The main curve lifts the midtones by ${shift} % in "${mask.name}": it can look washed out, with a halo at the mask edge.`);
    } else if (channel !== 'main' && Math.abs(shift) > 15) {
      out.push(`The ${channel} curve moves the midtones by ${shift > 0 ? '+' : ''}${shift} % in "${mask.name}": a strong color cast inside the mask.`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Curves and point colors given to the tools

const CurvePointsSchema = z
  .array(z.tuple([z.number(), z.number()]))
  .max(MAX_CURVE_POINTS)
  .describe('Points [input, output], 0–255; the ends (0, 0) and (255, 255) are added when missing; [] = straight.');

export const CurveSchema = z
  .object({ main: CurvePointsSchema.optional(), red: CurvePointsSchema.optional(), green: CurvePointsSchema.optional(), blue: CurvePointsSchema.optional() })
  .describe(
    'Local tone curves, like the Curve section of the mask panel: "main" (RGB), "red", "green", "blue". ' +
      'E.g. {"main": [[64, 50], [192, 210]]} = a gentle S inside the mask. A channel given replaces that channel; the others stay.'
  );

/** Checked curves by channel (a straight one removes that channel's curve). */
export function resolveCurves(input: Partial<Record<CurveChannel, ReadonlyArray<readonly number[]>>> | undefined): Curves {
  const out: Curves = {};
  for (const channel of CURVE_CHANNELS) {
    const points = input?.[channel];
    if (points !== undefined) out[channel] = checkCurve(channel, points);
  }
  return out;
}

/** The mask's curves once `changes` are applied. */
export function curvesAfter(current: Curves, changes: Curves): Curves {
  const out: Curves = { ...current };
  for (const [channel, points] of Object.entries(changes) as Array<[CurveChannel, CurvePoint[]]>) {
    if (points.every(([x, y]) => x === y)) delete out[channel];
    else out[channel] = points;
  }
  return out;
}

/** "curve main 64→50, 192→210; red straight" */
export function curveChangeText(changes: Curves): string {
  const parts = (Object.entries(changes) as Array<[CurveChannel, CurvePoint[]]>).map(([channel, points]) =>
    points.every(([x, y]) => x === y) ? `${channel} straight` : curvesText({ [channel]: points })
  );
  return parts.length > 0 ? `curve ${parts.join('; ')}` : '';
}

const PointColorSchema = z.object({
  sample: z.number().int().positive().describe('Sample number, as list_masks shows it (1 = the first sample made in Lightroom).'),
  hue_shift: z.number().optional().describe('Hue Shift, −100 to 100.'),
  sat_shift: z.number().optional().describe('Sat. Shift, −100 to 100.'),
  lum_shift: z.number().optional().describe('Lum. Shift, −100 to 100.'),
  range: z.number().optional().describe('Range, 0–100 (50 = default).')
});
export type PointColorInput = z.infer<typeof PointColorSchema>;
export interface PointColorChange {
  sample: number;
  sliders: Partial<Record<PointColorSlider, number>>;
}

/** Point color changes, clamped to the slider limits. */
export function resolvePointColors(input: readonly PointColorInput[], clamped: LocalClamp[]): PointColorChange[] {
  const keys: Record<string, PointColorSlider> = { hue_shift: 'hueShift', sat_shift: 'satShift', lum_shift: 'lumShift', range: 'range' };
  return input.map((entry) => {
    const sliders: Partial<Record<PointColorSlider, number>> = {};
    for (const [field, name] of Object.entries(keys)) {
      const value = entry[field as keyof PointColorInput];
      if (value === undefined || field === 'sample') continue;
      const slider = POINT_COLOR_SLIDERS[name];
      const used = Math.min(slider.max, Math.max(slider.min, value));
      if (used !== value) clamped.push({ name: `point color ${entry.sample} ${slider.label}`, requested: value, used, min: slider.min, max: slider.max });
      sliders[name] = used;
    }
    if (Object.keys(sliders).length === 0) {
      throw new LrError('INVALID_PARAMS', `Point color ${entry.sample}: give hue_shift, sat_shift, lum_shift or range.`);
    }
    return { sample: entry.sample, sliders };
  });
}

/** "point color +2 (blue, magenta)" */
function addedText(added: readonly PickedColor[]): string {
  return `point color +${added.length} (${added.map((a) => swatchText(a.swatch).split(' (')[0]).join(', ')})`;
}

function pointColorChangeText(changes: readonly PointColorChange[]): string {
  return changes
    .map((c) => {
      const parts = (Object.entries(c.sliders) as Array<[PointColorSlider, number]>).map(([k, v]) =>
        `${POINT_COLOR_SLIDERS[k].label} ${k === 'range' ? v : `${v > 0 ? '+' : ''}${v}`}`
      );
      return `point color ${c.sample} ${parts.join(', ')}`;
    })
    .join('; ');
}

const MaskRefSchema = z
  .union([z.number().int().positive(), z.string().min(1).max(100)])
  .describe('The mask: its number from list_masks (creation order), its name, or its id.');

const AdjustmentsSchema = z.record(z.string(), z.number());

const ADJUSTMENT_NAMES = LOCAL_PARAMS.filter((p) => !p.name.startsWith('grade')).map((p) => {
  if (p.unit === 'EV') return `${p.name} (EV, ±4)`;
  if (p.min === -100 && p.max === 100) return p.name;
  return `${p.name} (${p.min} to ${p.max}${p.unit === '°' ? '°' : ''})`;
}).join(', ');

/**
 * A name inside a history step: Lightroom stores snapshot names in SQL between double quotes and fails on a `"`
 * (observed on 15.6), so history names never contain one either: “curly quotes”, and `"` in a mask name becomes `'`.
 */
export function quoted(name: string): string {
  return `“${name.replace(/"/g, "'")}”`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export function registerMaskEditTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'set_mask_adjustments',
    {
      title: 'Set mask adjustments',
      description:
        'Changes the local adjustments, name or amount of one existing mask, on 1 to 50 photos (the mask is found on each ' +
        'photo by number, name or id; with several photos use its name). "set" gives absolute values, "adjust" adds to the ' +
        `current ones, in slider units: ${ADJUSTMENT_NAMES}; the others ±100. ` +
        'Color grading inside the mask (Lightroom Classic 16): gradeShadowsHue, gradeMidtonesHue, gradeHighlightsHue, gradeGlobalHue ' +
        '(0 to 360°), the same four with Saturation (0 to 100) and Luminance (±100), gradeBlending (0 to 100, 50 by default), ' +
        'gradeBalance (±100); "glow" adds a soft glow inside the mask. Values are clamped to the slider limits and the ' +
        'clamp is reported. "curve" sets local tone curves (0–255 points, per channel); "add_point_colors" adds point color samples ' +
        'that act inside the mask only (each picked on the preview with "at", one photo, or given as "rgb", then shifted in hue, ' +
        'saturation and luminance: calm a red cheek inside the face mask, deepen only the sea inside a water mask); ' +
        '"point_colors" changes the shifts and range of existing samples. ' +
        '"amount" is the mask Amount slider (0–200, 100 = as set). One named history step per photo; a ' +
        `snapshot is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_TABLE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        mask: MaskRefSchema,
        set: AdjustmentsSchema.optional().describe('Absolute values, e.g. {"exposure": 0.3, "shadows": 20}.'),
        adjust: AdjustmentsSchema.optional().describe('Relative changes, e.g. {"exposure": -0.1}.'),
        curve: CurveSchema.optional(),
        point_colors: z
          .array(PointColorSchema)
          .max(16)
          .optional()
          .describe('Changes to existing point color samples (by number, as list_masks shows them): shifts and range.'),
        add_point_colors: z
          .array(ColorSchema)
          .max(MAX_LOCAL_POINT_COLORS)
          .optional()
          .describe(
            `New point color samples for this mask (up to ${MAX_LOCAL_POINT_COLORS} per mask): "at" {x, y} on the preview (one photo) or "rgb", ` +
              'with hue_shift, saturation, luminance (−100…100) and range (0–100, default 50).'
          ),
        name: z.string().trim().min(1).max(64).optional().describe('New mask name.'),
        amount: z.number().optional().describe('Mask Amount, 0–200 (100 = adjustments as set).'),
        dry_run: z.boolean().optional().describe('Show what would change without writing.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Set mask adjustments', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        const set = args.set ?? {};
        const adjust = args.adjust ?? {};
        const clamped: LocalClamp[] = [];
        const absolute = resolveAdjustments(set, clamped);
        for (const name of Object.keys(adjust)) {
          const param = findLocal(name);
          if (param && absolute[param.name] !== undefined) {
            throw new LrError('INVALID_PARAMS', `${param.name}: give it either in "set" or in "adjust", not both.`);
          }
        }
        resolveAdjustments(adjust, []); // names and numbers checked; deltas are not clamped themselves
        const curves = resolveCurves(args.curve);
        const pointColors = resolvePointColors(args.point_colors ?? [], clamped);
        const newColors = args.add_point_colors ?? [];
        checkColors(newColors, args.ids.length);
        if (
          Object.keys(absolute).length === 0 &&
          Object.keys(adjust).length === 0 &&
          Object.keys(curves).length === 0 &&
          pointColors.length === 0 &&
          newColors.length === 0 &&
          args.name === undefined &&
          args.amount === undefined
        ) {
          throw new LrError('INVALID_PARAMS', 'Nothing to change: give "set", "adjust", "curve", "point_colors", "add_point_colors", "name" or "amount".');
        }
        let amount: number | undefined;
        if (args.amount !== undefined) {
          amount = Math.min(AMOUNT.max, Math.max(AMOUNT.min, args.amount));
          if (amount !== args.amount) clamped.push({ name: 'amount', requested: args.amount, used: amount, min: AMOUNT.min, max: AMOUNT.max });
        }

        const photos = await readMasks(ctx, args.ids);
        checkAvailable(photos);
        // Colors picked with "at" are measured on the render before any change (one photo).
        const added: PickedColor[] = newColors.length > 0 ? await pickColors(ctx, session, args.ids[0] as number | string, newColors) : [];
        const plans = photos.map((photo) => {
          let mask: MaskInfo;
          try {
            mask = findMask(photo.masks, args.mask);
          } catch (error) {
            if (error instanceof LrError && photos.length > 1) throw new LrError(error.code, `Photo #${photo.row.id}: ${error.message}`);
            throw error;
          }
          const deltas: Record<string, number> = {};
          for (const [name, delta] of Object.entries(adjust)) {
            const param = findLocal(name);
            if (param) deltas[param.name] = (mask.adjustments[param.name] ?? param.defaultValue) + delta;
          }
          const photoClamps: LocalClamp[] = [];
          const relative = resolveAdjustments(deltas, photoClamps);
          const wanted = { ...absolute, ...relative };
          const table = structuredClone(photo.table);
          const correction = table[mask.number - 1] as Raw;
          setAdjustments(correction, wanted);
          for (const [channel, points] of Object.entries(curves) as Array<[CurveChannel, CurvePoint[]]>) writeCurve(correction, channel, points);
          for (const change of pointColors) {
            try {
              setPointColor(correction, change.sample, change.sliders);
            } catch (error) {
              if (error instanceof LrError) {
                const have = mask.pointColors.length;
                throw new LrError(
                  error.code,
                  `Photo #${photo.row.id}, mask "${mask.name}": no point color sample ${change.sample} (it has ${have}). Samples are added in Lightroom with the Point Color dropper.`
                );
              }
              throw error;
            }
          }
          if (mask.pointColors.length + added.length > MAX_LOCAL_POINT_COLORS) {
            throw new LrError(
              'INVALID_PARAMS',
              `Photo #${photo.row.id}, mask "${mask.name}" would hold ${mask.pointColors.length + added.length} point color samples (at most ${MAX_LOCAL_POINT_COLORS}).`
            );
          }
          for (const color of added) addPointColor(correction, color.swatch);
          if (args.name !== undefined) correction.CorrectionName = args.name;
          if (amount !== undefined) correction.CorrectionAmount = Math.round((amount / 100) * 1e6) / 1e6;
          return { photo, mask, wanted, table, clamps: photoClamps };
        });

        const first = plans[0];
        const label = args.name ?? first?.mask.name ?? 'mask';
        const parts: string[] = [];
        if (first && Object.keys(first.wanted).length > 0) parts.push(listedText(first.wanted));
        if (Object.keys(curves).length > 0) parts.push(curveChangeText(curves));
        if (pointColors.length > 0) parts.push(pointColorChangeText(pointColors));
        if (added.length > 0) parts.push(addedText(added));
        if (amount !== undefined) parts.push(`amount ${Math.round(amount)}`);
        if (args.name !== undefined && args.name !== first?.mask.name) parts.push(`renamed from ${quoted(first?.mask.name ?? '')}`);
        const historyName = `Claude – mask ${quoted(label)}${parts.length > 0 ? `: ${parts.join(', ')}` : ''}`.slice(0, 120);
        const clampNotes = [...new Set([...clamped, ...plans.flatMap((p) => p.clamps)].map(clampText))];
        const warnings = [
          ...new Set(
            plans.flatMap((p) =>
              maskWarnings(
                p.mask,
                { ...p.mask.adjustments, ...p.wanted },
                curvesAfter(p.mask.curves, curves),
                readPointColors(p.table[p.mask.number - 1] as Raw).map((s) => s.satShift)
              )
            )
          )
        ];
        const extra = [curveChangeText(curves), pointColorChangeText(pointColors), added.length > 0 ? addedText(added) : ''].filter((s) => s !== '');
        const addedLines = added.map((a, index) => `  New point color ${index + 1}: ${a.origin} → ${swatchText(a.swatch)}`);
        const levelRows = plans.map((p) => ({
          id: p.photo.row.id,
          style: p.photo.row.style,
          beyond: maskBeyondLevel(p.photo.row.style, { kinds: p.mask.components.map((c) => c.kind), adjustments: { ...p.mask.adjustments, ...p.wanted } })
        }));

        if (args.dry_run) {
          const lines = [`Dry run: nothing was written. History step would be "${historyName}".`];
          for (const p of plans) {
            lines.push(photoLine(p.photo.row));
            lines.push(`  Now:   ${maskLine(p.photo.frame, p.mask)}`);
            lines.push(`  After: ${[listedText(p.wanted) || 'adjustments unchanged', ...extra].join(', ')}${amount !== undefined ? `, amount ${Math.round(amount)}` : ''}${args.name !== undefined ? `, named "${args.name}"` : ''}.`);
          }
          lines.push(...addedLines);
          if (clampNotes.length > 0) lines.push(`Clamped to the slider limits: ${clampNotes.join('; ')}.`);
          lines.push(...warnings, ...levelReport(levelRows, true));
          return textResult(lines.join('\n'), {
            dryRun: true,
            historyName,
            photos: plans.map((p) => ({ id: p.photo.row.id, mask: p.mask.number, before: p.mask.adjustments, planned: p.wanted }))
          });
        }

        const outcome = await writeMasks(ctx, session, plans.map((p) => ({ photo: p.photo, table: p.table })), historyName);
        const lines = [`Mask "${label}" changed on ${plural(plans.length, 'photo')} — history step "${outcome.historyName}".`];
        let off = 0;
        const structured: Array<Record<string, unknown>> = [];
        for (const p of plans) {
          const after = outcome.photos.find((r) => String(r.row.id) === String(p.photo.row.id));
          const mask = after?.masks.find((m) => m.id === p.mask.id);
          lines.push(photoLine(p.photo.row));
          if (!after || after.skipped || !mask) {
            lines.push('  Not written: its masks changed in Lightroom meanwhile. Read them again with list_masks.');
            continue;
          }
          for (const [name, value] of Object.entries(p.wanted)) {
            if (Math.abs((mask.adjustments[name] ?? 0) - value) > 0.011) off += 1;
          }
          for (const [channel, points] of Object.entries(curves) as Array<[CurveChannel, CurvePoint[]]>) {
            const expected = points.every(([x, y]) => x === y) ? undefined : points;
            if (JSON.stringify(mask.curves[channel]) !== JSON.stringify(expected)) off += 1;
          }
          if (mask.pointColors.length !== p.mask.pointColors.length + added.length) off += 1;
          for (const change of pointColors) {
            const sample = mask.pointColors.find((s) => s.number === change.sample);
            for (const [k, v] of Object.entries(change.sliders) as Array<[PointColorSlider, number]>) {
              if (!sample || Math.abs(sample[k] - v) > 0.011) off += 1;
            }
          }
          lines.push(`  ${maskLine(after.frame, mask)}`);
          structured.push({
            id: after.row.id,
            mask: mask.number,
            name: mask.name,
            amount: mask.amount,
            adjustments: mask.adjustments,
            curves: mask.curves,
            pointColors: mask.pointColors.map(({ values: _values, ...s }) => s)
          });
        }
        lines.push(...addedLines);
        if (off > 0) lines.push(`${off} value(s) read back differ from what was sent: check with list_masks.`);
        if (!outcome.settled) lines.push('Lightroom had not finished applying the change when it was read back: check with list_masks.');
        if (clampNotes.length > 0) lines.push(`Clamped to the slider limits: ${clampNotes.join('; ')}.`);
        lines.push(...warnings, ...levelReport(levelRows));
        if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
        lines.push('Check the result with get_preview. Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { historyName: outcome.historyName, photos: structured });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );

  server.registerTool(
    'delete_mask',
    {
      title: 'Delete mask',
      description:
        'Deletes one mask of one photo (by number, name or id from list_masks); the other masks are kept as they are. A snapshot ' +
        `is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        mask: MaskRefSchema,
        dry_run: z.boolean().optional().describe('Show what would be deleted without writing.')
      }),
      annotations: { title: 'Delete mask', ...WRITE }
    },
    async (args) => {
      try {
        const [photo] = await readMasks(ctx, [args.id]);
        if (!photo) throw new LrError('NOT_FOUND', `Photo ${args.id} not found.`);
        checkAvailable([photo]);
        const mask = findMask(photo.masks, args.mask);
        const table = photo.table.filter((_, index) => index !== mask.number - 1);
        const historyName = `Claude – delete mask ${quoted(mask.name)}`.slice(0, 120);
        if (args.dry_run) {
          return textResult(
            [`Dry run: nothing was written. Would delete (history step "${historyName}"):`, photoLine(photo.row), `  ${maskLine(photo.frame, mask)}`].join('\n'),
            { dryRun: true, historyName, id: photo.row.id, mask: mask.number }
          );
        }
        const outcome = await writeMasks(ctx, session, [{ photo, table }], historyName, { removing: true });
        const after = outcome.photos[0];
        if (!after || after.skipped) throw new LrError('CATALOG_BUSY', 'The masks of this photo changed in Lightroom meanwhile: nothing was deleted. Try again.');
        const lines = [`Deleted mask ${mask.number} "${mask.name}" — history step "${outcome.historyName}".`, photoLine(after.row)];
        if (after.masks.some((m) => m.id === mask.id)) lines.push('The mask is still there when read back: check with list_masks.');
        lines.push(after.masks.length === 0 ? '  No mask left.' : `  ${plural(after.masks.length, 'mask')} left (numbers follow creation order):`);
        for (const m of after.masks) lines.push(`  ${maskLine(after.frame, m)}`);
        if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
        lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { historyName: outcome.historyName, id: after.row.id, deleted: mask.id, masksLeft: after.masks.length });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'update_ai_masks',
    {
      title: 'Update AI masks',
      description:
        'Lets Lightroom recompute the AI masks (subject, sky, background…) of 1 to 5 photos that list_masks reports as out of ' +
        'date, as its "Update" button does. About 1 to 6 s per photo. Photos that are up to date are left alone. Previews of ' +
        `out-of-date photos are not rendered until this is done. ${UNDO_HINT}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_AI_PHOTOS).describe('Photo ids (the #numbers from list_photos).')
      }),
      annotations: { title: 'Update AI masks', ...WRITE }
    },
    async (args) => {
      try {
        const photos = await readMasks(ctx, args.ids);
        checkAvailable(photos);
        const todo = photos.filter((p) => p.row.ai?.needsUpdate === true);
        const lines: string[] = [];
        for (const p of photos.filter((x) => x.row.ai?.needsUpdate !== true)) {
          lines.push(`${photoLine(p.row)} — ${p.row.ai?.needsUpdate === false ? 'up to date' : 'Lightroom does not report an AI status (needs 15.3 or later)'}.`);
        }
        if (todo.length === 0) return textResult(['Nothing to update.', ...lines].join('\n'), { updated: [] });

        const ids = todo.map((p) => p.row.id);
        const { data, snapshotName, historyName } = await requestAiUpdate(ctx, session, ids);
        const updated: Array<string | number> = [];
        const head: string[] = [];
        for (const row of data.photos) {
          const u = row.aiUpdate;
          const time = u?.ms !== undefined ? ` in ${(u.ms / 1000).toFixed(1)} s` : '';
          if (u?.error) head.push(`${photoLine(row)} — failed: ${u.error}`);
          else if (row.ai?.needsUpdate === false) {
            updated.push(row.id);
            head.push(`${photoLine(row)} — AI masks updated${time}.`);
          } else head.push(`${photoLine(row)} — still out of date after the update${time}: try again, or use Update in Lightroom's AI Edit Status.`);
          const status = aiStatusLine(row);
          if (status && row.ai?.needsUpdate !== true) head.push(`  ${status}`);
        }
        const out = [...head, ...lines];
        if ((data.snapshots ?? 0) > 0) out.push(snapshotLine(snapshotName, data.snapshots ?? 0, 'change'));
        return textResult(out.join('\n'), { updated, historyName });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
