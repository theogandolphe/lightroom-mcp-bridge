import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
  displayToCrop,
  type Frame,
  type GuideFamily,
  type GuidePoint,
  guidePoints,
  GUIDE_LINES,
  parseOrientation,
  type Point,
  previewToDisplay,
  type CropRect,
  type CropSettings,
  rectFromSettings,
  settingsFromRect,
  solveCrop,
  type Target,
  tiltOf
} from '../crop/geometry.js';
import { LrError } from '../lr/errors.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { AppliedRowSchema, asRecord } from './develop.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const TIMEOUT_MS = 45_000;
const MAX_PHOTOS = 50;

const CropInfoSchema = z.object({
  photos: z.array(
    PhotoRowSchema.extend({
      dimensions: z.object({ width: z.number(), height: z.number() }),
      crop: z.record(z.string(), z.unknown())
    })
  )
});
type CropInfo = z.infer<typeof CropInfoSchema>['photos'][number];

const ApplySchema = z.looseObject({ photos: z.array(AppliedRowSchema), snapshots: z.number().optional() });

const Fraction = z.number().min(0).max(1);
const PointSchema = z.object({ x: Fraction, y: Fraction });

const HORIZON_LINES = {
  'upper-third': GUIDE_LINES.thirds[0],
  'lower-third': GUIDE_LINES.thirds[1],
  'upper-golden': GUIDE_LINES.golden[0],
  'lower-golden': GUIDE_LINES.golden[1],
  center: 0.5
} as const;
type HorizonLine = keyof typeof HORIZON_LINES;

/** Room left in front of the subject (where it looks or moves). */
const SPACE = ['left', 'right', 'above', 'below'] as const;
type Space = (typeof SPACE)[number];

/** Transform settings that warp the image: the crop frame is then only approximate. */
const WARP_KEYS = ['PerspectiveVertical', 'PerspectiveHorizontal', 'PerspectiveRotate', 'PerspectiveAspect', 'PerspectiveX', 'PerspectiveY'];

export function parseRatio(text: string, current: CropRect, frame: Frame): { ratio: number; label: string } {
  const t = text.trim().toLowerCase();
  if (t === 'keep') return { ratio: current.w / current.h, label: 'kept' };
  if (t === 'original' || t === 'as shot') return { ratio: frame.width / frame.height, label: 'original' };
  const m = /^(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (!m) throw new LrError('INVALID_PARAMS', `Ratio "${text}" not understood: use "4:5", "3:2", "1:1", "16:9", "original" or "keep".`);
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!(w > 0 && h > 0) || w / h > 10 || h / w > 10) throw new LrError('INVALID_PARAMS', `Ratio "${text}" is out of range.`);
  return { ratio: w / h, label: `${m[1]}:${m[2]}` };
}

function filterBySpace(points: GuidePoint[], space: Space | undefined): GuidePoint[] {
  if (!space) return points;
  return points.filter((p) =>
    space === 'right' ? p.x < 0.5 : space === 'left' ? p.x > 0.5 : space === 'below' ? p.y < 0.5 : p.y > 0.5
  );
}

export interface CropPlanInput {
  ratio: string;
  angle?: number;
  horizon?: { x1: number; y1: number; x2: number; y2: number };
  horizonOn?: HorizonLine;
  vertical?: { x1: number; y1: number; x2: number; y2: number };
  subject?: { x: number; y: number };
  guide: 'auto' | GuideFamily;
  place?: { x: number; y: number };
  space?: Space;
  scale: number;
}

export interface CropPlan {
  rect: CropRect;
  settings: CropSettings;
  ratioLabel: string;
  notes: string[];
  subjectAt?: [number, number];
  placement?: string;
  alternatives: Array<{ name: string; kept: number }>;
  kept: number;
}

const pct = (v: number): string => `${Math.round(v * 100)} %`;

