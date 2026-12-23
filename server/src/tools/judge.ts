import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { fitJpeg } from '../image/fit.js';
import { buildPair } from '../image/pair.js';
import { seriesReport, seriesWarmth } from '../image/series.js';
import { computeStats, pairChecks, regionPairChecks, statsChecks, type ImageStats } from '../image/stats.js';
import { LrError } from '../lr/errors.js';
import { exportPreviews, type PreviewFile } from '../lr/previews.js';
import { keptText, renderPreviews, type RenderedFile } from '../lr/render-cache.js';
import { listPhotos, parsePluginResult, PhotoFilterShape, PhotoIdSchema } from './catalog.js';
import { errorResult, READ_ONLY, type ToolContext } from './context.js';
import { describe, imageResult, MAX_SHEET_PHOTOS, regionStats, RegionSchema } from './preview.js';

const RENDER_TIMEOUT_MS = 45_000;
const SERIES_EDGE = 512;

const MasterSchema = z.looseObject({ photos: z.array(z.looseObject({ id: z.number(), masterId: z.number().optional(), virtualCopy: z.boolean().optional() })) });

const signed = (value: number, digits = 0): string => `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;

/** One line that says what moved between two images. */
export function deltaText(before: ImageStats, after: ImageStats): string {
  const parts = [
    `luminance mean ${before.luminance.mean} → ${after.luminance.mean} (${signed(after.luminance.mean - before.luminance.mean)})`,
    `5–95 % range ${before.luminance.p5}–${before.luminance.p95} → ${after.luminance.p5}–${after.luminance.p95}`,
    `saturation ${before.saturation.mean} % → ${after.saturation.mean} %`,
    `warmth ${signed(seriesWarmth(before), 1)} → ${signed(seriesWarmth(after), 1)}`,
    `highlights / shadows warmth ${signed(before.light.highlightsWarmth, 1)} / ${signed(before.light.shadowsWarmth, 1)} → ` +
      `${signed(after.light.highlightsWarmth, 1)} / ${signed(after.light.shadowsWarmth, 1)}`,
    `white clipped ${before.clipping.highlightsPct} % → ${after.clipping.highlightsPct} %`
  ];
  return `Change: ${parts.join('; ')}.`;
}

function need(file: PreviewFile | undefined, what: string): Buffer {
  if (!file?.data) throw new LrError('FILE_MISSING', `${what}: ${file?.error ?? 'Lightroom produced no preview.'}`);
  return file.data;
}

export function registerJudgeTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'compare_photos',
    {
      title: 'Before / after',
      description:
        'One image with two photos side by side (left = before, right = after) and what changed between them in figures ' +
        '(brightness, range, saturation, warmth, clipping), to judge an edit honestly; against the session start or the master it also checks ' +
        'what the edit took away (warmth at low sun, light in a low-key frame, softness, saturation that rose in dark tones or on a named sea or skin region). ' +
        '"against" says what the photo is compared with: ' +
        '"session_start" (default) = the photo as it was the first time get_preview rendered it in this session, before any change made here ' +
        "(so look at a photo before editing it); \"master\" = the original of a virtual copy, from Lightroom's stored preview (no render, " +
        'nothing added to the master\'s history; it may be a little out of date); or another photo id (a second version, a neighbour of the series), ' +
        'rendered exactly. With regions, the same rectangles are measured on both sides. ' +
        'Each exact render adds an "Export" line to the Develop history of the photo rendered.',
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('The photo to judge (shown on the right).'),
        against: z
          .union([z.literal('session_start'), z.literal('master'), PhotoIdSchema])
          .default('session_start')
          .describe('"session_start", "master", or the id of another photo (shown on the left).'),
        size: z.number().int().min(400).max(1600).default(1000).describe('Long edge of each half, in pixels.'),
        regions: z.array(RegionSchema).max(3).default([]).describe('Rectangles measured on both images (fractions, as in get_preview).'),
        fresh: z
          .boolean()
          .default(false)
          .describe('Render again even if the server kept an exact render (use it after a change made by hand in Lightroom).')
      }),
      annotations: { title: 'Before / after', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        const render = { maxSize: args.size, quality: 0.85, mode: 'render' as const, timeoutMs: RENDER_TIMEOUT_MS };
        let before: Buffer;
        let after: Buffer;
        let afterFile: RenderedFile | undefined;
        let beforeLabel: string;
        const notes: string[] = [];

        if (args.against === 'session_start' || args.against === 'master') {
          [afterFile] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [args.id], render, args.fresh);
          after = need(afterFile, `#${args.id}`);
          const kept = args.against === 'session_start' ? ctx.session?.before(afterFile?.id ?? args.id) : undefined;
          if (kept) {
            before = kept;
            beforeLabel = 'the same photo at the start of this session';
          } else {
            const raw = await ctx.client.request('get_photo_info', { ids: [args.id] }, { timeoutMs: 20_000 });
            const info = parsePluginResult(MasterSchema, raw, 'get_photo_info').photos[0];
            if (!info?.masterId) {
              throw new LrError(
                'NOT_FOUND',
                args.against === 'master'
                  ? `#${args.id} is not a virtual copy: there is no master to compare it with. Give another photo id in "against".`
                  : `No "before" image of #${args.id} in this session (it was not looked at with get_preview before being changed) and it is not a virtual copy. ` +
                    'Give another photo id in "against", or restore its "Claude – before" snapshot on a virtual copy and compare the two.'
              );
            }
            const [masterFile] = await exportPreviews(ctx.client, ctx.config.home, [info.masterId], { ...render, mode: 'cache' });
            before = need(masterFile, `Master #${info.masterId}`);
            beforeLabel = `its master #${info.masterId} (Lightroom's stored preview)`;
            if (args.against === 'session_start') {
              notes.push('No "before" image was kept for this photo in this session (look at a photo with get_preview before editing it): the master is shown instead.');
            }
            notes.push("The master's stored preview may not show its very latest settings, and it carries the master's own crop.");
          }
        } else {
          const files = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [args.against, args.id], render, args.fresh);
          before = need(files[0], `#${args.against}`);
          afterFile = files[1];
          after = need(afterFile, `#${args.id}`);
          beforeLabel = files[0] ? `${describe(files[0])}${files[0].kept ? `, ${keptText(files[0])}` : ''}` : `#${args.against}`;
        }

        const pair = await buildPair(before, after, args.size);
        const image = await fitJpeg(pair.data);
        const statsBefore = await computeStats(before);
        const statsAfter = await computeStats(after);
        // Before and after of one photo: also what the edit took away (warmth at low sun, light in a low-key frame, softness).
        const samePhoto = args.against === 'session_start' || args.against === 'master';
        const changeChecks = samePhoto ? pairChecks(statsBefore, statsAfter) : [];
        const lines = [
          `Left: ${beforeLabel}. Right: ${afterFile ? describe(afterFile) : `#${args.id}`}, ` +
            (afterFile?.kept ? `${keptText(afterFile)}.` : 'rendered with the current Develop settings.'),
          ...notes,
          deltaText(statsBefore, statsAfter),
          ...statsChecks(statsAfter).map((check) => `After — Check: ${check}`),
          ...changeChecks.map((check) => `Change — Check: ${check}`)
        ];
        const structured: Record<string, unknown> = {
          id: afterFile?.id ?? args.id,
          against: args.against,
          before: statsBefore,
          after: statsAfter,
          checks: { before: statsChecks(statsBefore), after: statsChecks(statsAfter), change: changeChecks },
          kept: afterFile?.kept === true,
          width: image.width,
          height: image.height
        };
        if (args.regions.length > 0) {
          const left = await regionStats(before, args.regions);
          const right = await regionStats(after, args.regions);
          const change = args.regions.map((region, index) =>
            samePhoto
              ? regionPairChecks(region.name, (left.structured[index] as { stats: ImageStats }).stats, (right.structured[index] as { stats: ImageStats }).stats)
              : []
          );
          left.lines.forEach((line, index) =>
            lines.push(`Before — ${line}`, `After  — ${right.lines[index] ?? ''}`, ...(change[index] ?? []).map((check) => `Change — Check: ${check}`))
          );
          structured.regions = { before: left.structured, after: right.structured, change };
        }
        structured.elapsedMs = Date.now() - started;
        return imageResult(image.data, lines.join('\n'), structured);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'get_series_report',
    {
      title: 'Series consistency',
      description:
        `Measures up to ${MAX_SHEET_PHOTOS} photos and says how well they sit together: per photo the brightness, tonal range, warmth and saturation, ` +
        'then the medians of the series and the photos that stand apart (brighter or darker, warmer or cooler, more or less saturated), ' +
        'so a series can be evened out with a few relative changes. Give photo ids, or a source and filters as in list_photos ' +
        '(default: the current selection). Photos shot in different light are not meant to match: compare within one scene. ' +
        'Rendered with the current Develop settings (about 1 s per photo; each render adds an "Export" line to the photo\'s Develop history) ' +
        'unless fast is set.',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(2).max(MAX_SHEET_PHOTOS).optional().describe('Photo ids. When given, source and filters are ignored.'),
        ...PhotoFilterShape,
        limit: z.number().int().min(2).max(MAX_SHEET_PHOTOS).default(MAX_SHEET_PHOTOS),
        fast: z.boolean().default(false).describe("Use Lightroom's stored previews: faster, but they may not show the latest edits.")
      }),
      annotations: { title: 'Series consistency', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        let ids: Array<number | string>;
        if (args.ids) {
          ids = args.ids;
        } else {
          const { ids: _ids, fast: _fast, ...filters } = args;
          const list = await listPhotos(ctx, filters);
          ids = list.photos.map((photo) => photo.id);
        }
        if (ids.length < 2) throw new LrError('INVALID_PARAMS', 'A series needs at least two photos: give ids, a collection or a folder, or select photos in Lightroom.');
        const files = await exportPreviews(ctx.client, ctx.config.home, ids, {
          maxSize: SERIES_EDGE,
          quality: 0.8,
          mode: args.fast ? 'cache' : 'render',
          timeoutMs: RENDER_TIMEOUT_MS
        });
        const rows: Array<{ label: string; stats: ImageStats; id: number }> = [];
        const missing: string[] = [];
        for (const file of files) {
          if (!file.data) {
            missing.push(`${describe(file)}: ${file.error ?? 'no preview'}`);
            continue;
          }
          rows.push({ label: describe(file), stats: await computeStats(file.data), id: file.id });
        }
        if (rows.length < 2) throw new LrError('FILE_MISSING', `Lightroom produced fewer than two previews. ${missing.join('; ')}`);
        const report = seriesReport(rows);
        const m = report.medians;
        const lines = [
          `Series of ${rows.length} photo(s)${args.fast ? " (Lightroom's stored previews, may not show the latest edits)" : ''} — ` +
            `medians: luminance ${Math.round(m.luminance)}, warmth ${signed(m.warmth, 1)}, saturation ${Math.round(m.saturation)} %.`,
          ...report.lines,
          report.outliers.length === 0
            ? 'No photo stands apart: the series is consistent in brightness, warmth and saturation.'
            : `${report.outliers.length} photo(s) stand apart (marked ←). Even them out with relative changes (set_develop_settings "adjust"): ` +
              'about +0.1 EV of Exposure per 6–8 points of luminance, Temperature for warmth, Vibrance for saturation — unless the light really differs.'
        ];
        if (missing.length > 0) lines.push(`Not measured: ${missing.join('; ')}`);
        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: {
            medians: m,
            photos: rows.map((row) => ({
              id: row.id,
              luminance: row.stats.luminance,
              warmth: seriesWarmth(row.stats),
              saturation: row.stats.saturation,
              clipping: row.stats.clipping
            })),
            outliers: report.outliers,
            elapsedMs: Date.now() - started
          }
        };
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
