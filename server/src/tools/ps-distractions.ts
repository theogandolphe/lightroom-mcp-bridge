/**
 * ps_find_distractions: Photoshop's own Find Distractions (Remove Tool > Find distractions > Wires and
 * cables) on a document Claude works on, then where it changed the photo, so every fill is judged at 1:1.
 *
 * - The plugin stamps the photo and the visible patches, plays Photoshop's wire removal on that stamp (it writes its
 *   fills on a new layer, `outputToNewLayer`), keeps that layer as "Claude – remove distractions (wires)" at the bottom
 *   of the "Claude" group and deletes the stamp: one history step, the photo and the user's layers never painted on
 *   (plugin-ps/commands/distractions.js; descriptor and probe in plugin-ps/descriptors.js).
 * - Photoshop does not say where it removed anything: the document is rendered with the new layer hidden and shown,
 *   and changedAreas (src/image/changes.ts) finds what differs. Areas that touch are merged into zones; the largest are
 *   shown before / after at 1:1, the whole frame with every zone boxed and numbered.
 * - Finishing layers (sharpen, grain) are stamps made before: they would hide the fills, so they are hidden in every
 *   render and the answer asks for ps_finish again.
 * - People (Find People in Background) is refused until it is confirmed: played by a script it waited in Photoshop for a
 *   click (2026-12-06), holding the plugin.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import sharp from 'sharp';
import * as z from 'zod';
import { changedAreas, type ChangedArea } from '../image/changes.js';
import { buildPair } from '../image/pair.js';
import type { Bounds } from '../image/selection.js';
import { LrError, toLrError } from '../lr/errors.js';
import { errorResult, textResult, WRITE } from './context.js';
import { DocIdSchema, infoText, parseInfo, structuredInfo, type Info, type PsContext } from './ps-documents.js';
import { boundsText, claudesDoc, docSize, newLayerIds, render } from './ps-pixels.js';

/** Wires on a 30 MP 16-bit document took 30 s (2026-12-06). */
const FIND_TIMEOUT_MS = 300_000;
/** Long edge of the two renders compared: thin, pale wires vanish at the default 800 px of changedAreas. */
const ANALYSIS_EDGE = 1600;
/** A zoom shows at most this many document pixels a side, at 1:1. */
export const ZOOM_EDGE = 900;
const MIN_ZOOM = 300;
/** Areas closer than this (fraction of the frame) are one zone: five parallel power lines are one place to judge. */
const MERGE_GAP = 0.01;
/** More of the frame changed than this: say to check that nothing that belongs was taken. */
const LARGE_SHARE_PCT = 3;

const KIND_WORDS = { wires: 'wires and cables', people: 'people in the background' } as const;
type Kind = keyof typeof KIND_WORDS;

const PEOPLE_REFUSED =
  "Find People in Background is not available through the bridge yet: played by a script on a test copy (2026-12-06) it waited in Photoshop's " +
  'Remove Tool for a click and held the plugin, and Select > People in Background is a prerelease command Photoshop 27.11 refuses. ' +
  'Nothing was changed. For people: ps_remove with method "remove" and points around each person (it follows the Remove Tool\'s ' +
  "Generative AI option, so it may use Adobe's cloud), or remove_distracting_people in Lightroom.";