/** Computes the crop of one photo. Pure: used by the tool and the tests. */
export function planCrop(frame: Frame, cropSettings: Record<string, unknown>, input: CropPlanInput): CropPlan {
  const current = rectFromSettings(cropSettings, frame);
  if (input.ratio.trim().toLowerCase() === 'none') {
    if (input.subject || input.horizon || input.vertical || input.place || input.angle) {
      throw new LrError('INVALID_PARAMS', 'ratio "none" removes the crop: give no subject, horizon, place or angle with it.');
    }
    const rect = { cx: frame.width / 2, cy: frame.height / 2, w: frame.width, h: frame.height, angle: 0 };
    return {
      rect,
      settings: { CropLeft: 0, CropTop: 0, CropRight: 1, CropBottom: 1, CropAngle: 0 },
      ratioLabel: 'none (whole picture)',
      notes: [],
      alternatives: [],
      kept: 1
    };
  }
  const { ratio, label } = parseRatio(input.ratio, current, frame);
  const notes: string[] = [];

  let angle = current.angle;
  let horizonTarget: Target | undefined;
  if (input.horizon) {
    const a = previewToDisplay(current, input.horizon.x1, input.horizon.y1);
    const b = previewToDisplay(current, input.horizon.x2, input.horizon.y2);
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) < Math.max(frame.width, frame.height) * 0.05) {
      throw new LrError('INVALID_PARAMS', 'The two horizon points are too close: take them far apart along the horizon.');
    }
    const tilt = tiltOf(a, b);
    if (Math.abs(tilt) > 45) throw new LrError('INVALID_PARAMS', `That line is tilted by ${tilt.toFixed(1)}°: not a horizon (45° at most).`);
    angle = tilt;
    notes.push(`Horizon leveled: Angle ${(-angle).toFixed(2)}°.`);
    if (input.horizonOn) {
      horizonTarget = { point: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], y: HORIZON_LINES[input.horizonOn] };
    }
    if (input.vertical) throw new LrError('INVALID_PARAMS', 'Give either a horizon or a vertical to straighten on, not both.');
  } else if (input.horizonOn) {
    throw new LrError('INVALID_PARAMS', 'horizonOn needs the horizon: give two points on it (horizon).');
  } else if (input.vertical) {
    const p1 = previewToDisplay(current, input.vertical.x1, input.vertical.y1);
    const p2 = previewToDisplay(current, input.vertical.x2, input.vertical.y2);
    const [top, bottom] = p1[1] <= p2[1] ? [p1, p2] : [p2, p1];
    if (Math.hypot(top[0] - bottom[0], top[1] - bottom[1]) < Math.max(frame.width, frame.height) * 0.05) {
      throw new LrError('INVALID_PARAMS', 'The two vertical points are too close: take them far apart along the line.');
    }
    // Rotation that makes the crop's sides parallel to the line.
    const lean = (Math.atan2(-(bottom[0] - top[0]), bottom[1] - top[1]) * 180) / Math.PI;
    if (Math.abs(lean) > 45) throw new LrError('INVALID_PARAMS', `That line leans by ${lean.toFixed(1)}°: not a vertical (45° at most).`);
    angle = lean;
    notes.push(`Vertical straightened: Angle ${(-angle).toFixed(2)}°.`);
  } else if (input.angle !== undefined) {
    angle = -input.angle;
  }

  const kept = (rect: CropRect): number => (rect.w * rect.h) / (frame.width * frame.height);
  const alternatives: Array<{ name: string; kept: number }> = [];
  let rect: CropRect | null = null;
  let placement: string | undefined;
  let subjectAt: [number, number] | undefined;

  if (input.subject) {
    const s: Point = previewToDisplay(current, input.subject.x, input.subject.y);
    const candidates: GuidePoint[] = input.place
      ? [{ family: 'thirds', x: input.place.x, y: input.place.y, name: `(${input.place.x}, ${input.place.y})` }]
      : filterBySpace(guidePoints(input.guide === 'auto' ? ['thirds', 'golden'] : [input.guide]), input.space);
    const results: Array<{ point: GuidePoint; rect: CropRect; heightFromHorizon: boolean }> = [];
    for (const point of candidates) {
      const targets: Target[] = [{ point: s, x: point.x, y: point.y }];
      if (horizonTarget) targets.push(horizonTarget);
      let found = solveCrop(frame, ratio, angle, targets, input.scale);
      let heightFromHorizon = false;
      if (!found && horizonTarget) {
        found = solveCrop(frame, ratio, angle, [{ point: s, x: point.x }, horizonTarget], input.scale);
        heightFromHorizon = true;
      }
      if (found) results.push({ point, rect: found, heightFromHorizon });
    }
    results.sort((a, b) => b.rect.h - a.rect.h || Number(a.heightFromHorizon) - Number(b.heightFromHorizon));
    const best = results[0];
    if (!best) {
      throw new LrError(
        'INVALID_PARAMS',
        'No crop of that ratio and angle can put the subject on those guides inside the picture: try another ratio, a smaller angle, or "place".'
      );
    }
    rect = best.rect;
    subjectAt = displayToCrop(rect, s);
    placement = best.heightFromHorizon
      ? `subject on the ${best.point.x < 0.5 ? 'left' : 'right'} ${best.point.family === 'golden' ? 'golden line' : 'third'} (its height is set by the horizon)`
      : `subject on the ${best.point.name} point`;
    for (const r of results.slice(1, 4)) alternatives.push({ name: r.point.name, kept: kept(r.rect) });
  } else {
    if (input.place) throw new LrError('INVALID_PARAMS', '"place" needs "subject": where the subject is in the current preview.');
    const targets: Target[] = horizonTarget ? [horizonTarget] : [{ point: [current.cx, current.cy], x: 0.5, y: 0.5 }];
    rect = solveCrop(frame, ratio, angle, targets, input.scale);
    if (!rect) throw new LrError('INVALID_PARAMS', 'No crop of that ratio and angle fits inside the picture.');
  }
  if (horizonTarget && input.horizonOn) notes.push(`Horizon on the ${input.horizonOn.replace('-', ' ')} line.`);

  const settings = settingsFromRect(rect, frame);
  for (const key of ['CropLeft', 'CropTop', 'CropRight', 'CropBottom'] as const) {
    settings[key] = Math.min(1, Math.max(0, settings[key])) + 0;
  }
  return { rect, settings, ratioLabel: label, notes, subjectAt, placement, alternatives, kept: kept(rect) };
}

