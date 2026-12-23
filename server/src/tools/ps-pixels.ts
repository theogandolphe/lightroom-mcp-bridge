/**
 * Photoshop pixel tools, built from what probes in Photoshop confirmed:
 * ps_select, ps_delete_selection, ps_add_adjustment, ps_dodge_burn, ps_remove, ps_extend, ps_finish.
 *
 * - Positions are fractions of the document (0–1, like regions in get_preview); the server turns them into pixels.
 * - Only documents Claude opened (or the user named) are changed; every change is one or more "Claude – …" layers in
 *   the "Claude" group, made in one Photoshop history step. Saved selections are alpha channels "Claude – <name>".
 * - Every tool returns the result beside the state before it (the new layers hidden), so Claude judges the change.
 * - Photoshop's Remove (ps_remove method "remove") follows the Remove Tool's Generative AI option: on Auto or On it
 *   may send the area to Adobe's cloud and use credits. It is never the default.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { fitJpeg } from '../image/fit.js';
import { buildPair } from '../image/pair.js';
import { coverage, maskBox, overlaySelection, placeMask, type Bounds, type PsSelectionMask } from '../image/selection.js';
import { LrError } from '../lr/errors.js';
import { errorResult, textResult, WRITE } from './context.js';
import { assertClaudes, bridgeRoot, DocIdSchema, docInfo, infoText, parseInfo, structuredInfo, type Info, type PsContext } from './ps-documents.js';
import { imageResult } from './preview.js';

const RENDER_TIMEOUT_MS = 55_000;
const SELECT_TIMEOUT_MS = 90_000;
const ADJUST_TIMEOUT_MS = 60_000;
const REMOVE_TIMEOUT_MS = 180_000;
const EXTEND_TIMEOUT_MS = 180_000;
const FINISH_TIMEOUT_MS = 120_000;

/** Long edge of the selection overlay, and edge of each half of a before / after pair. */
const OVERLAY_SIZE = 1200;
const PAIR_EDGE = 900;
const ZOOM_EDGE = 700;
/** ps_extend refuses to invent more than this share of the new frame. */
export const MAX_EXTEND_SHARE = 0.35;

const RESERVED = /^(claude\s*–\s*)?(remove|extend|sharpen|grain|temp selection)\b/i;

