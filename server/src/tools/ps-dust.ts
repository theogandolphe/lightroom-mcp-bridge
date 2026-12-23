/**
 * ps_remove_dust: finds sensor dust in a Photoshop document Claude works on and removes all of it in one Content-Aware
 * Fill, the way the hero round trip did it by hand.
 *
 * - The document is rendered at full size in tiles (the plugin's limit is 4096 px a side; Photoshop's own reduced
 *   renders can come back with blank parts) and reduced here to the scale the finder was calibrated at, about half
 *   size for a 33 MP photo. Finishing layers (sharpen, grain) are hidden for the search: they are stamps and noise.
 * - Every spot becomes an ellipse twice its size (at least 45 finder pixels); all ellipses make one selection and one
 *   fill, so no fill copies a spot into another (src/image/dust.ts says what counts as dust).
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import sharp from 'sharp';
import * as z from 'zod';
import type { DustOptions } from '../image/dust.js';
import {
  circled,
  densestWindow,
  DUST_SENSITIVITY,
  dustScale,
  type DustTile,
  type FoundSpot,
  localContrast,
  noneRejected,
  planDustTiles,
  type Rejected,
  sortSpots,
  spotEllipse,
  spotsOfTile
} from '../image/dust-search.js';
import { buildPair } from '../image/pair.js';
import { LrError } from '../lr/errors.js';
import { errorResult, WRITE } from './context.js';
import { DocIdSchema, infoText, parseInfo, structuredInfo, type Info, type PsContext } from './ps-documents.js';
import { AreaSchema, boundsText, claudesDoc, docSize, newLayerIds, render, toBounds } from './ps-pixels.js';

/** More spots than this is not dust: the tool marks them and changes nothing. */
export const MAX_SPOTS = 300;
const OVERVIEW_EDGE = 1600;
const ZOOM_EDGE = 900;
const REMOVE_TIMEOUT_MS = 180_000;

/** Renders the tiles, reduces them to the finder's scale and returns every spot once, in document pixels. */
async function search(
  ctx: PsContext,
  documentID: number,
  tiles: DustTile[],
  scale: number,
  hide: number[],
  options: Partial<DustOptions>
): Promise<{ spots: FoundSpot[]; rejected: Rejected }> {
  const spots: FoundSpot[] = [];
  const rejected = noneRejected();
  for (const tile of tiles) {
    const rw = tile.region.right - tile.region.left;
    const rh = tile.region.bottom - tile.region.top;
    // Full size (Photoshop's exact half or quarter renders can have blank parts), reduced here.
    const jpeg = await render(ctx, documentID, { size: Math.max(rw, rh), bounds: tile.region, hide });
    const tw = Math.max(1, Math.round(rw / scale));
    const th = Math.max(1, Math.round(rh / scale));
    const { data, info } = await sharp(jpeg).resize(tw, th, { fit: 'fill' }).greyscale().raw().toBuffer({ resolveWithObject: true });
    const grey = new Float32Array(info.width * info.height);
    for (let i = 0; i < grey.length; i++) grey[i] = data[i * info.channels] as number;
    spots.push(...spotsOfTile(grey, info.width, info.height, tile, options, rejected));
  }
  return { spots: sortSpots(spots), rejected };
}

function finishingLayers(info: Info): number[] {
  return info.layers.filter((l) => l.claude && /^Claude\s*–\s*(sharpen|grain)\b/i.test(l.name)).map((l) => l.id);
}

/** "remove dust", or "remove dust 2"… when the document already has one. */
function layerName(info: Info): string {
  const taken = new Set(info.layers.map((l) => l.name));
  if (!taken.has('Claude – remove dust')) return 'remove dust';
  for (let i = 2; ; i++) if (!taken.has(`Claude – remove dust ${i}`)) return `remove dust ${i}`;
}

function images(list: Buffer[], text: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [...list.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' })), { type: 'text', text }],
    structuredContent: structured
  };
}