/** The crop fields of set_crop (also the "crop" part of edit_photo). */
export const CROP_FIELDS = {
  ratio: z.string().trim().default('keep').describe('Width:height, e.g. "4:5" (portrait), "5:4", "3:2", "2:3", "1:1", "16:9", or "original", "keep", or "none" (remove the crop).'),
  angle: z.number().min(-45).max(45).optional().describe("Lightroom's crop Angle, in degrees (+ turns the picture clockwise). Default: keep."),
  horizon: z
    .object({ x1: Fraction, y1: Fraction, x2: Fraction, y2: Fraction })
    .optional()
    .describe('Two points on the horizon (or any line that must be level), far apart, in the current preview.'),
  horizonOn: z.enum(Object.keys(HORIZON_LINES) as [HorizonLine, ...HorizonLine[]]).optional().describe('Where the leveled horizon goes.'),
  vertical: z
    .object({ x1: Fraction, y1: Fraction, x2: Fraction, y2: Fraction })
    .optional()
    .describe('Instead of a horizon: two points on a line that must be vertical (wall edge, door frame, pole), far apart.'),
  subject: PointSchema.optional().describe('Center of interest in the current preview (e.g. the eyes, the rider).'),
  guide: z.enum(['auto', 'thirds', 'golden']).default('auto').describe('Power points used for the subject.'),
  space: z.enum(SPACE).optional().describe('Leave room on that side of the subject (where it looks or moves).'),
  place: PointSchema.optional().describe('Exact position of the subject in the new crop (fractions), instead of the guides.'),
  scale: z.number().min(0.3).max(1).default(1).describe('1 = largest crop that fits; smaller = tighter.')
};
export const CropFieldsSchema = z.object(CROP_FIELDS);

/** Arguments of set_crop, defaults applied (also built by edit_photo). */
export type CropArgs = z.infer<typeof CropFieldsSchema> & { ids: Array<number | string>; dry_run?: boolean | undefined };