/** A place to judge: changed areas that touch, merged. Fractions of the frame. */
export interface Zone {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Where to zoom when the zone is larger than a 1:1 crop: the center of its largest area (on the wire, not beside it). */
  fx: number;
  fy: number;
  sharePct: number;
  pixels: number;
  areas: number;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/** Merges changed areas whose boxes come within `gap` of each other; largest zone first. */
export function mergeAreas(areas: readonly ChangedArea[], gap = MERGE_GAP): Zone[] {
  type Cluster = { x0: number; y0: number; x1: number; y1: number; pixels: number; share: number; areas: number; focus: ChangedArea };
  let clusters: Cluster[] = areas.map((a) => ({ x0: a.x, y0: a.y, x1: a.x + a.w, y1: a.y + a.h, pixels: a.pixels, share: a.sharePct, areas: 1, focus: a }));
  const near = (p: Cluster, q: Cluster): boolean => p.x0 <= q.x1 + gap && q.x0 <= p.x1 + gap && p.y0 <= q.y1 + gap && q.y0 <= p.y1 + gap;
  let merged = true;
  while (merged) {
    merged = false;
    const out: Cluster[] = [];
    for (const c of clusters) {
      const host = out.find((o) => near(o, c));
      if (!host) {
        out.push({ ...c });
        continue;
      }
      merged = true;
      host.x0 = Math.min(host.x0, c.x0);
      host.y0 = Math.min(host.y0, c.y0);
      host.x1 = Math.max(host.x1, c.x1);
      host.y1 = Math.max(host.y1, c.y1);
      host.share += c.share;
      host.areas += c.areas;
      if (c.focus.pixels > host.focus.pixels) host.focus = c.focus;
      host.pixels += c.pixels;
    }
    clusters = out;
  }
  return clusters
    .sort((p, q) => q.pixels - p.pixels)
    .map((c) => ({
      x: round4(c.x0),
      y: round4(c.y0),
      w: round4(c.x1 - c.x0),
      h: round4(c.y1 - c.y0),
      fx: c.focus.cx,
      fy: c.focus.cy,
      sharePct: Math.round(c.share * 100) / 100,
      pixels: c.pixels,
      areas: c.areas
    }));
}

/**
 * The square to show at 1:1 for a zone (document pixels): the whole zone with a margin when it fits in ZOOM_EDGE,
 * else ZOOM_EDGE around its focus. Shifted (not shrunk) to stay inside the frame.
 */
export function zoomWindow(zone: Zone, size: { width: number; height: number }): { bounds: Bounds; whole: boolean } {
  const w = zone.w * size.width;
  const h = zone.h * size.height;
  const whole = Math.max(w, h) * 1.2 <= ZOOM_EDGE;
  const side = Math.round(Math.min(size.width, size.height, whole ? Math.max(MIN_ZOOM, Math.max(w, h) * 1.2) : ZOOM_EDGE));
  const cx = whole ? (zone.x + zone.w / 2) * size.width : zone.fx * size.width;
  const cy = whole ? (zone.y + zone.h / 2) * size.height : zone.fy * size.height;
  const left = Math.max(0, Math.min(size.width - side, Math.round(cx - side / 2)));
  const top = Math.max(0, Math.min(size.height - side, Math.round(cy - side / 2)));
  return { bounds: { left, top, right: left + side, bottom: top + side }, whole };
}

function finishingLayers(info: Info): number[] {
  return info.layers.filter((l) => l.claude && /^Claude\s*–\s*(sharpen|grain)\b/i.test(l.name)).map((l) => l.id);
}

/** "remove distractions (wires)", or "… 2" when the document already has one. */
export function distractionLayerName(info: Info, kind: Kind): string {
  const base = `remove distractions (${kind})`;
  const taken = new Set(info.layers.map((l) => l.name));
  if (!taken.has(`Claude – ${base}`)) return base;
  for (let i = 2; ; i++) if (!taken.has(`Claude – ${base} ${i}`)) return `${base} ${i}`;
}

/** The render with every zone boxed (white on black) and numbered; the zoomed ones in green. */
async function boxed(jpeg: Buffer, zones: readonly Zone[], zoomed: number): Promise<Buffer> {
  const meta = await sharp(jpeg).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  const font = Math.max(14, Math.round(Math.max(W, H) / 60));
  const parts = zones.map((z, i) => {
    const x = Math.max(0, Math.round(z.x * W) - 3);
    const y = Math.max(0, Math.round(z.y * H) - 3);
    const w = Math.max(6, Math.round(z.w * W) + 6);
    const h = Math.max(6, Math.round(z.h * H) + 6);
    const color = i < zoomed ? '#00ff66' : '#ffffff';
    const ty = y + h + font + 2 <= H ? y + h + font : Math.max(font, y - 4);
    return (
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-opacity="0.7" stroke-width="4"/>` +
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="${color}" stroke-width="2"/>` +
      `<text x="${x + 2}" y="${ty}" font-family="Arial" font-weight="bold" font-size="${font}" fill="${color}" stroke="#000" stroke-width="1">${i + 1}</text>`
    );
  });
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${parts.join('')}</svg>`);
  return sharp(jpeg).composite([{ input: svg }]).jpeg({ quality: 85 }).toBuffer();
}

function images(list: Buffer[], text: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [...list.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' })), { type: 'text', text }],
    structuredContent: structured
  };
}

function zoneText(zone: Zone, n: number, size: { width: number; height: number }, zoom?: { bounds: Bounds; whole: boolean }): string {
  const box: Bounds = {
    left: Math.round(zone.x * size.width),
    top: Math.round(zone.y * size.height),
    right: Math.round((zone.x + zone.w) * size.width),
    bottom: Math.round((zone.y + zone.h) * size.height)
  };
  const parts = zone.areas > 1 ? `, ${zone.areas} pieces` : '';
  const seen = zoom ? (zoom.whole ? ' — zoom: all of it at 1:1' : ` — zoom: its middle at 1:1 (${ZOOM_EDGE} px of ${Math.round(Math.max(box.right - box.left, box.bottom - box.top))})`) : '';
  return `${n}. ${boundsText(box, size)}: ${zone.sharePct < 0.01 ? '<0.01' : zone.sharePct} % of the frame${parts}${seen}`;
}

export function registerPsDistractionTools(server: McpServer, ctx: PsContext): void {
  server.registerTool(
    'ps_find_distractions',
    {
      title: 'Photoshop find distractions',
      description:
        "Runs Photoshop's own Find Distractions (Remove Tool) on a Photoshop document Claude works on: kind \"wires\" (default) finds " +
        'and removes wires and cables (power lines, a cable on a wall, a guy wire, an antenna) over the whole frame, on a new layer ' +
        '"Claude – remove distractions (wires)" at the bottom of the "Claude" group; one history step, the photo below never painted ' +
        'on. Photoshop does not say what it removed, so the tool compares the document before and after and returns: the frame ' +
        'with every changed area boxed and numbered, before / after at 1:1 of the largest few, and each area as fractions of the ' +
        'frame. Judge every fill (a ghost line, a smear, something that belonged taken away) and fix one place with ps_remove, or ' +
        'drop the layer with ps_delete_layer. Adobe AI: Photoshop says its wire removal does not use generative AI; anything that ' +
        "uses Adobe's cloud (Generative AI, Firefly credits) is said in the answer. Kind \"people\" (Find People in Background) is " +
        'refused for now (not confirmed by a script). About 30 s on 30 MP.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        kind: z.enum(['wires', 'people']).default('wires').describe('"wires" (wires and cables). "people" is not available yet.'),
        zooms: z.number().int().min(0).max(8).default(4).describe('How many of the largest changed areas to show before / after at 1:1.')
      }),
      annotations: { title: 'Photoshop find distractions', ...WRITE }
    },
    async (args) => {
      try {
        const started = Date.now();
        const info = await claudesDoc(ctx, args.doc);
        if (args.kind === 'people') throw new LrError('UNSUPPORTED', PEOPLE_REFUSED);
        const id = info.document.id;
        const size = docSize(info);
        const what = KIND_WORDS[args.kind];
        const hide = finishingLayers(info);
        const name = distractionLayerName(info, args.kind);

        let raw: Record<string, unknown>;
        try {
          raw = (await ctx.ps.request('find_distractions', { documentID: id, name, kind: args.kind }, { timeoutMs: FIND_TIMEOUT_MS })) as Record<string, unknown>;
        } catch (error) {
          const e = toLrError(error);
          if (e.code === 'UNKNOWN_COMMAND') {
            throw new LrError(
              'RELOAD_NEEDED',
              'The Photoshop plugin is older than the server and has no Find Distractions: reload it (UXP Developer Tool, Reload) or install the new .ccx, then call again. Nothing was changed.'
            );
          }
          if (e.code === 'NOT_FOUND' && /found no|couldn.?t find any/i.test(e.message)) {
            const text = `Photoshop found no ${what} in doc ${id}: nothing was changed (${e.message}).`;
            return textResult(text, { documentID: id, removed: false, kind: args.kind, summary: text });
          }
          throw e;
        }

        const after = parseInfo(raw);
        const ids = newLayerIds(raw);
        const beforeJpeg = await render(ctx, id, { size: ANALYSIS_EDGE, hide: [...hide, ...ids] });
        const afterJpeg = await render(ctx, id, { size: ANALYSIS_EDGE, hide });
        const changes = await changedAreas(beforeJpeg, afterJpeg, { edge: ANALYSIS_EDGE });
        const zones = mergeAreas(changes.areas);
        const shown = zones.slice(0, args.zooms);
        const zooms = shown.map((zone) => zoomWindow(zone, size));
        const pairs: Buffer[] = [];
        for (const zoom of zooms) {
          const side = zoom.bounds.right - zoom.bounds.left;
          const before = await render(ctx, id, { size: side, bounds: zoom.bounds, hide: [...hide, ...ids] });
          const now = await render(ctx, id, { size: side, bounds: zoom.bounds, hide });
          pairs.push((await buildPair(before, now, ZOOM_EDGE)).data);
        }
        const overview = await boxed(afterJpeg, zones, shown.length);

        const psSeconds = typeof raw.ms === 'number' ? Math.round(raw.ms / 1000) : undefined;
        const layer = `layer ${ids.join(', ') || '?'} "Claude – ${name}"`;
        const summary =
          `Removed ${what} with Photoshop's Find Distractions (Remove Tool) on ${layer} at the bottom of the "Claude" group, ` +
          `one history step${psSeconds !== undefined ? ` (${psSeconds} s in Photoshop)` : ''}. ` +
          "Generative AI: not used (Photoshop says its wire and cable removal \"does not use generative AI\").";
        const found =
          zones.length === 0
            ? 'No change shows between the renders before and after: the layer holds nothing visible at this size. Look with ps_get_preview, or delete the layer (ps_delete_layer).'
            : `What changed (renders before and after compared): ${changes.sharePct < 0.01 ? 'under 0.01' : changes.sharePct} % of the frame, in ${zones.length} place${zones.length === 1 ? '' : 's'}, largest first:`;
        const list = zones.map((zone, i) => zoneText(zone, i + 1, size, zooms[i]));
        const advice =
          zones.length === 0
            ? ''
            : 'Judge every fill at 1:1: a ghost or doubled line, a smear, a repeated texture, a seam, or something that belongs to the scene ' +
              '(a railing, a lamp, a mast, a rope someone holds) taken away. ps_remove (area or points) redoes one place on its own layer; ' +
              'ps_delete_layer takes this whole layer away.';
        const imagesLine =
          zones.length === 0
            ? 'Image: the result.'
            : `Image 1: the result with each place boxed and numbered${shown.length > 0 ? ` (green: zoomed); images 2–${shown.length + 1}: before (left) and after (right) of places 1–${shown.length}` : ''}.`;
        const notes = [
          hide.length > 0 ? 'Finishing layers were hidden in every render: they are stamps made before and still show the wires. Run ps_finish again with the same settings.' : '',
          changes.sharePct > LARGE_SHARE_PCT ? `More than ${LARGE_SHARE_PCT} % of the frame changed: check that only distractions went.` : ''
        ].filter(Boolean);
        const seconds = `(${((Date.now() - started) / 1000).toFixed(1)} s)`;
        const text = [summary, found, ...list, imagesLine, advice, ...notes, seconds, infoText(after, '')].filter(Boolean).join('\n');
        return images([overview, ...pairs], text, structuredInfo(after, {
          removed: true,
          kind: args.kind,
          layerIDs: ids,
          generativeAI: false,
          summary,
          changedSharePct: changes.sharePct,
          places: zones.map((zone, i) => ({ ...zone, zoom: zooms[i] ? { ...zooms[i].bounds, oneToOne: true, whole: zooms[i].whole } : undefined })),
          advice: [advice, ...notes].filter(Boolean),
          ms: Date.now() - started
        }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
