/**
 * create_mask: a new mask with one component, written through the settings table.
 * - gradients and luminance ranges are computed here, per photo (each photo's own crop and orientation);
 * - AI masks (subject, sky, background, water) are written without their bitmap, then Lightroom computes them
 *   (updateAISettings) before the call returns.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { ellipseToRadial, linearToTable, type MaskFrame, type Point, previewLengthToRadius, previewToMask, strokeDabs } from '../masks/geometry.js';
import {
  AI_CODES,
  AI_KINDS,
  type AiKind,
  aiComponent,
  brushComponent,
  isLandscapeKind,
  LANDSCAPE_KINDS,
  PEOPLE_KINDS,
  AMOUNT,
  type CurveChannel,
  type CurvePoint,
  findLocal,
  formatAdjustment,
  type LocalClamp,
  LOCAL_PARAMS,
  linearComponent,
  luminanceComponent,
  OBJECT_CLICK_RADIUS,
  objectComponent,
  type MaskInfo,
  type MaskOp,
  newCorrection,
  parseMasks,
  radialComponent,
  type Raw,
  resolveAdjustments,
  writeCurve
} from '../masks/model.js';
import { EditSession } from '../session.js';
import { photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, snapshotLine, textResult, type ToolContext, UNDO_HINT, WRITE } from './context.js';
import {
  checkAvailable,
  curveChangeText,
  curvesAfter,
  CurveSchema,
  HANDS_OFF_MASKS,
  MAX_AI_PHOTOS,
  MAX_TABLE_PHOTOS,
  maskWarnings,
  quoted,
  resolveCurves,
  writeMasks
} from './mask-edit.js';
import { levelReport, maskBeyondLevel } from '../style/levels.js';
import { maskLine, type ReadPhoto, readMasks } from './masks.js';
import { PreviewSchema, withPreview } from './with-preview.js';

/** Kinds whose shape the tool draws itself (positions on the preview). */
export const DRAWN_KINDS = ['linear', 'radial', 'luminance', 'brush'] as const;
/** Masking > Objects: Lightroom finds the object under strokes (or a click) given on the preview. */
export const CREATE_KINDS = [...AI_KINDS, ...DRAWN_KINDS, 'object'] as const;
export type CreateKind = (typeof CREATE_KINDS)[number];

/** Kinds Lightroom only makes with a person's input: a clear refusal instead of a half-open tool. */
export const MANUAL_KINDS: Record<string, string> = {
  people:
    'Give the part of the people to mask as the kind: person (everything), face_skin, body_skin, hair, lips, eyebrows, iris, eye_whites or clothes. ' +
    'To pick one person among several, create the mask in Lightroom (Masking > People), then use set_mask_adjustments on it.',
  objects: 'Use kind "object" with "strokes": one point on the object is a click, a path over it is a brush stroke.',
  landscape:
    'Give the part of the landscape as the kind: water, architecture, vegetation or ground (sky has its own kind). For mountains or natural ground, ' +
    'create the mask in Lightroom (Masking > Landscape), then use set_mask_adjustments on it.',
  color:
    'A color range needs a color sampled on the photo in Lightroom (Masking > Color Range): Lightroom stores the color in a form computed ' +
    'from the raw data that the bridge cannot reproduce. Create it there, then use set_mask_adjustments on it. ' +
    'For one color of the whole photo, use set_point_color.',
  depth: 'A depth range needs the depth map Lightroom builds in its UI (Masking > Depth Range): create it there, then use set_mask_adjustments on it.'
};

const KIND_LABELS = {
  ...(Object.fromEntries(AI_KINDS.map((kind) => [kind, AI_CODES[kind].label])) as Record<AiKind, string>),
  ground: 'Ground',
  iris: 'Iris',
  eye_whites: 'Eye whites',
  linear: 'Linear gradient',
  radial: 'Radial gradient',
  luminance: 'Luminance range',
  brush: 'Brush',
  object: 'Object'
} satisfies Record<CreateKind, string>;

/** "subject, sky, …, linear, radial, luminance or brush" */
export const KIND_LIST = `${AI_KINDS.join(', ')}, object, linear, radial, luminance or brush`;