/** set_crop: plans the crop of each photo, then a dry run or the write with its readback and snapshot line. Throws on failure. */
export async function runSetCrop(ctx: ToolContext, session: EditSession, args: CropArgs): Promise<CallToolResult> {
  if (args.ids.length > 1 && (args.subject || args.horizon || args.vertical || args.place)) {
    throw new LrError('INVALID_PARAMS', 'subject, horizon and place are positions in one photo: give a single id.');
  }
  const raw = await ctx.client.request('crop_info', { ids: args.ids }, { timeoutMs: TIMEOUT_MS });
  const info = parsePluginResult(CropInfoSchema, raw, 'crop_info');
  const plans: Array<{ photo: CropInfo; plan: CropPlan; warning?: string }> = [];
  for (const photo of info.photos) {
    const frame: Frame = {
      width: photo.dimensions.width,
      height: photo.dimensions.height,
      orientation: parseOrientation(photo.crop.orientation)
    };
    const plan = planCrop(frame, photo.crop, args);
    const warped = WARP_KEYS.some((k) => typeof photo.crop[k] === 'number' && photo.crop[k] !== 0) || (typeof photo.crop.PerspectiveUpright === 'number' && photo.crop.PerspectiveUpright !== 0);
    plans.push({
      photo,
      plan,
      ...(warped ? { warning: 'This photo has Transform corrections: the frame is slightly reshaped, check the edges on the preview.' } : {})
    });
  }

  const describe = (p: (typeof plans)[number]): string[] => {
    const { plan } = p;
    const lines = [
      photoLine(p.photo),
      `  Crop ${plan.ratioLabel === 'kept' ? `ratio kept (${(plan.rect.w / plan.rect.h).toFixed(3)})` : plan.ratioLabel}: ` +
        `${Math.round(plan.rect.w)} × ${Math.round(plan.rect.h)} px, ${pct(plan.kept)} of the picture, Angle ${(-plan.rect.angle).toFixed(2)}°.`
    ];
    if (plan.placement && plan.subjectAt) {
      lines.push(`  ${plan.placement[0]?.toUpperCase()}${plan.placement.slice(1)}: subject at (${plan.subjectAt[0].toFixed(2)}, ${plan.subjectAt[1].toFixed(2)}) of the new crop.`);
    }
    for (const note of plan.notes) lines.push(`  ${note}`);
    if (plan.alternatives.length > 0) {
      lines.push(`  Other placements: ${plan.alternatives.map((a) => `${a.name} (${pct(a.kept)})`).join(', ')}.`);
    }
    if (p.warning) lines.push(`  ${p.warning}`);
    return lines;
  };

  if (args.dry_run) {
    const lines = ['Dry run: nothing was written.', ...plans.flatMap(describe)];
    return textResult(lines.join('\n'), { dryRun: true, photos: plans.map((p) => ({ id: p.photo.id, settings: p.plan.settings, kept: p.plan.kept })) });
  }

  const ids = plans.map((p) => p.photo.id);
  const snapshotIds = session.pending(ids);
  const snapshotName = session.snapshotName();
  const first = plans[0]?.plan;
  const historyName =
    args.ratio.trim().toLowerCase() === 'none'
      ? 'Claude – remove crop'
      : `Claude – crop ${first?.ratioLabel === 'kept' ? '' : `${first?.ratioLabel} `}Angle ${(-(first?.rect.angle ?? 0)).toFixed(1)}°`;
  const payload: Record<string, unknown> = {
    items: plans.map((p) => ({ id: p.photo.id, settings: p.plan.settings })),
    historyName
  };
  if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
  const result = asRecord(await ctx.client.request('apply_settings', payload, { timeoutMs: TIMEOUT_MS }));
  if (Array.isArray(result.photos)) {
    result.photos = result.photos.map((p) => ({ ...asRecord(p), before: asRecord(asRecord(p).before), applied: asRecord(asRecord(p).applied) }));
  }
  const data = parsePluginResult(ApplySchema, result, 'apply_settings');
  session.mark(ids);
  const lines = [`Crop applied to ${data.photos.length} photo(s) — history step "${historyName}".`, ...plans.flatMap(describe)];
  let off = 0;
  for (const row of data.photos) {
    const plan = plans.find((p) => String(p.photo.id) === String(row.id))?.plan;
    if (!plan) continue;
    for (const [key, value] of Object.entries(plan.settings)) {
      const got = row.applied[key];
      if (typeof got !== 'number' || Math.abs(got - value) > 1e-4) off += 1;
    }
  }
  if (off > 0) lines.push(`${off} crop value(s) read back differ from what was sent: check with get_preview.`);
  if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
  lines.push('Check the composition with get_preview and guides ["thirds"] or ["golden"]. Undo in Lightroom: Edit > Undo (Ctrl+Z).');
  return textResult(lines.join('\n'), {
    historyName,
    photos: plans.map((p) => ({ id: p.photo.id, settings: p.plan.settings, kept: p.plan.kept, subjectAt: p.plan.subjectAt }))
  });
}

export function registerCropTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'set_crop',
    {
      title: 'Crop and straighten',
      description:
        'Crops and straightens photos with composition rules. Positions (subject, horizon) are fractions 0–1 of the CURRENT preview ' +
        '(read them on get_preview with guides ["grid"]). ' +
        'With "subject", the crop puts that point on a power point of the rule of thirds or of the golden ratio (guide "auto" tries both ' +
        'and keeps the largest crop; "space" leaves room in front of a subject that looks or moves that way; "place" forces a position). ' +
        'With "horizon" (two points on it), the picture is leveled, and "horizonOn" puts the horizon on a third or golden line; ' +
        'with "vertical" (two points on a wall edge or a pole), that line is made vertical (only the rotation: perspective is a Transform). ' +
        'Without subject, the crop stays centered on the current crop. The crop is always the largest that fits inside the picture ' +
        '(scale < 1 crops tighter). Then check it with get_preview and guides ["thirds"] or ["golden"]. ' +
        `A snapshot is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_PHOTOS).describe('Photo ids. subject, horizon and place need a single photo.'),
        ...CROP_FIELDS,
        dry_run: z.boolean().default(false).describe('Compute and report the crop without writing it.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Crop and straighten', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        return await runSetCrop(ctx, session, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
