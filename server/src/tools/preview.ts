import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { buildContactSheet, layoutFor } from '../image/contact-sheet.js';
import { fitJpeg } from '../image/fit.js';
import { drawOverlays, GUIDE_KINDS, GUIDES_LEGEND, guidesSvg } from '../image/guides.js';
import { masksLegend, masksSvg, type OverlayMask } from '../image/mask-overlay.js';
import { computeStats, crossRegionChecks, statsChecks, statsText, type ImageStats, type Region } from '../image/stats.js';
import { ZOOM_MAX_EDGE, zoomCrops } from '../image/zoom.js';
import { computeGamut, gamutCheck, gamutOverlay, gamutText } from '../image/gamut.js';

/** Long edge of the 16-bit ProPhoto render for gamut figures (enough for shares and a map on the preview). */
const GAMUT_EDGE = 1600;
import { LrError, toLrError } from '../lr/errors.js';
import { exportPreviews, type PreviewFile } from '../lr/previews.js';
import { keptText, renderPreviews } from '../lr/render-cache.js';
import { listPhotos, PhotoFilterShape, PhotoIdSchema } from './catalog.js';
import { errorResult, READ_ONLY, type ToolContext } from './context.js';
import { componentPosition, readMasks } from './masks.js';

const PREVIEW_TIMEOUT_MS = 30_000;
/** A full-size render for zoom crops: about 3 s on a 33 MP raw, longer on a busy Lightroom. */
const ZOOM_TIMEOUT_MS = 90_000;
const MAX_ZOOMS = 4;
const SHEET_TIMEOUT_MS = 45_000;
export const MAX_SHEET_PHOTOS = 24;

export function describe(file: PreviewFile): string {
  let text = `#${file.id}  ${file.fileName ?? '?'}`;
  if (file.virtualCopy) text += file.copyName ? `  virtual copy "${file.copyName}"` : '  virtual copy';
  else if (file.copyName) text += `  "${file.copyName}"`;
  return text;
}