export const isAi = (kind: CreateKind): kind is AiKind => (AI_KINDS as readonly string[]).includes(kind);

/** Kinds Lightroom computes after the write (updateAISettings): the AI kinds and objects. */
export const computedByLightroom = (kind: CreateKind): boolean => isAi(kind) || kind === 'object';

export const PointSchema = z.object({ x: z.number().min(-0.5).max(1.5), y: z.number().min(-0.5).max(1.5) });

/** Brush defaults: a soft brush at full flow, 5 % of the preview width across. */
export const BRUSH_DEFAULTS = { size: 0.05, hardness: 25, flow: 100 } as const;
export const MAX_STROKES = 20;

export const StrokeSchema = z.strictObject({
  points: z.array(PointSchema).min(1).max(200).describe('The path of the stroke on the preview, as {x, y} fractions; one point is a single dab.'),
  size: z.number().min(0.003).max(0.5).optional().describe(`Brush diameter as a fraction of the preview width (default ${BRUSH_DEFAULTS.size}).`),
  hardness: z.number().min(0).max(100).optional().describe(`Edge hardness 0–100: 0 = fully feathered, 100 = hard edge (default ${BRUSH_DEFAULTS.hardness}).`),
  flow: z.number().min(1).max(100).optional().describe(`Flow 1–100 (default ${BRUSH_DEFAULTS.flow}): lower builds the effect up gently.`),
  erase: z.boolean().optional().describe('An eraser stroke: takes the brush mask away where it passes.')
});
export type StrokeInput = z.infer<typeof StrokeSchema>;

export interface CreateArgs {
  kind: CreateKind;
  invert?: boolean;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  center?: { x: number; y: number };
  size?: { w: number; h: number };
  angle?: number;
  feather?: number;
  range?: { from: number; to: number };
  smoothness?: number;
  strokes?: StrokeInput[];
}

/** Refuses parameters that belong to another kind, and missing ones. */
export function checkShape(args: CreateArgs): void {
  const given = (keys: Array<keyof CreateArgs>): string[] => keys.filter((k) => args[k] !== undefined);
  const LINEAR: Array<keyof CreateArgs> = ['from', 'to'];
  const RADIAL: Array<keyof CreateArgs> = ['center', 'size', 'angle', 'feather'];
  const LUMINANCE: Array<keyof CreateArgs> = ['range', 'smoothness'];
  const BRUSH: Array<keyof CreateArgs> = ['strokes'];
  const allowed: Record<string, Array<keyof CreateArgs>> = { linear: LINEAR, radial: RADIAL, luminance: LUMINANCE, brush: BRUSH, object: BRUSH };
  const own = allowed[args.kind] ?? [];
  const foreign = given([...LINEAR, ...RADIAL, ...LUMINANCE, ...BRUSH].filter((k) => !own.includes(k)));
  if (foreign.length > 0) {
    throw new LrError('INVALID_PARAMS', `${foreign.join(', ')} do not apply to a ${args.kind} mask.`);
  }
  if (args.kind === 'linear') {
    if (!args.from || !args.to) throw new LrError('INVALID_PARAMS', 'A linear gradient needs "from" (full effect) and "to" (no effect).');
    if (Math.hypot(args.from.x - args.to.x, args.from.y - args.to.y) < 0.005) {
      throw new LrError('INVALID_PARAMS', '"from" and "to" are the same point: a linear gradient needs some distance between them.');
    }
  }
  if (args.kind === 'radial' && (!args.center || !args.size)) {
    throw new LrError('INVALID_PARAMS', 'A radial gradient needs "center" and "size".');
  }
  if (args.kind === 'brush') {
    if (!args.strokes || args.strokes.length === 0) throw new LrError('INVALID_PARAMS', 'A brush mask needs "strokes": [{points: [{x, y}, …], size, hardness, flow}].');
    if (args.strokes.length > MAX_STROKES) throw new LrError('INVALID_PARAMS', `At most ${MAX_STROKES} strokes per call.`);
    if (args.strokes.every((s) => s.erase === true)) throw new LrError('INVALID_PARAMS', 'Every stroke is an eraser: a brush mask needs at least one painting stroke.');
  }
  if (args.kind === 'object') {
    if (!args.strokes || args.strokes.length === 0) {
      throw new LrError('INVALID_PARAMS', 'An object mask needs "strokes": [{points: [{x, y}]}] — one point on the object (a click), or a path over it.');
    }
    if (args.strokes.length > MAX_STROKES) throw new LrError('INVALID_PARAMS', `At most ${MAX_STROKES} strokes per call.`);
    const extra = args.strokes.find((s) => s.erase !== undefined || s.hardness !== undefined || s.flow !== undefined);
    if (extra) throw new LrError('INVALID_PARAMS', 'An object stroke takes points and size only (no erase, hardness or flow): Lightroom finds the edges itself.');
  }
  if (args.kind === 'luminance' && !args.range) {
    throw new LrError('INVALID_PARAMS', 'A luminance range needs "range" {from, to} (0 = black, 1 = white).');
  }
}

