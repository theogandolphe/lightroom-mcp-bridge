import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { computeStats } from '../image/stats.js';
import { LrError } from '../lr/errors.js';
import { renderPreviews } from '../lr/render-cache.js';
import { buildSwatch, MAX_SWATCHES, readSwatches, sourceFromRgb, swatchText, type RawSwatch, type SourceColor } from '../params/point-color.js';
import { EditSession } from '../session.js';
import { photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, MAX_WRITE_PHOTOS, readSettings } from './develop.js';
import { PreviewSchema, withPreview } from './with-preview.js';

/** Side of the square sampled around a point, as a fraction of the preview. */
const SAMPLE_SIDE = 0.03;
const SAMPLE_PREVIEW_EDGE = 1024;

const Shift = z.number().min(-100).max(100);

export const ColorSchema = z.strictObject({
  at: z
    .strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
    .optional()
    .describe('Where to pick the color on the preview of the photo, as fractions {x, y} (one photo only).'),
  rgb: z
    .tuple([z.number().min(0).max(255), z.number().min(0).max(255), z.number().min(0).max(255)])
    .optional()
    .describe('The color itself as [R, G, B] 0–255, e.g. the mean color of a region measured by get_preview.'),
  hue_shift: Shift.optional().describe('Hue shift, −100…100.'),
  saturation: Shift.optional().describe('Saturation shift, −100…100 (−100 = that color turns grey).'),
  luminance: Shift.optional().describe('Luminance shift, −100…100.'),
  range: z.number().min(0).max(100).optional().describe('How far around the color the shift reaches, 0–100 (default 50).')
});

export type ColorInput = z.infer<typeof ColorSchema>;
export interface PickedColor {
  swatch: RawSwatch;
  source: SourceColor;
  /** "picked at (0.4, 0.3): R 97, G 65, B 84" */
  origin: string;
}

/** Each color is given by "at" or "rgb", with at least one shift; a picked color belongs to one photo. */
export function checkColors(colors: readonly ColorInput[], photoCount: number): void {
  for (const [index, color] of colors.entries()) {
    if ((color.at === undefined) === (color.rgb === undefined)) {
      throw new LrError('INVALID_PARAMS', `Color ${index + 1}: give either "at" (a point of the preview) or "rgb", not both and not neither.`);
    }
    if (color.hue_shift === undefined && color.saturation === undefined && color.luminance === undefined) {
      throw new LrError('INVALID_PARAMS', `Color ${index + 1}: give at least one of hue_shift, saturation, luminance.`);
    }
  }
  if (colors.some((color) => color.at !== undefined) && photoCount > 1) {
    throw new LrError('INVALID_PARAMS', 'A color picked with "at" belongs to one photo: give one id, or give the colors as "rgb" for a series.');
  }
}

/** Turns the colors into swatches; the "at" ones are measured on an exact render of photo `id`. */
export async function pickColors(ctx: ToolContext, session: EditSession, id: number | string, colors: readonly ColorInput[]): Promise<PickedColor[]> {
  let preview: Buffer | undefined;
  if (colors.some((color) => color.at !== undefined)) {
    const [file] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [id], {
      maxSize: SAMPLE_PREVIEW_EDGE,
      quality: 0.9,
      mode: 'render',
      timeoutMs: 30_000
    });
    if (!file?.data) throw new LrError('FILE_MISSING', `Cannot pick a color: ${file?.error ?? 'Lightroom produced no preview.'}`);
    preview = file.data;
    session.rememberBefore(file.id, file.data);
  }
  const picked: PickedColor[] = [];
  for (const color of colors) {
    let rgb: [number, number, number];
    let origin: string;
    if (color.at && preview) {
      const half = SAMPLE_SIDE / 2;
      const stats = await computeStats(preview, {
        x: Math.max(0, color.at.x - half),
        y: Math.max(0, color.at.y - half),
        w: SAMPLE_SIDE,
        h: SAMPLE_SIDE
      });
      rgb = [stats.meanRgb.r, stats.meanRgb.g, stats.meanRgb.b];
      origin = `picked at (${color.at.x}, ${color.at.y}): R ${rgb[0]}, G ${rgb[1]}, B ${rgb[2]}`;
    } else {
      rgb = color.rgb as [number, number, number];
      origin = `R ${rgb[0]}, G ${rgb[1]}, B ${rgb[2]}`;
    }
    const source = sourceFromRgb(rgb[0], rgb[1], rgb[2]);
    if (source.saturation < 4) {
      throw new LrError('INVALID_PARAMS', `The color ${origin} is almost grey: point color needs a color. Pick a more saturated spot.`);
    }
    picked.push({
      swatch: buildSwatch(source, { hueShift: color.hue_shift, satShift: color.saturation, lumShift: color.luminance, range: color.range }),
      source,
      origin
    });
  }
  return picked;
}