/** Thin outlines of the measured rectangles. */
export function regionsSvg(width: number, height: number, regions: readonly RegionArg[]): string {
  const rects = regions
    .map((r) => {
      const x = Math.round(r.x * width);
      const y = Math.round(r.y * height);
      const w = Math.round(Math.min(1 - r.x, r.w) * width);
      const h = Math.round(Math.min(1 - r.y, r.h) * height);
      return (
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-opacity="0.6" stroke-width="4"/>` +
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#fff" stroke-width="2"/>`
      );
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${rects}</svg>`;
}

export function imageResult(data: Buffer, text: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [
      { type: 'image', data: data.toString('base64'), mimeType: 'image/jpeg' },
      { type: 'text', text }
    ],
    structuredContent: structured
  };
}

/** A rectangle of the preview to measure, as fractions (origin top left). */
export const RegionSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .optional()
    .describe(
      'What it is ("face", "sky", "wall"), repeated in the result. A name with sky, sea or water, face or skin, glitter or spray, ' +
        'wall or white also checks that area against its target (sky hue and saturation, sea hue and saturation, skin hue, saturation and clipping, ' +
        'glitter brightness, cream walls). A "face" (or cheek, forehead) measured with a "neck", "arm", "hand" or "shoulder" of the same person ' +
        'is also checked against it.'
    ),
  x: z.number().min(0).max(1).describe('Left edge, 0–1.'),
  y: z.number().min(0).max(1).describe('Top edge, 0–1.'),
  w: z.number().min(0.01).max(1).describe('Width, 0–1.'),
  h: z.number().min(0.01).max(1).describe('Height, 0–1.')
});
export type RegionArg = z.infer<typeof RegionSchema>;

export function regionTitle(region: RegionArg, index: number): string {
  const f = (v: number): string => String(Math.round(v * 100) / 100);
  return `Region ${index + 1}${region.name ? ` "${region.name}"` : ''} (x ${f(region.x)}–${f(Math.min(1, region.x + region.w))}, y ${f(region.y)}–${f(Math.min(1, region.y + region.h))})`;
}

/** Stats text of each region: brightness, color, saturation — what tells whether a face, a sky or a wall is right. */
export async function regionStats(image: Buffer, regions: readonly RegionArg[]): Promise<{ lines: string[]; structured: unknown[] }> {
  const lines: string[] = [];
  const structured: unknown[] = [];
  const measured: Array<{ name?: string | undefined; stats: ImageStats }> = [];
  for (const region of regions) measured.push({ name: region.name, stats: await computeStats(image, region as Region) });
  // Regions are also judged against each other and against the whole frame: a face against the same person's neck
  // or arm, the water against a warm sky, a blue sky that is dark in a sunlit frame.
  const cross = crossRegionChecks(measured, measured.length > 0 ? await computeStats(image) : undefined);
  for (const [index, region] of regions.entries()) {
    const stats = (measured[index] as { stats: ImageStats }).stats;
    const { luminance: l, meanRgb: m } = stats;
    const checks = [...statsChecks(stats, region.name ?? ''), ...(cross[index] ?? [])];
    lines.push(
      `${regionTitle(region, index)}: luminance mean ${l.mean} (5–95 %: ${l.p5}–${l.p95}); ` +
        `mean color R ${m.r}, G ${m.g}, B ${m.b} (hue ${stats.meanHue.hue}°, saturation ${stats.meanHue.saturationPct} %); ` +
        `saturation mean ${stats.saturation.mean} %, 95 % under ${stats.saturation.p95} %; ` +
        `clipped white ${stats.clipping.highlightsPct} %, channel ${stats.clipping.channelPct} %.` +
        checks.map((check) => ` Check: ${check}`).join('')
    );
    // The checks go in the structured result too: the Claude app shows only that part.
    structured.push({ ...region, stats, checks });
  }
  return { lines, structured };
}

/** Arguments of get_preview, defaults applied (also built by edit_photo for its closing render). */
export const PreviewArgsSchema = z.strictObject({
  id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
  size: z.number().int().min(256).max(2560).default(1600).describe('Long edge in pixels.'),
  stats: z.boolean().default(false).describe('Also return histogram, clipping and color-cast figures.'),
  fast: z
    .boolean()
    .default(false)
    .describe("Use Lightroom's stored preview instead of rendering: faster, but it may not show the latest edits."),
  guides: z
    .array(z.enum(GUIDE_KINDS))
    .max(3)
    .default([])
    .describe(
      'Lines drawn over the image to judge and plan the composition: "thirds" (rule of thirds), "golden" (golden ratio), ' +
        '"grid" (tenths, to read the position of a subject or a horizon for set_crop). Stats are measured without them.'
    ),
  masks: z
    .boolean()
    .default(false)
    .describe('Draw the outlines of the gradient masks and the pins of the AI masks, numbered as in list_masks.'),
  regions: z
    .array(RegionSchema)
    .max(4)
    .default([])
    .describe('Rectangles to measure, as fractions of the preview: [{"name": "face", "x": 0.4, "y": 0.1, "w": 0.15, "h": 0.2}]. Outlined on the image.'),
  zoom: z
    .union([RegionSchema, z.array(RegionSchema).min(1).max(MAX_ZOOMS)])
    .optional()
    .describe(
      `One rectangle or up to ${MAX_ZOOMS}, as fractions of the preview, each returned at 1:1 from a full-size render ` +
        `(an area larger than ${ZOOM_MAX_EDGE} px is reduced, and its scale is given): {"name": "eye", "x": 0.45, "y": 0.2, "w": 0.06, "h": 0.05}. ` +
        'Outlined on the main image. Not with fast.'
    ),
  gamut: z
    .boolean()
    .default(false)
    .describe(
      'Measure the colors an sRGB export clips: a 16-bit ProPhoto render gives the share of pixels outside sRGB and ' +
        'outside Display P3, their colors and where they are, and marks them on the image (magenta, red). One more render.'
    ),
  fresh: z
    .boolean()
    .default(false)
    .describe(
      'Render again even if the server kept an exact render of this photo at this size (it keeps one until a change through the bridge; ' +
        'a change made by hand in Lightroom is not seen): use it after the user edited the photo in Lightroom.'
    )
});
export type PreviewArgs = z.infer<typeof PreviewArgsSchema>;

/** The render a get_preview call shows (cut from the kept render when there is one), with its figures. */
export async function previewResult(ctx: ToolContext, args: PreviewArgs): Promise<CallToolResult> {
  const started = Date.now();
  const zooms = args.zoom === undefined ? [] : Array.isArray(args.zoom) ? args.zoom : [args.zoom];
  if (zooms.length > 0 && args.fast) throw new LrError('INVALID_PARAMS', 'zoom needs a full-size render: call without fast.');
  const [file] = await renderPreviews(
    ctx.client,
    ctx.config.home,
    ctx.renders,
    [args.id],
    {
      maxSize: args.size,
      quality: zooms.length > 0 ? 0.92 : 0.85,
      mode: args.fast ? 'cache' : 'render',
      timeoutMs: zooms.length > 0 ? ZOOM_TIMEOUT_MS : PREVIEW_TIMEOUT_MS,
      full: zooms.length > 0
    },
    args.fresh
  );
  if (!file) throw new LrError('PROTOCOL', 'The Lightroom plugin returned no preview.');
  if (!file.data) throw new LrError('FILE_MISSING', `${describe(file)}: ${file.error ?? 'no preview available.'}`);

  // The first exact render of a photo this session has not changed yet is its "before" for compare_photos.
  if (file.source === 'render' && zooms.length === 0) ctx.session?.rememberBefore(file.id, file.data);

  // Lightroom's stored preview can be larger than asked (2560 px for a 1600 px request): never send more than the size asked.
  const image = await fitJpeg(file.data, { maxEdge: args.size });
  const lines = [
    `${describe(file)} — ${image.width} × ${image.height} px, ` +
      (file.source === 'cache' ? "Lightroom's stored preview" : file.kept ? keptText(file) : 'rendered with the current Develop settings') +
      '.'
  ];
  if (file.warning) lines.push(`Warning: ${file.warning}`);
  if (file.source === 'cache' && Math.max(image.width, image.height) < args.size / 2) {
    lines.push('Lightroom only had a small stored preview for this photo: call again without fast for a full-size render.');
  }
  const structured: Record<string, unknown> = {
    id: file.id,
    fileName: file.fileName,
    width: image.width,
    height: image.height,
    source: file.source,
    warning: file.warning,
    kept: file.kept === true,
    ...(file.kept ? { keptAgeMs: file.ageMs } : {}),
    elapsedMs: 0
  };
  if (args.stats) {
    const stats = await computeStats(file.data);
    lines.push(statsText(stats));
    structured.stats = stats;
    structured.checks = statsChecks(stats);
  }
  const overlays: string[] = [];
  if (args.regions.length > 0) {
    const measured = await regionStats(file.data, args.regions);
    lines.push(...measured.lines);
    structured.regions = measured.structured;
    overlays.push(regionsSvg(image.width, image.height, args.regions));
  }
  if (args.guides.length > 0) {
    overlays.push(guidesSvg(image.width, image.height, args.guides));
    lines.push(GUIDES_LEGEND);
    structured.guides = args.guides;
  }
  const crops: Buffer[] = [];
  if (zooms.length > 0) {
    const cut = await zoomCrops(file.data, zooms);
    lines.push(`Zoom from the full-size render (${cut.width} × ${cut.height} px), one image per rectangle after this one:`);
    cut.crops.forEach((crop, i) => {
      const zone = zooms[i] as RegionArg;
      lines.push(
        `  ${regionTitle(zone, i).replace('Region', 'Zoom')}: ${crop.sourceWidth} × ${crop.sourceHeight} photo pixels from (${crop.left}, ${crop.top}), ` +
          (crop.scale === 1 ? 'at 1:1 (100 %).' : `reduced to ${Math.round(crop.scale * 100)} % (${crop.width} × ${crop.height}): pick a smaller rectangle for 1:1.`)
      );
      crops.push(crop.data);
    });
    structured.zoom = { width: cut.width, height: cut.height, crops: cut.crops.map(({ data: _data, ...rest }) => rest) };
    overlays.push(regionsSvg(image.width, image.height, zooms.map((z, i) => ({ ...z, name: z.name ? `zoom ${i + 1} ${z.name}` : `zoom ${i + 1}` }))));
  }
  if (args.masks) {
    try {
      const [photo] = await readMasks(ctx, [args.id]);
      if (!photo) throw new LrError('NOT_FOUND', 'the photo has no mask data.');
      const masks: OverlayMask[] = photo.masks.map((m) => ({
        number: m.number,
        name: m.name,
        components: m.components.map((c) => ({ kind: c.kind, inverted: c.inverted, ...componentPosition(photo.frame, c) }))
      }));
      overlays.push(masksSvg(image.width, image.height, masks));
      lines.push(masksLegend(masks));
      structured.masks = masks.length;
    } catch (error) {
      lines.push(`Mask outlines not drawn: ${toLrError(error).message}`);
    }
  }
  let base = image.data;
  if (args.gamut) {
    const [tif] = await renderPreviews(
      ctx.client,
      ctx.config.home,
      ctx.renders,
      [args.id],
      {
        maxSize: Math.min(GAMUT_EDGE, Math.max(image.width, image.height)),
        quality: 1,
        mode: 'render',
        timeoutMs: PREVIEW_TIMEOUT_MS,
        format: 'tiff16'
      },
      args.fresh
    );
    if (tif?.data) {
      const gamut = await computeGamut(tif.data);
      lines.push(gamutText(gamut) + (tif.kept ? ` (measured on ${keptText(tif)})` : ''));
      const { map: _map, ...figures } = gamut;
      structured.gamut = { ...figures, check: gamutCheck(gamut) };
      if (gamut.outsideSrgbPct >= 0.1) base = await gamutOverlay(base, gamut);
    } else {
      lines.push(`Gamut not measured: ${tif?.error ?? 'Lightroom produced no TIFF render.'}`);
    }
  }
  const jpeg = await drawOverlays(base, overlays);
  structured.elapsedMs = Date.now() - started;
  const result = imageResult(jpeg, lines.join('\n'), structured);
  if (crops.length > 0) {
    result.content.splice(1, 0, ...crops.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' })));
  }
  return result;
}

export function registerPreviewTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'get_preview',
    {
      title: 'Photo preview',
      description:
        'Returns a JPEG of one photo as Lightroom renders it with its current Develop settings, so you can see the result of an edit. ' +
        'With stats: luminance histogram, clipped shadows and highlights, mean color, saturation and the main color families, ' +
        'the warmth of highlights against shadows, and the warm/cool cast measured on near-neutral areas ' +
        '(use it to check exposure and to catch an image that turned too orange). ' +
        'With regions: the same figures for up to 4 rectangles of the image (a face, the sky, a white wall, the subject against its background), ' +
        'to answer "is the skin too orange", "is the subject brighter than what is around it". Takes a few seconds per photo. ' +
        'With guides: rule-of-thirds, golden-ratio or grid lines drawn over it, to judge a composition or read positions for set_crop. ' +
        'With masks: the outlines of linear and radial gradients and the pins of AI masks, to check where masks sit. ' +
        'With zoom: up to 4 rectangles cut at 1:1 (100 %) from one full-size render, returned as extra images, to judge ' +
        'sharpness, noise, halos, mask edges, dust and the fills of removals; the full render takes about 3 s on a 33 MP raw. ' +
        'With gamut: the share of colors outside sRGB and Display P3 (a saturated sunset can look fine in this sRGB preview ' +
        'and still clip in an export), marked on the image. ' +
        'The server keeps the last exact render of a photo at each size until a change through the bridge: asking again (other regions, guides, ' +
        'zooms) reuses it without a new render, and the answer says so; fresh: true renders again (after a change made by hand in Lightroom). ' +
        'Each render adds an "Export" line to the Develop history of the photo (settings are not changed).',
      inputSchema: PreviewArgsSchema,
      annotations: { title: 'Photo preview', ...READ_ONLY }
    },
    async (args) => {
      try {
        return await previewResult(ctx, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'get_contact_sheet',
    {
      title: 'Contact sheet',
      description:
        `Returns one image with up to ${MAX_SHEET_PHOTOS} numbered thumbnails, to compare photos or pick the best ones, ` +
        'plus the list number → photo id. Give photo ids, or a source and filters as in list_photos (default: the current selection). ' +
        'Thumbnails are rendered with the current Develop settings (about 1 s per photo); each render adds an "Export" line to the Develop history of the photo.',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_SHEET_PHOTOS).optional().describe('Photo ids, in the order to show them. When given, source and filters are ignored.'),
        ...PhotoFilterShape,
        limit: z.number().int().min(1).max(MAX_SHEET_PHOTOS).default(MAX_SHEET_PHOTOS),
        fast: z
          .boolean()
          .default(false)
          .describe("Use Lightroom's stored previews instead of rendering: faster, but they may not show the latest edits.")
      }),
      annotations: { title: 'Contact sheet', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        let ids: Array<number | string>;
        let total: number | undefined;
        if (args.ids) {
          ids = args.ids;
        } else {
          const { ids: _ids, fast: _fast, ...filters } = args;
          const list = await listPhotos(ctx, filters);
          ids = list.photos.map((photo) => photo.id);
          total = list.total;
          if (ids.length === 0) {
            return {
              content: [
                {
                  type: 'text',
                  text:
                    list.sourceTotal === 0 && list.source?.kind === 'selection'
                      ? 'No photo is selected in Lightroom: select photos, or give ids, a collection or a folder.'
                      : 'No photo matches: nothing to show.'
                }
              ]
            };
          }
        }

        const layout = layoutFor(ids.length);
        const files = await exportPreviews(ctx.client, ctx.config.home, ids, {
          maxSize: layout.cell,
          quality: 0.75,
          mode: args.fast ? 'cache' : 'render',
          timeoutMs: SHEET_TIMEOUT_MS
        });
        if (!files.some((file) => file.data)) {
          throw new LrError('FILE_MISSING', `Lightroom produced no preview: ${files[0]?.error ?? 'unknown reason'}`);
        }
        const sheet = await buildContactSheet(files.map((file, index) => ({ number: index + 1, image: file.data })));
        const image = await fitJpeg(sheet.data);

        const lines = [
          `Contact sheet: ${files.length} photo(s), ${sheet.columns} × ${sheet.rows}, numbered left to right, top to bottom` +
            (total !== undefined && total > files.length ? ` (photos ${(args.offset ?? 0) + 1}–${(args.offset ?? 0) + files.length} of ${total}; use offset for the others)` : '') +
            (args.fast ? " — Lightroom's stored previews, may not show the latest edits" : '') +
            '.'
        ];
        files.forEach((file, index) => {
          let line = `${index + 1}. ${describe(file)}`;
          if (!file.data) line += `  — no preview: ${file.error ?? 'unknown reason'}`;
          else if (file.warning) line += `  — ${file.warning}`;
          lines.push(line);
        });
        return imageResult(image.data, lines.join('\n'), {
          photos: files.map((file, index) => ({
            number: index + 1,
            id: file.id,
            fileName: file.fileName,
            source: file.source,
            error: file.error
          })),
          columns: sheet.columns,
          rows: sheet.rows,
          width: image.width,
          height: image.height,
          elapsedMs: Date.now() - started
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
