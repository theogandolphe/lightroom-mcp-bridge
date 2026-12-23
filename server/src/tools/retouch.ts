/**
 * Retouching: heal and clone spots (remove_spots) written into `RetouchAreas`; the plugin-driven removals of the
 * Remove panel (distracting people, reflections) are in src/tools/removals.ts.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { changedAreas } from '../image/changes.js';
import { zoomCrops } from '../image/zoom.js';
import { LrError, toLrError } from '../lr/errors.js';
import { keptText, renderPreviews, type RenderedFile } from '../lr/render-cache.js';
import type { Point } from '../masks/geometry.js';
import { buildSpot, chooseSource, decodePreview, type PreviewSpot, readSpots, SPOT_TYPES, spotOnPreview, spotText, spotToCamera } from '../retouch/spots.js';
import { cropRegion, cropsToShow, landingText, matchSpots, objectLeft, SPOT_VERIFY, withContrast, type SpotLanding } from '../retouch/verify.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, requestLong, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, readSettings } from './develop.js';
import { readMasks } from './masks.js';
import { PreviewSchema, withPreview } from './with-preview.js';

export const MAX_SPOTS = 50;
export const SPOT_DEFAULT_SIZE = 0.03;
const PICK_PREVIEW_EDGE = 1024;
/** A full-size render for the 1:1 crops of doubtful fills (about 3 s on a 33 MP raw). */
const ZOOM_TIMEOUT_MS = 90_000;
const RENDER_TIMEOUT_MS = 30_000;

const PointSchema = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) });

const SpotSchema = z.strictObject({
  x: z.number().min(0).max(1).describe('Center of the spot on the preview, fraction of its width.'),
  y: z.number().min(0).max(1).describe('Center of the spot on the preview, fraction of its height.'),
  size: z
    .number()
    .min(0.002)
    .max(0.3)
    .optional()
    .describe(`Diameter, as a fraction of the preview width (default ${SPOT_DEFAULT_SIZE}): a little larger than the blemish.`),
  from: PointSchema.optional().describe('Where to take the replacement from (preview fractions). Left out: chosen on the preview.'),
  opacity: z.number().min(1).max(100).optional().describe('Opacity 1–100 (default 100).')
});

/** Spot types of the tool: heal and clone are written as they are; the other two are Lightroom-computed fills. */
export const SPOT_KINDS = [...SPOT_TYPES, 'content_aware', 'generative'] as const;
type SpotKind = (typeof SPOT_KINDS)[number];
const computed = (kind: SpotKind): kind is 'content_aware' | 'generative' => kind === 'content_aware' || kind === 'generative';

const ConvertResultSchema = z.object({
  photo: PhotoRowSchema,
  spots: z.array(
    z.looseObject({ index: z.number(), ok: z.boolean(), type: z.string().optional(), fill: z.string().optional(), variations: z.number().optional(), error: z.string().optional() })
  ),
  ms: z.number().optional(),
  prefsRestored: z.boolean().optional()
});

/**
 * The verify step of remove_spots: the render after the spots against the render before, each spot matched to its
 * change, and 1:1 crops of the doubtful ones. A failure here never undoes the write: it is reported.
 */
