import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type Ellipse, type Linear, linearFromTable, type MaskFrame, maskFrame, pinOf, radialToEllipse, strokeOnPreview, strokePath } from '../masks/geometry.js';
import {
  type ComponentInfo,
  componentsText,
  LOCAL_PARAMS,
  type MaskInfo,
  maskSettingsText,
  parseMasks,
  type Raw,
  readLuminance
} from '../masks/model.js';
import { LrError } from '../lr/errors.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, READ_ONLY, textResult, type ToolContext } from './context.js';

const READ_TIMEOUT_MS = 30_000;

export const MaskRowSchema = PhotoRowSchema.extend({
  masks: z.number().optional(),
  available: z.boolean().nullable().optional(),
  ai: z.looseObject({ needsUpdate: z.boolean().optional(), error: z.string().optional() }).optional(),
  dimensions: z.object({ width: z.number(), height: z.number() }).nullable().optional(),
  crop: z.record(z.string(), z.unknown()).nullable().optional(),
  maskTable: z.unknown().optional(),
  /** mask_write: the masks changed between the check and the write, nothing was written. */
  skipped: z.boolean().optional(),
  /** mask_write / mask_update_ai: AI computation of this photo. */
  aiUpdate: z.looseObject({ updated: z.boolean().optional(), ms: z.number().optional(), error: z.string().optional() }).optional()
});
const MaskReadSchema = z.object({ photos: z.array(MaskRowSchema) });
export type MaskPhoto = z.infer<typeof MaskRowSchema>;

export interface ReadPhoto {
  row: MaskPhoto;
  table: Raw[];
  masks: MaskInfo[];
  frame: MaskFrame;
}

export function toReadPhoto(row: MaskPhoto): ReadPhoto {
  const table = Array.isArray(row.maskTable) ? (row.maskTable.filter((c) => typeof c === 'object' && c !== null) as Raw[]) : [];
  return { row, table, masks: parseMasks(table), frame: maskFrame(row) };
}

/** Reads masks, AI status and frame of photos (≤ 50) through the plugin's mask_read. */
export async function readMasks(ctx: ToolContext, ids: ReadonlyArray<number | string>): Promise<ReadPhoto[]> {
  const raw = await ctx.client.request('mask_read', { ids }, { timeoutMs: READ_TIMEOUT_MS });
  const data = parsePluginResult(MaskReadSchema, raw, 'mask_read');
  return data.photos.map(toReadPhoto);
}

const f2 = (v: number): string => v.toFixed(2);
const pt = (p: readonly [number, number]): string => `(${f2(p[0])}, ${f2(p[1])})`;

/** The Mask/Paint strokes of a brush component. */
function paintsOf(raw: Raw): Raw[] {
  return (Array.isArray(raw.Masks) ? raw.Masks : [raw]).filter((m): m is Raw => typeof m === 'object' && m !== null && (m as Raw).What === 'Mask/Paint');
}

export function componentPosition(
  frame: MaskFrame,
  c: ComponentInfo
): { linear?: Linear; radial?: Ellipse & { feather: number }; pin?: [number, number]; strokes?: Array<ReturnType<typeof strokePath>> } {
  if (c.kind === 'linear') return { linear: linearFromTable(frame, c.raw) };
  if (c.kind === 'radial') {
    const feather = typeof c.raw.Feather === 'number' ? c.raw.Feather : 50;
    return { radial: { ...radialToEllipse(frame, c.raw), feather } };
  }
  if (c.kind === 'brush') return { strokes: paintsOf(c.raw).map((m) => strokePath(frame, m)) };
  const pin = pinOf(frame, c.raw);
  return pin ? { pin } : {};
}