/** The new component for one photo, and the mask pin (camera frame). */
export function buildComponent(args: CreateArgs, mf: MaskFrame, op: MaskOp = 'add'): { component: Raw; reference?: Point } {
  const invert = args.invert === true;
  switch (args.kind) {
    case 'linear': {
      const from = args.from as { x: number; y: number };
      const to = args.to as { x: number; y: number };
      const t = linearToTable(mf, { from: [from.x, from.y], to: [to.x, to.y] });
      return {
        component: linearComponent(t.full, t.zero, op, invert),
        reference: [(t.full[0] + t.zero[0]) / 2, (t.full[1] + t.zero[1]) / 2]
      };
    }
    case 'radial': {
      const center = args.center as { x: number; y: number };
      const size = args.size as { w: number; h: number };
      const shape = ellipseToRadial(mf, { center: [center.x, center.y], width: size.w, height: size.h, angle: args.angle ?? 0 });
      return { component: radialComponent(shape, args.feather ?? 50, op, invert), reference: previewToMask(mf, [center.x, center.y]) };
    }
    case 'brush': {
      const strokes = (args.strokes ?? []).map((s) => {
        const radius = previewLengthToRadius(mf, (s.size ?? BRUSH_DEFAULTS.size) / 2);
        return {
          dabs: strokeDabs(mf, s.points.map((p) => [p.x, p.y] as Point), radius),
          radius,
          hardness: (s.hardness ?? BRUSH_DEFAULTS.hardness) / 100,
          flow: (s.flow ?? BRUSH_DEFAULTS.flow) / 100,
          erase: s.erase === true
        };
      });
      const first = strokes.find((s) => !s.erase) ?? strokes[0];
      return { component: brushComponent(strokes, op, invert), reference: first?.dabs[0] ? ([...first.dabs[0]] as Point) : undefined };
    }
    case 'object': {
      const strokes = (args.strokes ?? []).map((s) => {
        const radius = s.size !== undefined ? previewLengthToRadius(mf, s.size / 2) : OBJECT_CLICK_RADIUS;
        return { dabs: strokeDabs(mf, s.points.map((p) => [p.x, p.y] as Point), radius), radius, hardness: 0, flow: 1 };
      });
      const first = strokes[0]?.dabs[0];
      return { component: objectComponent(strokes, op, invert), reference: first ? ([...first] as Point) : undefined };
    }
    case 'luminance': {
      const range = args.range as { from: number; to: number };
      return { component: luminanceComponent(range.from, range.to, args.smoothness ?? 0.25, op, invert) };
    }
    default:
      return { component: aiComponent(args.kind, op, invert) };
  }
}

function listed(values: Record<string, number>): string {
  return LOCAL_PARAMS.filter((p) => values[p.name] !== undefined)
    .map((p) => `${p.label} ${formatAdjustment(p.name, values[p.name] as number)}`)
    .join(', ');
}

function clampText(c: LocalClamp): string {
  return `${findLocal(c.name)?.label ?? c.name} ${c.requested} → ${c.used} (range ${c.min} to ${c.max})`;
}