async function verifySpots(
  ctx: ToolContext,
  id: number,
  before: RenderedFile & { data: Buffer },
  planned: readonly PreviewSpot[]
): Promise<{ lines: string[]; structured: Record<string, unknown>; crops: Buffer[] }> {
  try {
    const [after] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [id], { maxSize: SPOT_VERIFY.edge, quality: 0.85, mode: 'render', timeoutMs: RENDER_TIMEOUT_MS }, true);
    if (!after?.data) throw new LrError('FILE_MISSING', after?.error ?? 'Lightroom produced no preview after the spots');
    const changes = await changedAreas(before.data, after.data, { edge: SPOT_VERIFY.edge });
    const frame = { width: changes.width, height: changes.height };
    const match = matchSpots(planned, changes.areas, frame);
    const px = { before: await decodePreview(before.data, SPOT_VERIFY.edge), after: await decodePreview(after.data, SPOT_VERIFY.edge) };
    const landings: SpotLanding[] = match.spots.map((landing, i) => withContrast(landing, objectLeft(px.before, px.after, planned[i] as PreviewSpot)));
    const flagged = landings.filter((l) => l.flagged);
    const lines = [
      `Verified on two ${frame.width} × ${frame.height} renders (before: ${before.kept ? keptText(before) : 'rendered before the spots'}; after: rendered now). ` +
        `${flagged.length === 0 ? 'Every spot landed where it was aimed.' : `${flagged.length} of ${landings.length} spot(s) to check (CHECK below).`}`,
      ...landings.map((l, i) => landingText(l, (planned[i] as PreviewSpot).size, frame))
    ];
    if (match.unexplained.length > 0) {
      const list = match.unexplained
        .slice(0, 5)
        .map((a) => `(${a.cx.toFixed(3)}, ${a.cy.toFixed(3)}) ${Math.round(a.w * frame.width)} × ${Math.round(a.h * frame.height)} px`)
        .join('; ');
      lines.push(`Changed where no spot was aimed (${match.unexplained.length}): ${list}. Look at them: a spot may have landed there, or a fill spread.`);
    }
    const toShow = cropsToShow(landings);
    const crops: Buffer[] = [];
    let cropInfo: unknown[] = [];
    if (toShow.length > 0) {
      const [full] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [id], { maxSize: SPOT_VERIFY.edge, quality: 0.92, mode: 'render', timeoutMs: ZOOM_TIMEOUT_MS, full: true });
      if (full?.data) {
        const regions = toShow.map((l) => cropRegion(l, (planned[l.spot - 1] as PreviewSpot).size, frame));
        const cut = await zoomCrops(full.data, regions);
        lines.push(`1:1 crops of the spot(s) to check, from the full-size render (${cut.width} × ${cut.height} px), one image each after this text, in this order:`);
        cut.crops.forEach((crop, i) => {
          const l = toShow[i] as SpotLanding;
          lines.push(
            `  Crop ${i + 1}: spot ${l.spot} (${l.verdict}), ${crop.sourceWidth} × ${crop.sourceHeight} photo pixels from (${crop.left}, ${crop.top})` +
              (crop.scale === 1 ? ' at 1:1.' : `, reduced to ${Math.round(crop.scale * 100)} %.`)
          );
          crops.push(crop.data);
        });
        cropInfo = cut.crops.map(({ data: _data, ...rest }, i) => ({ spot: (toShow[i] as SpotLanding).spot, region: regions[i], ...rest }));
      } else {
        lines.push(`No 1:1 crops: the full-size render failed (${full?.error ?? 'no preview'}). Look at the spots with get_preview zoom.`);
      }
    }
    return {
      lines,
      crops,
      structured: {
        edge: SPOT_VERIFY.edge,
        width: frame.width,
        height: frame.height,
        before: before.kept ? 'kept' : 'rendered',
        changedPct: changes.sharePct,
        spots: landings,
        flagged: flagged.map((l) => l.spot),
        unexplained: match.unexplained,
        crops: cropInfo
      }
    };
  } catch (error) {
    const message = toLrError(error).message;
    return {
      lines: [`The spots were written, but could not be verified (${message}): check them with get_preview zoom.`],
      crops: [],
      structured: { error: message }
    };
  }
}

