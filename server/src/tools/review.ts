/**
 * review_photos (the server measures, the agent explains). The measured part of a photo's
 * review, made by the server itself on one render per photo: the whole-frame checks of the figures, the gamut when
 * its trigger holds, the tilt of the horizon and of the uprights, and the panels that were not decided for the
 * picture. With "run" it is written in the photo's record, where only the server writes it, and the delivery gate
 * asks for it; without "run" the same review is returned for any photo, so a single picture gets the check of an album.
 *
 * Server only: one render pass (kept renders are reused), one read of the Develop settings.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { computeGamut, GAMUT_LIMIT_PCT } from '../image/gamut.js';
import { computeStats, statsChecks, type ImageStats } from '../image/stats.js';
import { measureTilt, tiltText } from '../image/tilt.js';
import { LrError, toLrError } from '../lr/errors.js';
import { renderPreviews } from '../lr/render-cache.js';
import {
  measuredProblems,
  panelProblems,
  photoRecords,
  readSettings,
  recordMeasured,
  recordProblems,
  reviewCheck,
  settingsDigest,
  startingPresetName,
  type Measured,
  type PhotoRecord,
  type StartingPreset
} from '../runs/gate.js';
import { readRun } from '../runs/journal.js';
import { readStarted } from '../runs/started.js';
import { PhotoIdSchema } from './catalog.js';
import { errorResult, textResult, type ToolContext } from './context.js';
import { getPreset } from './presets.js';

export const MAX_REVIEW_PHOTOS = 8;
const REVIEW_SIZE = 1000;
const TIMEOUT_MS = 30_000;
const TIMEOUT_PER_PHOTO_MS = 6_000;

/** Gamut is measured when saturation reaches this (standards.md: "gamut: true mandatory when"). */
export const GAMUT_TRIGGER = { saturationP95: 97, familySaturation: 85 } as const;

/** PSD, TIFF: the edit is in the pixels and the panels are judged on the raw copy. */
const RENDERED = /\.(psd|psb|tiff?)$/i;

const sameId = (a: unknown, b: unknown): boolean => String(a) === String(b);

/** Why the gamut must be measured on these figures, or nothing when it need not. */
export function gamutTrigger(stats: ImageStats): string | undefined {
  if (stats.saturation.p95 >= GAMUT_TRIGGER.saturationP95) return `saturation reaches ${stats.saturation.p95} % (95 % of pixels under it)`;
  const loud = stats.colors.find((color) => color.saturationPct >= GAMUT_TRIGGER.familySaturation);
  return loud ? `${loud.name} sits at ${loud.saturationPct} % saturation` : undefined;
}

interface Reviewed {
  id: number | string;
  fileName?: string | undefined;
  measured?: Measured;
  /** Why nothing was measured. */
  error?: string;
}

/** Renders the photos once and measures each render; the digest is that of the settings read in the same pass. */
export async function measurePhotos(ctx: ToolContext, ids: Array<number | string>, fresh: boolean): Promise<Reviewed[]> {
  const timeoutMs = TIMEOUT_MS + TIMEOUT_PER_PHOTO_MS * ids.length;
  const [files, settings] = await Promise.all([
    renderPreviews(ctx.client, ctx.config.home, ctx.renders, ids, { maxSize: REVIEW_SIZE, quality: 0.85, mode: 'render', timeoutMs }, fresh),
    readSettings(ctx.client, ids)
  ]);
  const at = new Date().toISOString();
  const out: Reviewed[] = [];
  const wantGamut: Array<{ id: number | string; why: string }> = [];
  for (const id of ids) {
    const file = files.find((f) => sameId(f.id, id));
    const read = settings.get(String(id));
    const row: Reviewed = { id, fileName: file?.fileName };
    out.push(row);
    if (!file?.data) {
      row.error = file?.error ?? 'Lightroom returned no render for it';
      continue;
    }
    if (file.source !== 'render') {
      // A stored preview is not the photo as it is now (AI masks out of date, an export Lightroom refused).
      row.error = `Lightroom gave its stored preview instead of a render${file.warning ? ` (${file.warning})` : ''}: update_ai_masks if masks are out of date, then review again`;
      continue;
    }
    if (!read) {
      row.error = 'its Develop settings could not be read';
      continue;
    }
    const stats = await computeStats(file.data);
    const tilt = await measureTilt(file.data);
    const why = gamutTrigger(stats);
    row.measured = {
      at,
      digest: settingsDigest(read).digest,
      size: REVIEW_SIZE,
      checks: statsChecks(stats),
      gamutNote: why
        ? `to measure: ${why}`
        : `not needed: saturation ${stats.saturation.p95} %, strongest family ${Math.max(0, ...stats.colors.map((color) => color.saturationPct))} % ` +
          `(measured from ${GAMUT_TRIGGER.saturationP95} % or a family at ${GAMUT_TRIGGER.familySaturation} %)`,
      tilt: {
        ...(tilt.horizon ? { horizon: tilt.horizon.angle } : {}),
        ...(tilt.verticalLean !== undefined ? { lean: tilt.verticalLean } : {}),
        over: tilt.over,
        findings: tilt.findings,
        text: tiltText(tilt)
      }
    };
    if (why) wantGamut.push({ id, why });
  }
  if (wantGamut.length > 0) {
    const tiffs = await renderPreviews(
      ctx.client,
      ctx.config.home,
      ctx.renders,
      wantGamut.map((entry) => entry.id),
      { maxSize: REVIEW_SIZE, quality: 1, mode: 'render', timeoutMs, format: 'tiff16' },
      fresh
    ).catch((error: unknown) => {
      ctx.log.warn('review: gamut render failed', toLrError(error).message);
      return [];
    });
    for (const { id, why } of wantGamut) {
      const measured = out.find((row) => sameId(row.id, id))?.measured;
      if (!measured) continue;
      const tif = tiffs.find((f) => sameId(f.id, id));
      if (!tif?.data) {
        measured.gamutNote = `not measured though ${why}: ${tif?.error ?? 'Lightroom produced no 16-bit render'} (get_preview with gamut: true)`;
        continue;
      }
      const gamut = await computeGamut(tif.data);
      measured.gamut = { outsideSrgbPct: gamut.outsideSrgbPct, outsideP3Pct: gamut.outsideP3Pct, over: gamut.outsideSrgbPct > GAMUT_LIMIT_PCT };
      measured.gamutNote = `measured because ${why}`;
    }
  }
  return out;
}