export function registerPointColorTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'set_point_color',
    {
      title: 'Point color',
      description:
        'Shifts one precise color of the whole photo (Color Mixer > Point Color) without touching its neighbours: ' +
        'calm one orange that is too loud on skin while the sunset keeps its own, deepen only the sea, turn a distracting sign grey. ' +
        'Each color is picked on the preview ("at": {x, y}, one photo) or given as RGB, then shifted in hue, saturation and luminance; ' +
        `"range" widens or narrows the reach. A photo holds up to ${MAX_SWATCHES} swatches. ` +
        'mode "add" (default) keeps the existing swatches, "replace" starts over, "clear" removes them all. ' +
        'The color mixer bands (set_develop_settings "Orange saturation"…) stay the tool for a whole color family; ' +
        'for a color inside one area only, use a mask. Check the result with get_preview: the picked color is read on the finished ' +
        'image, so a strong look can make it land a little off (raise "range" or pick again). ' +
        `Picking a color renders the photo (an "Export" line in its history). ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_WRITE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        colors: z.array(ColorSchema).max(MAX_SWATCHES).default([]).describe('The colors to shift (not needed for mode "clear").'),
        mode: z.enum(['add', 'replace', 'clear']).default('add'),
        dry_run: z.boolean().default(false).describe('Only report what would be written; nothing is changed.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Point color', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        if (args.mode === 'clear') {
          if (args.colors.length > 0) throw new LrError('INVALID_PARAMS', 'mode "clear" removes every swatch: leave "colors" out.');
        } else if (args.colors.length === 0) {
          throw new LrError('INVALID_PARAMS', 'Give at least one color in "colors" (or mode "clear" to remove the swatches).');
        }
        checkColors(args.colors, args.ids.length);

        const fresh = await pickColors(ctx, session, args.ids[0] as number | string, args.colors);

        const current = await readSettings(ctx, args.ids, ['PointColors']);
        const items = current.map((row) => {
          const existing = args.mode === 'add' ? readSwatches(row.settings.PointColors) : [];
          return { id: row.id, existing: readSwatches(row.settings.PointColors).length, swatches: [...existing, ...fresh.map((f) => f.swatch)] };
        });
        const tooMany = items.find((item) => item.swatches.length > MAX_SWATCHES);
        if (tooMany) {
          throw new LrError(
            'INVALID_PARAMS',
            `#${tooMany.id} would hold ${tooMany.swatches.length} swatches (at most ${MAX_SWATCHES}): use mode "replace", or fewer colors.`
          );
        }
        const what = args.mode === 'clear' ? 'point color cleared' : `point color ${fresh.map((f) => swatchText(f.swatch).split(' (')[0]).join(', ')}`;
        const historyName = `Claude – ${what}`.slice(0, 120);
        const swatchLines = fresh.map((f, index) => `  ${index + 1}. ${f.origin} → ${swatchText(f.swatch)}`);

        if (args.dry_run) {
          return textResult(
            [
              `Dry run: nothing was written. ${items.length} photo(s) would change (history step "${historyName}").`,
              ...swatchLines,
              ...items.map((item) => `  #${item.id}: ${item.existing} swatch(es) now → ${item.swatches.length}`)
            ].join('\n'),
            { dryRun: true, historyName, swatches: fresh.map((f) => f.swatch) }
          );
        }

        const { data, snapshotName } = await applyRawSettings(
          ctx,
          session,
          items.map((item) => ({ id: item.id, settings: { PointColors: item.swatches } })),
          historyName
        );
        const lines = [
          args.mode === 'clear'
            ? `Point color swatches removed on ${data.photos.length} photo(s) — history step "${data.historyName ?? historyName}".`
            : `${fresh.length} point color swatch(es) ${args.mode === 'replace' ? 'set' : 'added'} on ${data.photos.length} photo(s) — history step "${data.historyName ?? historyName}".`,
          ...swatchLines
        ];
        let failed = 0;
        data.photos.forEach((row, index) => {
          const stored = readSwatches(row.applied.PointColors).length;
          const wanted = items[index]?.swatches.length ?? 0;
          if (stored !== wanted) failed += 1;
          lines.push(`${photoLine(row)}\n  Point color: ${stored} swatch(es)${stored !== wanted ? `  (expected ${wanted}: Lightroom kept another list)` : ''}`);
        });
        if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
        lines.push('Check the result with get_preview (regions on the color help). Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), {
          historyName: data.historyName ?? historyName,
          mode: args.mode,
          failed,
          swatches: fresh.map((f) => ({ source: f.source, swatch: f.swatch })),
          photos: data.photos.map((row) => ({ id: row.id, swatches: readSwatches(row.applied.PointColors).length }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