export function registerRetouchTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'remove_spots',
    {
      title: 'Remove spots',
      description:
        "Removes small distractions with Lightroom's Remove tool (Heal or Clone brush spots) on one photo: dust and sensor " +
        'spots, a blemish on skin, a bird in the sky, a cigarette butt on the sand, a wire end. Each spot is a circle on the ' +
        `preview ({x, y}, "size" = diameter as a fraction of the preview width, default ${SPOT_DEFAULT_SIZE}); "from" is where ` +
        'the replacement is taken: left out, the tool picks on the preview the nearby patch whose color and texture best match ' +
        'the surroundings of the spot (it renders the photo: an "Export" line in its history). "heal" (default) blends the ' +
        'patch into the surroundings; "clone" copies it as is (for edges and patterns). Spots are added to the existing ones, ' +
        'never replacing them. "content_aware" lets Lightroom fill the spot from the photo (Content-Aware Remove: best on ' +
        'textures, sand, foliage, no "from"); "generative" fills it with Generative AI (Adobe Firefly: larger objects over ' +
        "detailed backgrounds; the photo goes to Adobe's servers, an internet connection is needed, each fill is new and may " +
        'invent detail). Both take a few seconds per spot in the Remove tool. ' +
        'Check every spot after it with get_preview and "regions" around it (or a large size); take a bad call back with undo_last_write ' +
        '(the spots of that call go, the earlier ones stay) and place it again with an explicit "from": never cover a bad spot with more spots. With verify: true the server compares the render before and after the spots and says, ' +
        'for each spot, where the change landed against where it was aimed (offset in fractions and pixels), and how much of the ' +
        `aimed object is left; only the doubtful fills come back as 1:1 crops (at most ${SPOT_VERIFY.maxCrops}). ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        spots: z.array(SpotSchema).min(1).max(MAX_SPOTS).describe(`The spots to remove (1 to ${MAX_SPOTS}).`),
        type: z.enum(SPOT_KINDS).default('heal').describe('heal (default), clone, content_aware or generative.'),
        dry_run: z.boolean().default(false).describe('Only report the spots and their sources; nothing is written.'),
        verify: z
          .boolean()
          .default(false)
          .describe(
            `Compare the ${SPOT_VERIFY.edge} px render before (the one kept since the last change, or rendered first) and after the spots: ` +
              'where each change landed against its aim, what is left of the object, and 1:1 crops of the doubtful fills only. One or two more renders.'
          ),
        preview: PreviewSchema
      }),
      annotations: { title: 'Remove spots', ...WRITE }
    },
    withPreview(ctx, (args) => args.id, async (args) => {
      try {
        const [photo] = await readMasks(ctx, [args.id]);
        if (!photo) throw new LrError('NOT_FOUND', `Photo ${args.id} not found.`);
        if (photo.row.available === false) {
          throw new LrError('CATALOG_BUSY', `Lightroom is computing an AI edit on #${photo.row.id}: wait until it finishes, then try again.`);
        }
        const [current] = await readSettings(ctx, [args.id], ['RetouchAreas']);
        const existing = readSpots(current?.settings.RetouchAreas);
        const mf = photo.frame;

        // The render before the spots, for verify: the kept one when nothing changed since, else rendered now.
        const verify = args.verify && !args.dry_run;
        let before: RenderedFile | undefined;
        if (verify) {
          [before] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [args.id], { maxSize: SPOT_VERIFY.edge, quality: 0.85, mode: 'render', timeoutMs: RENDER_TIMEOUT_MS });
          if (!before?.data) throw new LrError('FILE_MISSING', `Cannot verify the spots: no render before them (${before?.error ?? 'Lightroom produced no preview'}). Nothing was written; call again without verify.`);
          session.rememberBefore(before.id, before.data);
        }

        // Sources: given, or chosen on an exact render.
        const wanted = args.spots.map((s) => ({ at: [s.x, s.y] as Point, size: s.size ?? SPOT_DEFAULT_SIZE, from: s.from ? ([s.from.x, s.from.y] as Point) : undefined, opacity: (s.opacity ?? 100) / 100 }));
        const chosen = new Set<number>();
        if (computed(args.type)) {
          // Lightroom computes the fill: the source written with the spot is only a placeholder.
          for (const s of wanted) s.from ??= [Math.min(1, Math.max(0, s.at[0] + (s.at[0] > 0.5 ? -2 : 2) * s.size)), s.at[1]];
        } else if (wanted.some((s) => s.from === undefined)) {
          const [file] = before
            ? [before]
            : await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [args.id], { maxSize: PICK_PREVIEW_EDGE, quality: 0.9, mode: 'render', timeoutMs: RENDER_TIMEOUT_MS });
          if (!file?.data) throw new LrError('FILE_MISSING', `Cannot choose a source: ${file?.error ?? 'Lightroom produced no preview.'}`);
          session.rememberBefore(file.id, file.data);
          const px = await decodePreview(file.data, PICK_PREVIEW_EDGE);
          const avoid = [...existing.map((s) => spotOnPreview(mf, s)), ...wanted].map((s) => ({ at: s.at, size: s.size }));
          wanted.forEach((s, index) => {
            if (s.from !== undefined) return;
            s.from = chooseSource(
              px,
              s.at,
              s.size,
              avoid.filter((o) => o.at !== s.at)
            );
            chosen.add(index);
          });
        }
        const planned: PreviewSpot[] = wanted.map((s) => ({ at: s.at, size: s.size, from: s.from as Point, type: args.type, opacity: s.opacity, feather: 0 }));
        const written = computed(args.type) ? 'heal' : args.type;
        const spots = planned.map((s) => buildSpot({ type: written, ...spotToCamera(mf, s), opacity: s.opacity }));
        const historyName = `Claude – ${args.type} ${spots.length} spot${spots.length === 1 ? '' : 's'}`;
        const spotLines = planned.map((s, i) => `  ${i + 1}. ${spotText(s)}${chosen.has(i) ? ' (source chosen on the preview)' : ''}`);
        const had = existing.length > 0 ? `The photo already had ${existing.length} spot(s): they are kept.` : undefined;

        if (args.dry_run) {
          return textResult(
            [`Dry run: nothing was written. ${spots.length} spot(s) would be added (history step "${historyName}").`, photoLine(photo.row), ...spotLines, ...(had ? [had] : [])].join('\n'),
            { dryRun: true, historyName, spots: planned }
          );
        }

        const { data, snapshotName } = await applyRawSettings(ctx, session, [{ id: photo.row.id, settings: { RetouchAreas: [...existing, ...spots] } }], historyName);
        const row = data.photos[0];
        const stored = readSpots(row?.applied.RetouchAreas).length;
        const lines = [`${spots.length} spot(s) added — history step "${data.historyName ?? historyName}".`, photoLine(photo.row), ...spotLines];
        if (had) lines.push(had);
        if (stored !== existing.length + spots.length) {
          lines.push(`Lightroom holds ${stored} spot(s), not the ${existing.length + spots.length} expected: check with get_preview.`);
        }
        let converted: z.infer<typeof ConvertResultSchema> | undefined;
        if (computed(args.type)) {
          const kind = args.type;
          const raw = await requestLong(
            ctx,
            'convert_spots',
            { id: photo.row.id, first: existing.length + 1, count: spots.length, generative: kind === 'generative' },
            {
              what: `the ${kind === 'generative' ? 'Generative' : 'Content-Aware'} fills of #${photo.row.id}`,
              stillRunning: `Lightroom is still computing the fills of #${photo.row.id}: do not repeat the call; check the photo with get_preview once it is done.`
            }
          );
          converted = parsePluginResult(ConvertResultSchema, raw, 'convert_spots');
          const done = converted.spots.filter((s) => s.ok);
          const label = kind === 'generative' ? 'Generative Remove (Adobe Firefly)' : 'Content-Aware Remove';
          lines.push(
            `${done.length} of ${spots.length} spot(s) turned into ${label} in ${Math.round((converted.ms ?? 0) / 1000)} s` +
              (kind === 'generative' && done.length > 0 ? `, ${done[0]?.variations ?? 0} other variation(s) each kept by Lightroom` : '') +
              '. The "from" points above are not used: Lightroom chose the fill.'
          );
          for (const s of converted.spots.filter((s) => !s.ok)) {
            lines.push(`  Spot ${s.index - existing.length} stayed a heal spot: ${s.error ?? 'Lightroom did not compute its fill'}.`);
          }
          if (kind === 'generative') lines.push('Generative fills can invent detail (a new figure, a sign): look at each one closely.');
          if (converted.prefsRestored === false) lines.push('The Remove panel preferences could not be put back as they were: check them in the Remove panel.');
        }
        if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
        const checked = before?.data ? await verifySpots(ctx, photo.row.id, before as RenderedFile & { data: Buffer }, planned) : undefined;
        if (checked) lines.push(...checked.lines);
        lines.push(
          checked
            ? 'To take these spots back: undo_last_write on this photo (or Edit > Undo in Lightroom).'
            : 'Check each spot with get_preview ("regions" around it). To take these spots back: undo_last_write on this photo (or Edit > Undo in Lightroom).'
        );
        const result = textResult(lines.join('\n'), {
          historyName: data.historyName ?? historyName,
          spots: planned,
          stored,
          sourcesChosen: [...chosen].map((i) => i + 1),
          ...(converted ? { converted: converted.spots.filter((s) => s.ok).length } : {}),
          ...(checked ? { verify: checked.structured } : {})
        });
        if (checked && checked.crops.length > 0) {
          result.content.push(...checked.crops.map((data) => ({ type: 'image' as const, data: data.toString('base64'), mimeType: 'image/jpeg' })));
        }
        return result;
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