export function registerPsDustTools(server: McpServer, ctx: PsContext): void {
  server.registerTool(
    'ps_remove_dust',
    {
      title: 'Photoshop remove sensor dust',
      description:
        'Finds sensor dust in a Photoshop document Claude works on (soft, faint dark spots, 2 to 14 levels, on sky, flat sea, ' +
        'haze, walls; the corners the vignette darkens) and removes all of it in one Content-Aware Fill (local) on a layer ' +
        '"Claude – remove dust" at the bottom of the "Claude" group: one history step. The whole frame (or area) is searched at ' +
        'about half size; texture (sea, trees, faces), lines, crowds of spots (spray) and deep objects (a bird, a buoy) are left ' +
        'alone. dry_run: true circles what it found and changes nothing: run it first and look at the circles. Returns the photo ' +
        'with the spots circled and a local-contrast zoom where they are densest (before / after when removed). A sharpening ' +
        'layer above still shows the dust: run ps_finish again afterwards.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        area: AreaSchema.optional().describe('Search only here (fractions of the photo), e.g. the sky; default the whole frame.'),
        sensitivity: z.enum(['normal', 'high']).default('normal').describe('"high" finds fainter spots and spots on rougher areas (haze over hills); check its circles.'),
        dry_run: z.boolean().default(false).describe('Find and circle the spots, change nothing.')
      }),
      annotations: { title: 'Photoshop remove sensor dust', ...WRITE }
    },
    async (args) => {
      try {
        const started = Date.now();
        const info = await claudesDoc(ctx, args.doc);
        const id = info.document.id;
        const size = docSize(info);
        const scale = dustScale(size);
        const area = args.area ? toBounds(args.area, size) : { left: 0, top: 0, right: size.width, bottom: size.height };
        const hide = finishingLayers(info);
        const tiles = planDustTiles(area, size, scale);
        const { spots, rejected } = await search(ctx, id, tiles, scale, hide, DUST_SENSITIVITY[args.sensitivity]);
        const ellipses = spots.map((s) => spotEllipse(s, size, scale));
        const k = OVERVIEW_EDGE / Math.max(size.width, size.height);
        const window = densestWindow(spots, size, Math.max(1200, Math.round(Math.min(size.width, size.height) / 3.5)));
        const kw = ZOOM_EDGE / (window.right - window.left);
        const where = `${spots.length} spot${spots.length === 1 ? '' : 's'}`;
        const left = `Left alone (not dust): ${rejected.texture ?? 0} on texture, ${rejected.dark ?? 0} on dark areas, ${rejected.crowd ?? 0} in crowds, ${rejected.deep ?? 0} too deep, ${rejected.shape ?? 0} not round.`;
        const searched = `${args.sensitivity} sensitivity, ${tiles.length} tile${tiles.length === 1 ? '' : 's'} at 1/${scale.toFixed(1)}${args.area ? `, area ${boundsText(area, size)}` : ''}`;
        const structuredSpots = spots.map((s) => ({ x: +(s.x / size.width).toFixed(4), y: +(s.y / size.height).toFixed(4), d: s.d, depth: s.depth }));
        const hidden = hide.length > 0 ? ' Finishing layers were hidden for the search.' : '';

        const dry = args.dry_run || spots.length === 0 || spots.length > MAX_SPOTS;
        if (dry) {
          const overview = await circled(await render(ctx, id, { size: OVERVIEW_EDGE, hide }), ellipses, { left: 0, top: 0 }, k);
          const list = [overview];
          if (spots.length > 0) list.push(await circled(await localContrast(await render(ctx, id, { size: ZOOM_EDGE, hide, bounds: window })), ellipses, window, kw));
          const head =
            spots.length === 0
              ? `No dust found in doc ${id} (${searched}). Nothing was changed.`
              : spots.length > MAX_SPOTS
                ? `Found ${where} in doc ${id} (${searched}): more than ${MAX_SPOTS} is texture or a very dusty sensor, not something to fill blind. ` +
                  'Nothing was changed. Search an area (the sky), or heal the worst spots in Lightroom first (remove_spots).'
                : `Found ${where} in doc ${id} (${searched}). Nothing was changed (dry run). If the circles sit on dust, call again without dry_run.`;
          const lines = [
            head + hidden,
            spots.length > 0 ? `Image 1: the photo with each spot circled; image 2: local contrast (grey) where they are densest, ${boundsText(window, size)}.` : 'Image: the photo.',
            left,
            `(${((Date.now() - started) / 1000).toFixed(1)} s)`
          ];
          return images(list, lines.join('\n'), { documentID: id, removed: false, found: spots.length, spots: structuredSpots, rejected, tiles: tiles.length, scale });
        }

        const name = layerName(info);
        let raw: Record<string, unknown>;
        try {
          raw = (await ctx.ps.request(
            'remove',
            { documentID: id, name, method: 'content_aware', shape: { kind: 'ellipses', ellipses, expand: Math.round(5 * scale) } },
            { timeoutMs: REMOVE_TIMEOUT_MS }
          )) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof Error && /selection kind: ellipses/.test(error.message)) {
            throw new LrError('RELOAD_NEEDED', 'The Photoshop plugin is older than the server and cannot select many spots at once: reload it (UXP Developer Tool, Reload) or install the new .ccx, then call again. Nothing was changed.');
          }
          throw error;
        }
        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const overview = await circled(await render(ctx, id, { size: OVERVIEW_EDGE, hide }), ellipses, { left: 0, top: 0 }, k);
        const before = await localContrast(await render(ctx, id, { size: ZOOM_EDGE, hide: [...hide, ...ids], bounds: window }));
        const now = await localContrast(await render(ctx, id, { size: ZOOM_EDGE, hide, bounds: window }));
        const pair = (await buildPair(before, now, ZOOM_EDGE)).data;
        const sharpenAbove = hide.length > 0;
        const lines = [
          `Removed ${where} from doc ${id} with one Content-Aware Fill (local) on layer ${ids.join(', ')} "Claude – ${name}", one history step (${searched}).`,
          `Image 1: the result with the spots circled${sharpenAbove ? ' (finishing layers hidden)' : ''}; image 2: local contrast (grey), left before, right after, ${boundsText(window, size)}.`,
          sharpenAbove ? 'The finishing layers above are stamps made before: they still show the dust. Run ps_finish again with the same settings.' : '',
          'Check the zoom for a smear where a spot sat on an edge; ps_delete_layer takes the layer away.',
          left,
          `(${((Date.now() - started) / 1000).toFixed(1)} s)`,
          infoText(after, '')
        ].filter(Boolean);
        return images([overview, pair], lines.join('\n'), structuredInfo(after, { removed: true, layerIDs: ids, found: spots.length, spots: structuredSpots, rejected, tiles: tiles.length, scale }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