export function describeComponent(frame: MaskFrame, c: ComponentInfo): string {
  switch (c.kind) {
    case 'linear': {
      const l = linearFromTable(frame, c.raw);
      return `linear gradient, full at ${pt(l.from)}, none at ${pt(l.to)}`;
    }
    case 'radial': {
      const e = radialToEllipse(frame, c.raw);
      const feather = typeof c.raw.Feather === 'number' ? c.raw.Feather : 50;
      return `radial gradient centered ${pt(e.center)}, ${f2(e.width)} × ${f2(e.height)}, angle ${Math.round(e.angle)}°, feather ${Math.round(feather)}, effect ${c.inverted ? 'outside' : 'inside'}`;
    }
    case 'luminance': {
      const l = readLuminance(c.raw);
      return l ? `luminance range ${f2(l.from)}–${f2(l.to)} (smoothness ${f2(l.smoothness)})` : 'luminance range';
    }
    case 'landscape':
      return `landscape (category ${c.code?.category ?? '?'})`;
    case 'people':
      return `people (category ${c.code?.category ?? '?'})`;
    case 'ai':
      return `AI selection (type ${c.code?.subType ?? '?'})`;
    case 'object': {
      const pin = pinOf(frame, c.raw);
      return `object${pin ? ` picked at ${pt(pin)}` : ''}`;
    }
    case 'brush': {
      const paints = paintsOf(c.raw);
      const erased = paints.filter((m) => m.MaskValue === 0).length;
      const painted = paints.length - erased;
      const first = paints.find((m) => m.MaskValue !== 0);
      const where = first ? strokeOnPreview(frame, first) : undefined;
      const from = where?.from ? ` from ${pt(where.from)}` : '';
      const size = where?.size !== undefined ? `, size ${f2(where.size)}` : '';
      return `brush, ${painted} stroke${painted === 1 ? '' : 's'}${erased > 0 ? ` and ${erased} eraser stroke${erased === 1 ? '' : 's'}` : ''}${from}${size}`;
    }
    case 'color':
      return 'color range';
    case 'depth':
      return 'depth range';
    default:
      return c.kind.replace(/_/g, ' ');
  }
}

export function maskLine(frame: MaskFrame, mask: MaskInfo): string {
  let line = `${mask.number}. "${mask.name}"${mask.active ? '' : ' (hidden)'} — ${componentsText(mask.components, (c) => describeComponent(frame, c)) || 'no component'}. `;
  line += maskSettingsText(mask);
  if (Math.abs(mask.amount - 100) > 0.01) line += `, amount ${Math.round(mask.amount)}`;
  return `${line}.`;
}

export function aiStatusLine(row: MaskPhoto): string | undefined {
  if (row.available === false) return 'Lightroom is computing an AI edit on this photo right now: wait before changing it.';
  if (row.ai?.needsUpdate) return 'Its AI masks are out of date (Lightroom recommends an update): use update_ai_masks before relying on them.';
  return undefined;
}

export function structuredMask(frame: MaskFrame, mask: MaskInfo): Record<string, unknown> {
  const adjustments: Record<string, number> = {};
  for (const p of LOCAL_PARAMS) {
    const v = mask.adjustments[p.name];
    if (v !== undefined && Math.abs(v - p.defaultValue) > 1e-9) adjustments[p.name] = v;
  }
  return {
    number: mask.number,
    id: mask.id,
    name: mask.name,
    active: mask.active,
    amount: mask.amount,
    adjustments,
    ...(Object.keys(mask.curves).length > 0 ? { curves: mask.curves } : {}),
    ...(mask.pointColors.length > 0
      ? { pointColors: mask.pointColors.map(({ values: _values, ...p }) => p) }
      : {}),
    components: mask.components.map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind,
      op: c.op,
      inverted: c.inverted,
      active: c.active,
      ...componentPosition(frame, c)
    }))
  };
}

export const POSITIONS_NOTE =
  'Numbers follow creation order (Lightroom\'s Masks panel lists the newest first). Positions are fractions 0–1 of the current preview ' +
  '(as get_preview shows it); values outside 0–1 are past the crop.';

export function registerMaskTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_masks',
    {
      title: 'List masks',
      description:
        'Lists the masks of one photo: number, name, what each mask is made of (subject, sky, background, water, linear or radial ' +
        'gradient, luminance range, brush…, combined with + − ∩), its local adjustments in slider units, its local curves (0–255 points) ' +
        'and point color samples, and gradient positions as ' +
        'fractions of the current preview. Also tells when AI masks are out of date.',
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).')
      }),
      annotations: { title: 'List masks', ...READ_ONLY }
    },
    async (args) => {
      try {
        const [photo] = await readMasks(ctx, [args.id]);
        if (!photo) throw new LrError('NOT_FOUND', `Photo ${args.id} not found.`);
        const { row, masks, frame } = photo;
        const lines = [`${photoLine(row)} — ${masks.length === 0 ? 'no mask' : `${masks.length} mask(s)`}.`];
        const status = aiStatusLine(row);
        if (status) lines.push(status);
        for (const mask of masks) lines.push(maskLine(frame, mask));
        if (masks.length > 0) lines.push(POSITIONS_NOTE);
        return textResult(lines.join('\n'), {
          id: row.id,
          needsAIUpdate: row.ai?.needsUpdate ?? null,
          available: row.available ?? null,
          masks: masks.map((m) => structuredMask(frame, m))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