const Frac = z.number().min(0).max(1);
export const AreaSchema = z.strictObject({
  x: Frac.describe('Left edge, 0–1.'),
  y: Frac.describe('Top edge, 0–1.'),
  w: z.number().min(0.002).max(1).describe('Width, 0–1.'),
  h: z.number().min(0.002).max(1).describe('Height, 0–1.')
});
type Area = z.infer<typeof AreaSchema>;
const PointsSchema = z.array(z.tuple([Frac, Frac])).min(3).max(400).describe('Corners [x, y] as fractions of the photo, in order around the shape.');
const NameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[^"\\/:*?<>|]+$/, 'No quotes, slashes or : * ? < > | in a name.');
const SelectionRefSchema = NameSchema.describe('A selection saved by ps_select (its name).');

// ---- Pixels ---------------------------------------------------------------------------------------------

export function docSize(info: Info): { width: number; height: number } {
  const width = info.document.width;
  const height = info.document.height;
  if (typeof width !== 'number' || typeof height !== 'number' || width <= 0 || height <= 0) {
    throw new LrError('PROTOCOL', `Document ${info.document.id} has no size: Photoshop did not report it.`);
  }
  return { width: Math.round(width), height: Math.round(height) };
}

/** A rectangle in preview fractions as document pixels (at least one pixel, inside the frame). */
export function toBounds(area: Area, size: { width: number; height: number }): Bounds {
  const left = Math.max(0, Math.min(size.width - 1, Math.round(area.x * size.width)));
  const top = Math.max(0, Math.min(size.height - 1, Math.round(area.y * size.height)));
  const right = Math.max(left + 1, Math.min(size.width, Math.round((area.x + area.w) * size.width)));
  const bottom = Math.max(top + 1, Math.min(size.height, Math.round((area.y + area.h) * size.height)));
  return { left, top, right, bottom };
}

export function toPoints(points: ReadonlyArray<readonly [number, number]>, size: { width: number; height: number }): Array<{ x: number; y: number }> {
  return points.map(([x, y]) => ({ x: Math.round(x * size.width), y: Math.round(y * size.height) }));
}

/** A region around `b` with a margin of half its size (at least `min` px a side), inside the frame: a zoom on a change. */
export function zoomAround(b: Bounds, size: { width: number; height: number }, min = 500): Bounds {
  const w = b.right - b.left;
  const h = b.bottom - b.top;
  const half = Math.max(min, Math.round(Math.max(w, h) * 1.5)) / 2;
  const cx = (b.left + b.right) / 2;
  const cy = (b.top + b.bottom) / 2;
  const left = Math.max(0, Math.round(cx - half));
  const top = Math.max(0, Math.round(cy - half));
  return { left, top, right: Math.min(size.width, Math.round(cx + half)), bottom: Math.min(size.height, Math.round(cy + half)) };
}

/** A square of `side` px at the middle of the frame (sharpening and grain are judged at 1:1). */
export function centerSquare(size: { width: number; height: number }, side = ZOOM_EDGE): Bounds {
  const s = Math.min(side, size.width, size.height);
  const left = Math.round((size.width - s) / 2);
  const top = Math.round((size.height - s) / 2);
  return { left, top, right: left + s, bottom: top + s };
}

// ---- Curves for dodge and burn ------------------------------------------------------------------------------

/** A curve lifting (amount > 0) or lowering the midtones: the midpoint moves by half the amount, in levels. */
export function dodgeBurnCurve(amount: number): Array<[number, number]> {
  const shift = Math.round(Math.max(-100, Math.min(100, amount)) * 0.5);
  return [[0, 0], [128, 128 + shift], [255, 255]];
}

// ---- Extend ------------------------------------------------------------------------------------------------

export interface ExtendPlan {
  width: number;
  height: number;
  horizontal: 'left' | 'center' | 'right';
  vertical: 'top' | 'center' | 'bottom';
  strips: Bounds[];
  share: number;
}

const SIDES = ['both', 'left', 'right', 'top', 'bottom'] as const;
type Side = (typeof SIDES)[number];

/**
 * The canvas for a ratio "w:h": the frame grows on one axis only (nothing is cut), anchored so the new strips are on
 * `side`. Strips are the new areas in the new document's pixels, reaching 2 px into the photo so no seam is left.
 */
export function planExtend(size: { width: number; height: number }, ratio: string, side: Side): ExtendPlan {
  const match = /^(\d{1,2}):(\d{1,2})$/.exec(ratio.trim());
  if (!match) throw new LrError('INVALID_PARAMS', `Ratio "${ratio}" is not of the form "4:5".`);
  const rw = Number(match[1]);
  const rh = Number(match[2]);
  if (rw === 0 || rh === 0) throw new LrError('INVALID_PARAMS', `Ratio "${ratio}" has a zero.`);
  const target = rw / rh;
  const current = size.width / size.height;
  if (Math.abs(target - current) / current < 0.005) throw new LrError('INVALID_PARAMS', `The document is already ${ratio}.`);
  const W = size.width;
  const H = size.height;
  const taller = target < current;
  if (taller && (side === 'left' || side === 'right')) throw new LrError('INVALID_PARAMS', `To reach ${ratio} the frame grows in height: side must be "top", "bottom" or "both".`);
  if (!taller && (side === 'top' || side === 'bottom')) throw new LrError('INVALID_PARAMS', `To reach ${ratio} the frame grows in width: side must be "left", "right" or "both".`);
  const width = taller ? W : Math.round(H * target);
  const height = taller ? Math.round(W / target) : H;
  const share = 1 - (W * H) / (width * height);
  const strips: Bounds[] = [];
  let horizontal: ExtendPlan['horizontal'] = 'center';
  let vertical: ExtendPlan['vertical'] = 'center';
  if (taller) {
    const extra = height - H;
    if (side === 'top') {
      vertical = 'bottom';
      strips.push({ left: 0, top: 0, right: width, bottom: extra + 2 });
    } else if (side === 'bottom') {
      vertical = 'top';
      strips.push({ left: 0, top: H - 2, right: width, bottom: height });
    } else {
      const top = Math.floor(extra / 2);
      strips.push({ left: 0, top: 0, right: width, bottom: top + 2 }, { left: 0, top: top + H - 2, right: width, bottom: height });
    }
  } else {
    const extra = width - W;
    if (side === 'left') {
      horizontal = 'right';
      strips.push({ left: 0, top: 0, right: extra + 2, bottom: height });
    } else if (side === 'right') {
      horizontal = 'left';
      strips.push({ left: W - 2, top: 0, right: width, bottom: height });
    } else {
      const left = Math.floor(extra / 2);
      strips.push({ left: 0, top: 0, right: left + 2, bottom: height }, { left: left + W - 2, top: 0, right: width, bottom: height });
    }
  }
  return { width, height, horizontal, vertical, strips, share };
}

// ---- Adjustments ---------------------------------------------------------------------------------------------

const Level = z.number().int().min(0).max(255);
const Shift = z.number().min(-100).max(100);
const Triple = z.tuple([Shift, Shift, Shift]).describe('[cyan–red, magenta–green, yellow–blue], −100…100.');
const Hex = z.string().regex(/^#?[0-9a-fA-F]{6}$/, 'A color as "#rrggbb".');

const CurvesSchema = z
  .strictObject({
    points: z.array(z.tuple([Level, Level])).min(2).max(14).describe('[input, output] pairs 0–255, inputs increasing; [[0,0],[255,255]] is straight.'),
    channel: z.enum(['rgb', 'red', 'green', 'blue']).default('rgb')
  })
  .refine((c) => c.points.every((p, i) => i === 0 || p[0] > (c.points[i - 1] as [number, number])[0]), { message: 'Curve inputs must increase.' });
const LevelsSchema = z
  .strictObject({
    black: z.number().int().min(0).max(253).default(0).describe('Input black point.'),
    white: z.number().int().min(2).max(255).default(255).describe('Input white point.'),
    gamma: z.number().min(0.1).max(9.99).default(1).describe('Midtones: above 1 lighter, below 1 darker.')
  })
  .refine((l) => l.black < l.white, { message: 'black must be below white.' });
const HueSaturationSchema = z.strictObject({
  hue: z.number().min(-180).max(180).default(0),
  saturation: z.number().min(-100).max(100).default(0),
  lightness: z.number().min(-100).max(100).default(0)
});
const ColorBalanceSchema = z.strictObject({
  shadows: Triple.default([0, 0, 0]),
  midtones: Triple.default([0, 0, 0]),
  highlights: Triple.default([0, 0, 0])
});
const Mix = z.number().min(-200).max(300);
const BlackAndWhiteSchema = z.strictObject({
  red: Mix.default(40),
  yellow: Mix.default(60),
  green: Mix.default(40),
  cyan: Mix.default(60),
  blue: Mix.default(20),
  magenta: Mix.default(80)
});
const SELECTIVE_COLORS = { reds: 'radius', yellows: 'yellows', greens: 'greens', cyans: 'cyans', blues: 'blues', magentas: 'magentas', whites: 'whites', neutrals: 'neutrals', blacks: 'blacks' } as const;
const SelectiveColorSchema = z.strictObject({
  corrections: z
    .array(
      z.strictObject({
        color: z.enum(Object.keys(SELECTIVE_COLORS) as [keyof typeof SELECTIVE_COLORS, ...Array<keyof typeof SELECTIVE_COLORS>]),
        cyan: Shift.default(0),
        magenta: Shift.default(0),
        yellow: Shift.default(0),
        black: Shift.default(0)
      })
    )
    .min(1)
    .max(9)
});
const GradientMapSchema = z.strictObject({
  stops: z.array(z.strictObject({ color: Hex, at: Frac.describe('Position from shadows (0) to highlights (1).') })).min(2).max(8)
});

const KINDS = ['curves', 'levels', 'hue_saturation', 'color_balance', 'black_and_white', 'selective_color', 'gradient_map'] as const;
type Kind = (typeof KINDS)[number];

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const h = hex.replace('#', '');
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

/** The settings the plugin's descriptor builders take, from a tool's validated settings. */
export function pluginSettings(kind: Kind, s: any): Record<string, unknown> {
  switch (kind) {
    case 'curves':
      return { points: s.points, channel: s.channel === 'rgb' ? 'composite' : s.channel };
    case 'levels':
      return { inputBlack: s.black, inputWhite: s.white, gamma: s.gamma };
    case 'hue_saturation':
      return { hue: s.hue, saturation: s.saturation, lightness: s.lightness };
    case 'color_balance':
      return { shadows: s.shadows, midtones: s.midtones, highlights: s.highlights };
    case 'black_and_white':
      return { mix: { red: s.red, yellow: s.yellow, green: s.green, cyan: s.cyan, blue: s.blue, magenta: s.magenta } };
    case 'selective_color':
      return {
        corrections: s.corrections.map((c: any) => ({ colors: SELECTIVE_COLORS[c.color as keyof typeof SELECTIVE_COLORS], cyan: c.cyan, magenta: c.magenta, yellow: c.yellow, black: c.black }))
      };
    case 'gradient_map':
      return { stops: [...s.stops].sort((a: any, b: any) => a.at - b.at).map((stop: any) => ({ ...hexToRgb(stop.color), at: stop.at })) };
  }
}

// ---- Rendering ---------------------------------------------------------------------------------------------

export async function render(ctx: PsContext, documentID: number, options: { size: number; hide?: number[]; before?: boolean; bounds?: Bounds }): Promise<Buffer> {
  const payload: Record<string, unknown> = { documentID, size: options.size };
  if (options.hide && options.hide.length > 0) payload.hideLayerIDs = options.hide;
  if (options.before) payload.before = true;
  if (options.bounds) payload.bounds = options.bounds;
  const raw = (await ctx.ps.request('preview', payload, { timeoutMs: RENDER_TIMEOUT_MS })) as Record<string, unknown>;
  if (typeof raw.jpegBase64 !== 'string') throw new LrError('PROTOCOL', 'The Photoshop plugin returned no image.');
  return Buffer.from(raw.jpegBase64, 'base64');
}

/** Before (the given layers hidden) and after, side by side; a zoom on `bounds` when given. */
async function beforeAfter(ctx: PsContext, documentID: number, hide: number[], edge: number, bounds?: Bounds): Promise<Buffer> {
  const size = bounds ? Math.min(edge, Math.max(bounds.right - bounds.left, bounds.bottom - bounds.top)) : edge;
  const before = await render(ctx, documentID, { size, hide, bounds });
  const after = await render(ctx, documentID, { size, bounds });
  return (await buildPair(before, after, edge)).data;
}

function pct(share: number): string {
  return `${Math.round(share * 1000) / 10} %`;
}

export function boundsText(b: Bounds | null | undefined, size: { width: number; height: number }): string {
  if (!b) return '';
  const f = (v: number, d: number): string => (v / d).toFixed(2);
  return `x ${f(b.left, size.width)}–${f(b.right, size.width)}, y ${f(b.top, size.height)}–${f(b.bottom, size.height)}`;
}

export function newLayerIds(raw: Record<string, unknown>): number[] {
  if (Array.isArray(raw.layerIDs)) return raw.layerIDs.filter((v): v is number => typeof v === 'number');
  if (raw.layerIDs && typeof raw.layerIDs === 'object') return Object.values(raw.layerIDs).filter((v): v is number => typeof v === 'number');
  if (typeof raw.layerID === 'number') return [raw.layerID];
  return [];
}

export async function claudesDoc(ctx: PsContext, doc: number | undefined): Promise<Info> {
  const info = await docInfo(ctx, doc);
  assertClaudes(info, bridgeRoot(), 'change', ctx.config.home);
  return info;
}

function checkLayerName(name: string): string {
  if (RESERVED.test(name)) throw new LrError('INVALID_PARAMS', `"${name}" is reserved for ps_remove, ps_extend and ps_finish layers: choose another name.`);
  return name.replace(/^Claude\s*–\s*/, '');
}

const SEE_BEFORE = 'Left: before (the new layers hidden); right: after.';

// ---- Tools ---------------------------------------------------------------------------------------------------

export function registerPsPixelTools(server: McpServer, ctx: PsContext): void {
  server.registerTool(
    'ps_select',
    {
      title: 'Photoshop selection',
      description:
        'Makes a selection in a Photoshop document Claude works on and saves it under a name (an alpha channel "Claude – <name>", ' +
        'kept in the file), for ps_add_adjustment, ps_dodge_burn and ps_remove. Returns the photo with the selection in red and ' +
        'how much of the frame it covers. kind: "subject" (Select Subject, people and main objects, a few seconds), "sky" ' +
        '(Select Sky), "rectangle" or "ellipse" (area), "polygon" (points, e.g. around a person to remove), "luminosity" (a tonal ' +
        'range: highlights above lower, shadows below upper, midtones between, 0–255), "saved" (start from another saved ' +
        'selection). Then invert, expand, contract and feather (pixels) refine it, and mode "add", "subtract" or "intersect" ' +
        'combines it with the selection already saved under that name (e.g. sky minus a building). Positions are fractions of ' +
        'the photo. Nothing is painted; one step in the Photoshop history.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        name: NameSchema.describe('Name to save it under ("sky", "faces"); an existing selection of that name is replaced (mode "replace").'),
        kind: z.enum(['subject', 'sky', 'rectangle', 'ellipse', 'polygon', 'luminosity', 'saved']),
        area: AreaSchema.optional().describe('For rectangle and ellipse: the box, as fractions of the photo.'),
        points: PointsSchema.optional().describe('For polygon.'),
        range: z.enum(['highlights', 'midtones', 'shadows']).optional().describe('For luminosity.'),
        lower: Level.optional().describe('For luminosity highlights and midtones: lowest level selected (default 170 / 85).'),
        upper: Level.optional().describe('For luminosity shadows and midtones: highest level selected (default 70 / 170).'),
        fuzziness: z.number().int().min(0).max(100).default(20).describe('For luminosity: how soft the range edges are.'),
        from: SelectionRefSchema.optional().describe('For saved: the selection to start from.'),
        invert: z.boolean().default(false),
        expand: z.number().int().min(0).max(500).default(0).describe('Grow the selection by this many pixels.'),
        contract: z.number().int().min(0).max(500).default(0).describe('Shrink it by this many pixels.'),
        feather: z.number().min(0).max(1000).default(0).describe('Soften its edge over this many pixels.'),
        mode: z.enum(['replace', 'add', 'subtract', 'intersect']).default('replace').describe('How it combines with the selection already saved under this name.')
      }),
      annotations: { title: 'Photoshop selection', ...WRITE }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const size = docSize(info);
        const payload: Record<string, unknown> = {
          documentID: info.document.id,
          name: args.name,
          kind: args.kind,
          mode: args.mode,
          invert: args.invert,
          expand: args.expand,
          contract: args.contract,
          feather: args.feather,
          size: OVERLAY_SIZE
        };
        if (args.kind === 'rectangle' || args.kind === 'ellipse') {
          if (!args.area) throw new LrError('INVALID_PARAMS', `kind "${args.kind}" needs area.`);
          payload.bounds = toBounds(args.area, size);
        } else if (args.kind === 'polygon') {
          if (!args.points) throw new LrError('INVALID_PARAMS', 'kind "polygon" needs points.');
          payload.points = toPoints(args.points, size);
        } else if (args.kind === 'luminosity') {
          if (!args.range) throw new LrError('INVALID_PARAMS', 'kind "luminosity" needs range.');
          payload.range = args.range;
          payload.fuzziness = args.fuzziness;
          payload.lower = args.lower ?? (args.range === 'highlights' ? 170 : args.range === 'midtones' ? 85 : 0);
          payload.upper = args.upper ?? (args.range === 'shadows' ? 70 : args.range === 'midtones' ? 170 : 255);
          if ((payload.lower as number) >= (payload.upper as number)) throw new LrError('INVALID_PARAMS', 'lower must be below upper.');
        } else if (args.kind === 'saved') {
          if (!args.from) throw new LrError('INVALID_PARAMS', 'kind "saved" needs from.');
          payload.from = args.from;
        }
        const raw = (await ctx.ps.request('select', payload, { timeoutMs: SELECT_TIMEOUT_MS })) as Record<string, unknown>;
        const after = parseInfo(raw);
        const mask = raw.mask as PsSelectionMask | undefined;
        if (!mask || typeof mask.maskBase64 !== 'string') throw new LrError('PROTOCOL', 'The Photoshop plugin returned no mask.');
        const preview = await fitJpeg(await render(ctx, info.document.id, { size: OVERLAY_SIZE }), { maxEdge: OVERLAY_SIZE });
        const full = await placeMask(mask, size.width, size.height, preview.width, preview.height);
        const share = coverage(full);
        const box = maskBox(full, preview.width, preview.height);
        const jpeg = await overlaySelection(preview.data, full, preview.width, preview.height);
        const lines = [
          `Saved the selection "${args.name}" (${args.kind}${args.mode !== 'replace' ? `, ${args.mode}` : ''}) in doc ${info.document.id}: ` +
            `${pct(share)} of the frame${box ? `, mostly within x ${box.x.toFixed(2)}–${(box.x + box.w).toFixed(2)}, y ${box.y.toFixed(2)}–${(box.y + box.h).toFixed(2)}` : ''}. ` +
            'Red = selected (the redder, the more). Use it with selection: "' + args.name + '" in ps_add_adjustment, ps_dodge_burn or ps_remove.',
          `(${typeof raw.ms === 'number' ? raw.ms : '?'} ms in Photoshop)`,
          infoText(after, '')
        ];
        return imageResult(jpeg, lines.join('\n'), structuredInfo(after, { selection: args.name, coverage: share, box, bounds: raw.bounds }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_delete_selection',
    {
      title: 'Delete a Photoshop selection',
      description: 'Deletes a selection saved by ps_select (its "Claude – <name>" channel). Layers already masked with it keep their mask.',
      inputSchema: z.strictObject({ doc: DocIdSchema.optional(), name: SelectionRefSchema }),
      annotations: { title: 'Delete a Photoshop selection', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const after = parseInfo(await ctx.ps.request('delete_selection', { documentID: info.document.id, name: args.name }));
        return textResult(infoText(after, `Deleted the saved selection "${args.name}".`), structuredInfo(after));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_add_adjustment',
    {
      title: 'Photoshop adjustment layer',
      description:
        'Adds an adjustment layer "Claude – <name>" to a Photoshop document Claude works on, in the "Claude" group (above removals, ' +
        'below sharpening and grain), optionally limited to a saved selection (it becomes the layer mask). Give exactly one of: ' +
        'curves {points [[in, out]…] 0–255, channel rgb|red|green|blue}, levels {black, white, gamma}, hue_saturation {hue, ' +
        'saturation, lightness}, color_balance {shadows, midtones, highlights: [cyan–red, magenta–green, yellow–blue]}, ' +
        'black_and_white {red, yellow, green, cyan, blue, magenta mix in %}, selective_color {corrections [{color reds|yellows|…' +
        '|whites|neutrals|blacks, cyan, magenta, yellow, black}]}, gradient_map {stops [{color "#rrggbb", at 0–1}]}. ' +
        'Opacity and blend mode set its strength (change them later with ps_set_layer). Returns before / after. One history step.',
      inputSchema: z
        .strictObject({
          doc: DocIdSchema.optional(),
          name: NameSchema.describe('What it does ("warm skin", "darken sky").'),
          selection: SelectionRefSchema.optional().describe('Limit it to this saved selection (from ps_select).'),
          feather: z.number().min(0).max(1000).default(0).describe('Extra softening of the selection edge, pixels.'),
          opacity: z.number().min(0).max(100).optional(),
          blend: z.string().trim().min(3).max(20).optional().describe('Blend mode, e.g. "luminosity" (tone only), "color", "soft light".'),
          curves: CurvesSchema.optional(),
          levels: LevelsSchema.optional(),
          hue_saturation: HueSaturationSchema.optional(),
          color_balance: ColorBalanceSchema.optional(),
          black_and_white: BlackAndWhiteSchema.optional(),
          selective_color: SelectiveColorSchema.optional(),
          gradient_map: GradientMapSchema.optional()
        })
        .refine((a) => KINDS.filter((k) => a[k] !== undefined).length === 1, { message: `Give exactly one of ${KINDS.join(', ')}.` }),
      annotations: { title: 'Photoshop adjustment layer', ...WRITE }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const name = checkLayerName(args.name);
        const kind = KINDS.find((k) => args[k] !== undefined) as Kind;
        const spec: Record<string, unknown> = { name, kind, settings: pluginSettings(kind, args[kind]) };
        if (args.selection) {
          spec.selection = args.selection;
          spec.feather = args.feather;
        }
        if (args.opacity !== undefined) spec.opacity = args.opacity;
        if (args.blend !== undefined) spec.blendMode = args.blend;
        const raw = (await ctx.ps.request('adjust', { documentID: info.document.id, layers: [spec], historyName: name }, { timeoutMs: ADJUST_TIMEOUT_MS })) as Record<string, unknown>;
        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const pair = await beforeAfter(ctx, info.document.id, ids, PAIR_EDGE);
        const text = infoText(after, `Added "${name}" (${kind.replace('_', ' ')}${args.selection ? `, masked by "${args.selection}"` : ''}) as layer ${ids.join(', ')}. ${SEE_BEFORE}`);
        return imageResult(pair, text, structuredInfo(after, { layerIDs: ids }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_dodge_burn',
    {
      title: 'Photoshop dodge and burn',
      description:
        'Lightens (dodge, amount > 0) or darkens (burn, amount < 0) parts of a Photoshop document Claude works on, each with its own ' +
        'curves layer "Claude – dodge …" / "Claude – burn …" masked by a soft ellipse or rectangle (area, fractions of the photo) ' +
        'or a saved selection. amount ±100 moves the midtones by up to 50 levels; feather (pixels) defaults to a fifth of the ' +
        'area\'s short side, for a falloff nobody sees. Each layer is in luminosity blend (tone only: a curve in normal blend also moves saturation), unless "blend" says otherwise. Fine-tune later with ps_set_layer opacity. Returns before / after. One history step.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        blend: z.string().trim().min(3).max(20).default('luminosity').describe('Blend mode of every layer made (default "luminosity"; "normal" gives the old behaviour).'),
        areas: z
          .array(
            z.strictObject({
              name: NameSchema.optional().describe('What it is ("face", "left rock").'),
              area: AreaSchema.optional(),
              shape: z.enum(['ellipse', 'rectangle']).default('ellipse'),
              selection: SelectionRefSchema.optional().describe('Instead of area: a saved selection.'),
              amount: z.number().min(-100).max(100).refine((v) => v !== 0, { message: 'amount cannot be 0.' }),
              feather: z.number().min(0).max(1000).optional().describe('Edge softness in pixels.')
            })
          )
          .min(1)
          .max(8)
      }),
      annotations: { title: 'Photoshop dodge and burn', ...WRITE }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const size = docSize(info);
        const specs = args.areas.map((a, i) => {
          if ((a.area === undefined) === (a.selection === undefined)) throw new LrError('INVALID_PARAMS', `Area ${i + 1}: give either area or selection.`);
          const label = a.name ?? (a.selection ? a.selection : `area ${i + 1}`);
          const spec: Record<string, unknown> = {
            name: `${a.amount > 0 ? 'dodge' : 'burn'} ${label}`,
            kind: 'curves',
            settings: { points: dodgeBurnCurve(a.amount), channel: 'composite' },
            blendMode: args.blend
          };
          if (a.area) {
            const bounds = toBounds(a.area, size);
            const feather = a.feather ?? Math.max(1, Math.round(Math.min(bounds.right - bounds.left, bounds.bottom - bounds.top) / 5));
            spec.shape = { kind: a.shape, bounds, feather };
          } else {
            spec.selection = a.selection;
            spec.feather = a.feather ?? 0;
          }
          return spec;
        });
        const raw = (await ctx.ps.request('adjust', { documentID: info.document.id, layers: specs, historyName: 'dodge and burn' }, { timeoutMs: ADJUST_TIMEOUT_MS })) as Record<string, unknown>;
        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const pair = await beforeAfter(ctx, info.document.id, ids, PAIR_EDGE);
        const made = specs.map((s, i) => `"${String(s.name)}" (layer ${ids[i] ?? '?'}, amount ${args.areas[i]?.amount})`).join(', ');
        return imageResult(pair, infoText(after, `Dodge and burn: ${made}. ${SEE_BEFORE}`), structuredInfo(after, { layerIDs: ids }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_remove',
    {
      title: 'Photoshop remove',
      description:
        'Removes something (a stray person, a kite line, a sign) from a Photoshop document Claude works on, on a new layer ' +
        '"Claude – remove …" at the bottom of the "Claude" group (the photo below is not painted on). The area is a saved ' +
        'selection, a polygon (points around it) or a rectangle (area), grown by expand pixels. method "content_aware" ' +
        '(default; local, about 2 s; good on sea, sky, sand, walls, poor next to people) or "remove" (Photoshop\'s Remove, ' +
        'about 15 s; better next to people; it follows the Remove Tool\'s Generative AI option, so on Auto or On it may send ' +
        'the area to Adobe\'s cloud and use credits: only when the user agreed). Results vary from run to run: check the zoom, ' +
        'delete the layer and try again if needed. Returns a zoom on the area, before / after. One history step.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        name: NameSchema.default('area').describe('What is removed ("person left", "buoy").'),
        selection: SelectionRefSchema.optional(),
        points: PointsSchema.optional(),
        area: AreaSchema.optional(),
        expand: z.number().int().min(0).max(200).default(12).describe('Grow the area by this many pixels so no edge of the object is left.'),
        method: z.enum(['content_aware', 'remove']).default('content_aware')
      }),
      annotations: { title: 'Photoshop remove', ...WRITE }
    },
    async (args) => {
      try {
        const given = [args.selection, args.points, args.area].filter((v) => v !== undefined).length;
        if (given !== 1) throw new LrError('INVALID_PARAMS', 'Give exactly one of selection, points or area.');
        const info = await claudesDoc(ctx, args.doc);
        const size = docSize(info);
        const name = `remove ${args.name.replace(/^remove\s+/i, '')}`;
        const payload: Record<string, unknown> = { documentID: info.document.id, name, method: args.method };
        if (args.selection) {
          payload.selection = args.selection;
          payload.expand = args.expand;
        } else if (args.points) {
          payload.shape = { kind: 'polygon', points: toPoints(args.points, size), expand: args.expand };
        } else if (args.area) {
          payload.shape = { kind: 'rectangle', bounds: toBounds(args.area, size), expand: args.expand };
        }
        const raw = (await ctx.ps.request('remove', payload, { timeoutMs: REMOVE_TIMEOUT_MS })) as Record<string, unknown>;
        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const bounds = raw.bounds as Bounds | undefined;
        const zoom = bounds ? zoomAround(bounds, size) : undefined;
        const pair = await beforeAfter(ctx, info.document.id, ids, ZOOM_EDGE, zoom);
        const how = args.method === 'remove' ? "Photoshop's Remove (may have used Adobe's cloud, per the Remove Tool's Generative AI option)" : 'Content-Aware Fill (local)';
        const lines = [
          `Removed "${args.name}" with ${how} on layer ${ids.join(', ')}, area ${boundsText(bounds, size)}. ${SEE_BEFORE} (zoom on the area)`,
          `(${typeof raw.ms === 'number' ? Math.round(raw.ms / 100) / 10 : '?'} s in Photoshop)`,
          infoText(after, '')
        ];
        return imageResult(pair, lines.join('\n'), structuredInfo(after, { layerIDs: ids, bounds, method: args.method }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_extend',
    {
      title: 'Photoshop extend the frame',
      description:
        'Makes a wider or taller version of a Photoshop document Claude works on, for a ratio like "4:5" or "9:16" without cutting ' +
        'the subject: a new document (merged copy; the source is not changed) whose canvas grows on one side or both, the new ' +
        'strips filled by Content-Aware Fill (local) on a layer "Claude – extend …". Works on sea, sky, sand, plain backgrounds; ' +
        `refused past ${Math.round(MAX_EXTEND_SHARE * 100)} % of invented frame (crop in Lightroom instead, or crop a little and extend the rest). ` +
        'The new document is not saved: ps_save it with a path. Returns source / extended side by side.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        ratio: z.string().trim().regex(/^\d{1,2}:\d{1,2}$/).describe('Width:height, e.g. "4:5", "9:16", "16:9", "1:1".'),
        side: z.enum(SIDES).default('both').describe('Where the new strips go: both sides (default), or one side.')
      }),
      annotations: { title: 'Photoshop extend the frame', ...WRITE }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const size = docSize(info);
        const plan = planExtend(size, args.ratio, args.side);
        if (plan.share > MAX_EXTEND_SHARE) {
          throw new LrError(
            'INVALID_PARAMS',
            `Reaching ${args.ratio} would invent ${pct(plan.share)} of the frame (limit ${Math.round(MAX_EXTEND_SHARE * 100)} %): ` +
              'crop toward that ratio in Lightroom first (set_crop), then extend what is left.'
          );
        }
        const base = String(info.document.name ?? 'photo').replace(/\.[^.]+$/, '');
        const [rw, rh] = args.ratio.split(':');
        const raw = (await ctx.ps.request(
          'extend',
          {
            documentID: info.document.id,
            name: `extend ${args.ratio}`,
            title: `${base} ${rw}x${rh}`,
            width: plan.width,
            height: plan.height,
            horizontal: plan.horizontal,
            vertical: plan.vertical,
            strips: plan.strips
          },
          { timeoutMs: EXTEND_TIMEOUT_MS }
        )) as Record<string, unknown>;
        const after = parseInfo(raw);
        const source = await render(ctx, info.document.id, { size: PAIR_EDGE });
        const result = await render(ctx, after.document.id, { size: PAIR_EDGE });
        const pair = (await buildPair(source, result, PAIR_EDGE)).data;
        const lines = [
          `Made doc ${after.document.id}, ${plan.width}×${plan.height} (${args.ratio}): ${pct(plan.share)} of the frame is new, ` +
            `filled by Content-Aware Fill on layer ${raw.layerID}. Left: the source (doc ${info.document.id}, unchanged); right: the extension. ` +
            'Look at the new strips for repeats or smears. Not saved yet: ps_save with a path in the bridge folder.',
          plan.share > 0.2 ? 'More than a fifth of the frame is invented: check it closely (ps_get_preview, or a zoom).' : '',
          infoText(after, '')
        ].filter(Boolean);
        return imageResult(pair, lines.join('\n'), structuredInfo(after, { sourceDocumentID: info.document.id, layerID: raw.layerID, share: plan.share }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_finish',
    {
      title: 'Photoshop finishing',
      description:
        'Finishing layers at the top of the "Claude" group of a Photoshop document Claude works on: sharpen (a stamp of everything ' +
        'below, sharpened: method "smart" = Smart Sharpen {amount %, radius px}, or "high_pass" = High Pass {radius px} in Soft ' +
        'Light at amount % opacity) and grain (a 50 % gray Overlay layer with monochrome noise, amount %). Each replaces the layer of ' +
        'the same kind; sharpening bakes what is below, so run it last and again after other changes. Output sharpening for a ' +
        'given size stays in Lightroom export. Returns a 1:1 zoom (the middle of the photo, or zoom), before / after.',
      inputSchema: z
        .strictObject({
          doc: DocIdSchema.optional(),
          sharpen: z
            .strictObject({
              method: z.enum(['smart', 'high_pass']).default('smart'),
              amount: z.number().min(1).max(500).optional().describe('Smart: strength in % (default 80). High pass: opacity in % (default 60).'),
              radius: z.number().min(0.1).max(64).optional().describe('Pixels (default 1 smart, 2 high pass).'),
              noise_reduction: z.number().min(0).max(100).default(0).describe('Smart only.')
            })
            .optional(),
          grain: z.strictObject({ amount: z.number().min(0.5).max(25).default(4).describe('Noise in % (3–6 is film-like).') }).optional(),
          zoom: AreaSchema.optional().describe('Where to look at 1:1 (default: the middle).')
        })
        .refine((a) => a.sharpen !== undefined || a.grain !== undefined, { message: 'Give sharpen, grain or both.' }),
      annotations: { title: 'Photoshop finishing', ...WRITE }
    },
    async (args) => {
      try {
        const info = await claudesDoc(ctx, args.doc);
        const size = docSize(info);
        const payload: Record<string, unknown> = { documentID: info.document.id };
        if (args.sharpen) {
          const smart = args.sharpen.method === 'smart';
          payload.sharpen = {
            method: args.sharpen.method,
            amount: args.sharpen.amount ?? (smart ? 80 : 60),
            radius: args.sharpen.radius ?? (smart ? 1 : 2),
            noiseReduction: args.sharpen.noise_reduction
          };
        }
        if (args.grain) payload.grain = { amount: args.grain.amount };
        const raw = (await ctx.ps.request('finish', payload, { timeoutMs: FINISH_TIMEOUT_MS })) as Record<string, unknown>;
        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const zoom = args.zoom ? toBounds(args.zoom, size) : centerSquare(size);
        const pair = await beforeAfter(ctx, info.document.id, ids, ZOOM_EDGE, zoom);
        const replaced = typeof raw.replaced === 'number' && raw.replaced > 0 ? ` (replaced ${raw.replaced} earlier finishing layer${raw.replaced > 1 ? 's' : ''})` : '';
        const made = [args.sharpen ? `sharpen (${args.sharpen.method})` : '', args.grain ? `grain ${args.grain.amount} %` : ''].filter(Boolean).join(' and ');
        const text = infoText(after, `Added ${made} as layer ${ids.join(', ')}${replaced}. ${SEE_BEFORE} (zoom ${boundsText(zoom, size)}, about 1:1)`);
        return imageResult(pair, text, structuredInfo(after, { layerIDs: ids, zoom }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