/** The measured review of one photo in lines. */
export function measuredLines(measured: Measured): string[] {
  const lines: string[] = [];
  lines.push(measured.checks.length === 0 ? '  Whole-frame checks: none speaks.' : `  Whole-frame checks: ${measured.checks.length}.`);
  for (const check of measured.checks) lines.push(`    ${check}`);
  if (measured.gamut) {
    lines.push(
      `  Gamut: ${measured.gamut.outsideSrgbPct} % outside sRGB (${measured.gamut.outsideP3Pct} % outside Display P3), ${measured.gamutNote}` +
        (measured.gamut.over ? ` — over the ${GAMUT_LIMIT_PCT} % limit of a finished sRGB file: lower that color, deliver in Display P3, or name it in the report.` : ` — within the ${GAMUT_LIMIT_PCT} % limit.`)
    );
  } else lines.push(`  Gamut: ${measured.gamutNote ?? 'not measured'}.`);
  lines.push(`  ${measured.tilt.text}`);
  for (const finding of measured.tilt.findings) lines.push(`    Check: ${finding}.`);
  return lines;
}

export function registerReviewTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'review_photos',
    {
      title: 'Measured review of photos',
      description:
        `The measured part of the review of 1 to ${MAX_REVIEW_PHOTOS} photos, made by the server on one ${REVIEW_SIZE} px render each (the kept render when nothing changed): ` +
        'the whole-frame checks (nothing black, a clipped channel, saturated dark tones, grey haze, a warm plateau), the gamut when saturation reaches 97 % or a color family 85 % ' +
        `(over ${GAMUT_LIMIT_PCT} % outside sRGB is said), the tilt of the horizon and of the upright lines (the longest level line off level by 0.5° or more in a frame without ` +
        'uprights, uprights leaning 1° or more; "no long line" when the frame has none), and the Develop panels left at rest or as the starting preset set them. ' +
        'Run it as the last step on a photo, after the last Develop write and before its Final, on a single picture as on an album. ' +
        'With "run" the result is written in the photo\'s record as "measured" (only the server writes that field) and the answer says what the delivery gate still lacks: ' +
        'create_snapshot and export_photos with "run" refuse a photo that has no measured review of its present settings, or whose measured tilt is over its limit ' +
        'while "panels.transform" does not answer the figure (what the line is, or straightened and measured again). The 1:1 verdict and the reasons stay yours. ' +
        'It returns figures and sentences, no image. Nothing is changed in Lightroom (each new render adds an "Export" line to the history).',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_REVIEW_PHOTOS).describe(`1 to ${MAX_REVIEW_PHOTOS} photo ids, rendered together in one pass.`),
        run: z.string().trim().min(1).max(60).optional().describe('Name of the run (run_journal): the review is written in each photo\'s record. Leave out for a photo outside a run.'),
        preset: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe(
            'The preset the edit of these photos started from (as apply_preset takes it), or "none": a panel still as that preset set it is then named. ' +
              'Not needed when the preset was applied through the bridge (apply_preset, edit_photo). With "run" it is kept in the record.'
          ),
        fresh: z.boolean().default(false).describe('Render again even where the server kept an exact render (after an edit made by hand in Lightroom).')
      }),
      annotations: { title: 'Measured review of photos', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const started = Date.now();
        const ids = args.ids;
        let records: Record<string, PhotoRecord> = {};
        if (args.run !== undefined) {
          const file = await readRun(ctx.config.home, args.run);
          if (!file) throw new LrError('NOT_FOUND', `No run named "${args.run}" (run_journal list shows the runs; start creates one).`);
          records = photoRecords(file.sections);
        }
        const reviewed = await measurePhotos(ctx, ids, args.fresh);
        const done = reviewed.filter((row): row is Reviewed & { measured: Measured } => row.measured !== undefined);
        let gate = new Map<string, string[]>();
        const panelsOf = new Map<string, string[]>();
        if (args.run !== undefined) {
          await recordMeasured(ctx.config.home, args.run, done.map((row) => ({ id: row.id, measured: row.measured, preset: args.preset })));
          const file = await readRun(ctx.config.home, args.run);
          records = file ? photoRecords(file.sections) : records;
          gate = await reviewCheck(ctx.client, ctx.config.home, records, ids);
        } else {
          // Outside a run: the same panel verdict, against the preset given or the one the bridge applied.
          const startedFrom = readStarted(ctx.config.home);
          const settings = await readSettings(ctx.client, ids);
          const presets = new Map<string, StartingPreset | undefined>();
          for (const row of reviewed) {
            if (RENDERED.test(row.fileName ?? '')) continue;
            const read = settings.get(String(row.id));
            if (!read) continue;
            const name = startingPresetName(args.preset !== undefined ? { [String(row.id)]: { preset: args.preset } } : {}, startedFrom, row.id);
            if (name !== undefined && !presets.has(name)) {
              presets.set(
                name,
                await getPreset(ctx, name)
                  .then((preset) => ({ name: preset.name, settings: preset.settings }))
                  .catch(() => undefined)
              );
            }
            // (The hint about a rendered file's "source" belongs to a run's record.)
            const undecided = panelProblems(read, undefined, undefined, name !== undefined ? presets.get(name) : undefined);
            panelsOf.set(String(row.id), undecided.filter((problem) => !problem.startsWith('every panel is at rest')));
          }
        }

        const lines: string[] = [];
        const photos: Array<Record<string, unknown>> = [];
        for (const row of reviewed) {
          const key = String(row.id);
          const head = `#${row.id}${row.fileName ? ` ${row.fileName}` : ''}`;
          const structured: Record<string, unknown> = { id: row.id, fileName: row.fileName };
          if (!row.measured) {
            lines.push(`${head}: NOT MEASURED — ${row.error ?? 'no render'}.`);
            structured.error = row.error ?? 'no render';
          } else {
            lines.push(`${head}: measured on its exact ${row.measured.size} px render.`, ...measuredLines(row.measured));
            structured.measured = row.measured;
          }
          if (args.run !== undefined) {
            const record = records[key];
            // The record's own fields, then what the server finds; a photo not measured just now keeps its older problems.
            const problems = [...recordProblems(record), ...(gate.get(key) ?? measuredProblems(record, undefined))];
            const final = record?.final;
            const finalStale = final !== undefined && row.measured !== undefined && final.digest !== row.measured.digest;
            if (problems.length > 0) {
              lines.push(`  Delivery gate (run "${args.run}"): held back —`, ...problems.map((problem) => `    ${problem}.`));
            } else if (final === undefined) {
              lines.push(`  Delivery gate (run "${args.run}"): reviewed; its Final is still to take (create_snapshot with "run"), as the last write before the export.`);
            } else if (finalStale) {
              lines.push(`  Delivery gate (run "${args.run}"): reviewed, but the photo changed since its Final "${final.snapshot}": take the Final again (create_snapshot with "run").`);
            } else {
              lines.push(`  Delivery gate (run "${args.run}"): ready (a Develop write from here needs a new review and a new Final).`);
            }
            structured.problems = problems;
            structured.ready = problems.length === 0 && final !== undefined && !finalStale;
          } else {
            const undecided = panelsOf.get(key) ?? [];
            if (RENDERED.test(row.fileName ?? '')) lines.push('  Panels: a rendered file; its panels are those of its raw copy (review that copy for them).');
            else if (undecided.length === 0) lines.push('  Panels: every verdict panel is worked for this picture.');
            else lines.push('  Panels not decided for this picture (work each, or be ready to say why it stays):', ...undecided.map((problem) => `    ${problem.replace(/ \(panels\.[^)]*\)/, '')}.`));
            structured.undecidedPanels = undecided;
          }
          photos.push(structured);
        }
        const elapsedMs = Date.now() - started;
        lines.push(
          `${done.length} of ${ids.length} photo(s) measured in ${(elapsedMs / 1000).toFixed(1)} s` +
            (args.run !== undefined ? `, written in the run "${args.run}".` : '; nothing was written (no run).') +
            ' The 1:1 verdict on the critical point and the reasons are yours.'
        );
        return textResult(lines.join('\n'), { photos, measured: done.length, ...(args.run !== undefined ? { run: args.run } : {}), elapsedMs });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