export const KIND_VALUES = [...CREATE_KINDS, ...Object.keys(MANUAL_KINDS)] as [string, ...string[]];

/** Shape parameters shared by create_mask and combine_mask. */
export const SHAPE_FIELDS = {
  from: PointSchema.optional().describe('Linear: where the effect is full, {x, y}.'),
  to: PointSchema.optional().describe('Linear: where the effect fades out, {x, y}.'),
  center: PointSchema.optional().describe('Radial: center of the ellipse, {x, y}.'),
  size: z
    .object({ w: z.number().min(0.01).max(3), h: z.number().min(0.01).max(3) })
    .optional()
    .describe('Radial: width and height of the ellipse, as fractions of the preview width and height.'),
  angle: z.number().min(-180).max(180).optional().describe('Radial: rotation in degrees, + = clockwise (default 0).'),
  feather: z.number().min(0).max(100).optional().describe('Radial: feather 0–100 (default 50).'),
  range: z.object({ from: z.number().min(0).max(1), to: z.number().min(0).max(1) }).optional().describe('Luminance: brightness range.'),
  smoothness: z.number().min(0).max(1).optional().describe('Luminance: fade on each side of the range (default 0.25).'),
  strokes: z.array(StrokeSchema).min(1).max(MAX_STROKES).optional().describe('Brush: the strokes to paint, in preview fractions.')
};

/** The fields of one new mask: create_mask, and each entry of edit_photo's "masks". */
export const MASK_FIELDS = {
  kind: z.enum(KIND_VALUES).describe(`${KIND_LIST}.`),
  name: z.string().trim().min(1).max(64).optional().describe('Mask name (default: the kind, e.g. "Subject").'),
  set: z.record(z.string(), z.number()).optional().describe('Adjustments, e.g. {"exposure": 0.3, "shadows": 20}.'),
  curve: CurveSchema.optional(),
  amount: z.number().optional().describe('Mask Amount, 0–200 (default 100).'),
  invert: z.boolean().optional().describe('Invert the mask (radial: effect outside the ellipse).'),
  ...SHAPE_FIELDS
};
export const MaskFieldsSchema = z.object(MASK_FIELDS);

/** Arguments of create_mask (also built by edit_photo). */
export type CreateMaskArgs = z.infer<typeof MaskFieldsSchema> & { ids: Array<number | string>; dry_run?: boolean | undefined };

/** create_mask: checks, a dry run or the write (AI kinds computed by Lightroom), with the level report and snapshot line. Throws on failure. */
export async function runCreateMask(ctx: ToolContext, session: EditSession, args: CreateMaskArgs): Promise<CallToolResult> {
  const manual = MANUAL_KINDS[args.kind];
  if (manual) throw new LrError('INVALID_PARAMS', manual);
  const kind = args.kind as CreateKind;
  const shape: CreateArgs = { ...args, kind };
  checkShape(shape);
  const ai = computedByLightroom(kind);
  if (ai && args.ids.length > MAX_AI_PHOTOS) {
    throw new LrError('INVALID_PARAMS', `AI masks take a few seconds each: at most ${MAX_AI_PHOTOS} photos per call. Split the series.`);
  }
  if (isLandscapeKind(kind) && args.ids.length > 1 && !args.dry_run) {
    throw new LrError('INVALID_PARAMS', `Lightroom needs about a minute to compute a ${kind} mask: one photo per call.`);
  }
  const clamped: LocalClamp[] = [];
  const adjustments = resolveAdjustments(args.set ?? {}, clamped);
  const curves = resolveCurves(args.curve);
  let amount = args.amount ?? AMOUNT.defaultValue;
  if (amount < AMOUNT.min || amount > AMOUNT.max) {
    const used = Math.min(AMOUNT.max, Math.max(AMOUNT.min, amount));
    clamped.push({ name: 'amount', requested: amount, used, min: AMOUNT.min, max: AMOUNT.max });
    amount = used;
  }
  const name = args.name ?? KIND_LABELS[kind];

  const photos = await readMasks(ctx, args.ids);
  checkAvailable(photos);
  const plans = photos.map((photo: ReadPhoto) => {
    const { component, reference } = buildComponent(shape, photo.frame);
    const correction = newCorrection({ name, amount, adjustments, components: [component], reference });
    for (const [channel, points] of Object.entries(curves) as Array<[CurveChannel, CurvePoint[]]>) writeCurve(correction, channel, points);
    return { photo, correction, table: [...photo.table, correction] };
  });

  const what = `${kind === 'luminance' ? 'luminance range' : kind.replace('_', ' ')}${args.invert ? ' inverted' : ''}`;
  const settings = [listed(adjustments), curveChangeText(curves)].filter((s) => s !== '').join(', ');
  const historyName = `Claude – ${what} mask ${quoted(name)}${settings ? `: ${settings}` : ''}`.slice(0, 120);
  const clampNotes = [...new Set(clamped.map(clampText))];
  const probe: Pick<MaskInfo, 'name' | 'components'> = {
    name,
    components: [{ kind, op: 'add', inverted: false, active: true, id: '', name: '', raw: {} }]
  };
  const warnings = maskWarnings(probe, adjustments, curvesAfter({}, curves));
  const levelRows = photos.map((p) => ({ id: p.row.id, style: p.row.style, beyond: maskBeyondLevel(p.row.style, { kinds: [kind], adjustments }) }));
  const stale = photos.filter((p) => p.row.ai?.needsUpdate === true);

  if (args.dry_run) {
    const lines = [`Dry run: nothing was written. Would create ${what} mask ${quoted(name)} on ${plans.length} photo(s) (history step "${historyName}").`];
    for (const p of plans) {
      lines.push(photoLine(p.photo.row));
      const [planned] = parseMasks([p.correction]);
      if (planned) lines.push(`  Would add ${maskLine(p.photo.frame, { ...planned, number: p.photo.masks.length + 1 })}`);
    }
    if (clampNotes.length > 0) lines.push(`Clamped to the slider limits: ${clampNotes.join('; ')}.`);
    lines.push(...warnings, ...levelReport(levelRows, true));
    return textResult(lines.join('\n'), { dryRun: true, historyName, photos: plans.map((p) => ({ id: p.photo.row.id, mask: p.correction })) });
  }

  const outcome = await writeMasks(
    ctx,
    session,
    plans.map((p) => ({ photo: p.photo, table: p.table })),
    historyName,
    { updateAI: ai }
  );
  const lines = [`Created ${what} mask ${quoted(name)} on ${plans.length} photo(s) — history step "${outcome.historyName}".`];
  const structured: Array<Record<string, unknown>> = [];
  let missing = 0;
  for (const p of plans) {
    const after = outcome.photos.find((r) => String(r.row.id) === String(p.photo.row.id));
    lines.push(photoLine(p.photo.row));
    const mask = after?.masks.find((m) => m.id === p.correction.CorrectionID);
    if (!after || after.skipped || !mask) {
      missing += 1;
      lines.push('  Not created: its masks changed in Lightroom meanwhile, or Lightroom dropped the new mask. Check with list_masks.');
      continue;
    }
    lines.push(`  ${maskLine(after.frame, mask)}`);
    const entry: Record<string, unknown> = { id: after.row.id, mask: mask.number, maskId: mask.id, name: mask.name };
    if (ai) {
      const u = after.row.aiUpdate;
      const computed = typeof mask.components[0]?.raw.MaskDigest === 'string' && mask.components[0]?.raw.MaskDigest !== '';
      entry.computed = computed;
      if (u?.error) lines.push(`  Lightroom could not compute it: ${u.error}. The mask is empty until updated: try update_ai_masks, or delete_mask.`);
      else if (computed) lines.push(`  Computed by Lightroom${u?.ms !== undefined ? ` in ${(u.ms / 1000).toFixed(1)} s` : ''}.`);
      else lines.push('  Not computed yet: Lightroom still reports it out of date. Try update_ai_masks, then check with get_preview.');
    }
    structured.push(entry);
  }
  if (ai && stale.length > 0) {
    lines.push(`Lightroom had flagged the other AI masks of ${stale.map((p) => `#${p.row.id}`).join(', ')} as out of date: they were recomputed too.`);
  }
  if (missing > 0) lines.push(`${missing} photo(s) did not get the mask.`);
  if (!outcome.settled) lines.push('Lightroom had not finished applying the change when it was read back: check with list_masks.');
  if (clampNotes.length > 0) lines.push(`Clamped to the slider limits: ${clampNotes.join('; ')}.`);
  lines.push(...warnings, ...levelReport(levelRows));
  if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
  lines.push(
    ai
      ? `Check the result with get_preview. Lightroom detects the ${kind === 'object' ? 'object' : AI_CODES[kind as AiKind].label.toLowerCase()} itself: if it picked the wrong area or found nothing, delete_mask and try ${kind === 'object' ? 'another point or a stroke over the object' : 'another kind'}. Undo: Edit > Undo (Ctrl+Z).`
      : 'Check the placement with get_preview and masks: true. Undo in Lightroom: Edit > Undo (Ctrl+Z).'
  );
  return textResult(lines.join('\n'), { historyName: outcome.historyName, photos: structured });
}

export function registerMaskCreateTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'create_mask',
    {
      title: 'Create mask',
      description:
        'Creates a new mask with local adjustments on 1 to 50 photos (1 to 5 for AI kinds, 1 for landscape kinds). Kinds:\n' +
        '- subject, sky, background: AI masks; Lightroom computes each one before the call returns (about 1–6 s per photo).\n' +
        `- people parts — ${PEOPLE_KINDS.join(', ')}: what Lightroom detects on the people of the photo (all of them together), a few seconds per photo. ` +
        'face_skin and body_skin are the masks for skin work (even out, soften, cool an orange cast) without touching eyes, lips, hair or clothes; ' +
        'a part Lightroom does not find gives an empty mask (teeth and facial hair are not available).\n' +
        `- landscape parts — ${LANDSCAPE_KINDS.join(', ')} (ground = paving, roads, built ground): about a minute per photo, one photo per call; ` +
        'when it takes longer than the call may last, the answer says so and the mask appears when Lightroom is done (list_masks): do not create it again.\n' +
        '- linear: gradient from "from" (full effect) to "to" (no effect).\n' +
        '- radial: ellipse with "center", "size" {w, h}, "angle" (degrees, + = clockwise) and "feather" (0–100, default 50); ' +
        'the effect is inside, or outside with invert (a vignette around a subject).\n' +
        '- luminance: "range" {from, to} of brightness (0 = black, 1 = white) with "smoothness" (0–1, default 0.25).\n' +
        '- brush: "strokes", each a path of points {x, y} with "size" (diameter, fraction of the preview width, default 0.05), ' +
        '"hardness" (0 = feathered … 100 = hard, default 25), "flow" (1–100, default 100) and "erase". The tool for dodge and burn: ' +
        'paint along a ridge, a cheekbone or a path of light with a small positive exposure, along the shadows with a negative one, soft edges.\n' +
        '- object: Lightroom finds the object under "strokes" (Masking > Objects): one point on it is a click, a path over it a brush stroke ' +
        '(points and an optional size only). A few seconds per photo, computed before the call returns; check it with get_preview, as Lightroom may take ' +
        'a neighbour along (a click on a dress also caught part of the shirt next to it).\n' +
        'Positions are fractions 0–1 of the photo as get_preview shows it (cropped; read them with guides ["grid"]); ' +
        'a gradient may start or end outside the frame (−0.5 to 1.5). Each photo gets the same position in its own crop. ' +
        '"invert" inverts the mask. "set" gives the adjustments in slider units and "curve" the local tone curves, as for set_mask_adjustments. ' +
        'One person among several, mountains, color range and depth range need a person in Lightroom and are refused with how to do it. ' +
        'Check placement with get_preview and masks: true. One named history step per photo, followed for AI kinds by ' +
        `Lightroom's own "Update AI Settings" step. ${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_TABLE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        ...MASK_FIELDS,
        dry_run: z.boolean().optional().describe('Show what would be created without writing.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Create mask', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        return await runCreateMask(ctx, session, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
