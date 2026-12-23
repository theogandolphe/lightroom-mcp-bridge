import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { buildContactSheet, layoutFor } from '../image/contact-sheet.js';
import { fitJpeg } from '../image/fit.js';
import { LrError, toLrError } from '../lr/errors.js';
import { exportPreviews } from '../lr/previews.js';
import { findProfile, profileSettings } from '../profiles/catalog.js';
import { EditSession } from '../session.js';
import { beyondLevel, levelReport, STYLE_LABELS, styleLabel } from '../style/levels.js';
import { sameValue } from '../params/params.js';
import { findLook, lookKeys, LOOK_STRENGTH, LOOKS, looksText, planLook, strengthFor, type Look } from '../style/looks.js';
import { parsePluginResult, photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, READ_ONLY, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, changeLines, clampText, DETAILED_PHOTOS, MAX_WRITE_PHOTOS, readSettings } from './develop.js';
import { gradingLabels, refuseGradeOnRendered } from './rendered.js';
import { describe, imageResult } from './preview.js';
import { profiles } from './profile.js';
import { CopiesSchema, fixList } from './snapshots.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const COPY_TIMEOUT_MS = 45_000;
const SHEET_TIMEOUT_MS = 60_000;
export const MAX_VARIATIONS = 6;

const StrengthSchema = z
  .number()
  .min(LOOK_STRENGTH.min)
  .max(LOOK_STRENGTH.max)
  .optional()
  .describe(
    `Strength in percent (${LOOK_STRENGTH.min}–${LOOK_STRENGTH.max}). Leave it out to let the creative level of each photo decide: ` +
      'full strength when the photo is at the level of the look or above, weaker below.'
  );

type PhotoId = number | string;

interface Applied {
  lines: string[];
  /** The strength each photo got, in the order of the ids. */
  photos: Array<{ id: PhotoId; strength: number }>;
  groups: Array<{ strength: number; ids: PhotoId[] }>;
  historyName: string;
}

/**
 * Applies one look to photos in one history step, each photo at the strength its creative level allows (or the one
 * given), from the values it has now.
 */
async function applyLook(ctx: ToolContext, session: EditSession, look: Look, ids: readonly PhotoId[], strength: number | undefined, dryRun: boolean): Promise<Applied> {
  const lines: string[] = [];
  if (!dryRun) await refuseGradeOnRendered(ctx, ids, `The look ${look.title}`, [...(look.profile ? ['the profile'] : []), ...gradingLabels(lookKeys(look))]);
  if (look.profile && !dryRun) {
    const found = findProfile(await profiles(ctx), look.profile);
    if (!found.profile) {
      throw new LrError('NOT_FOUND', `The look "${look.title}" needs the profile "${look.profile}", which this Lightroom does not list (list_profiles).`);
    }
    const settings = profileSettings(found.profile);
    await applyRawSettings(ctx, session, ids.map((id) => ({ id, settings })), `Claude – profile ${found.profile.name}`);
    lines.push(`Profile ${found.profile.name} set (black and white, its own history step).`);
  } else if (look.profile) {
    lines.push(`The profile ${look.profile} would be set first (black and white).`);
  }

  const current = await readSettings(ctx, ids, lookKeys(look));
  const planned = current.map((row) => {
    const s = strength ?? strengthFor(look, row.style);
    return { row, strength: s, ...planLook(look, s, row.settings) };
  });
  const strengths = [...new Set(planned.map((p) => p.strength))].sort((a, b) => b - a);
  const historyName = `Claude – look ${look.title}${strengths.length === 1 ? ` at ${strengths[0]} %` : ''}`;
  const why = (p: (typeof planned)[number]): string =>
    strength !== undefined
      ? 'as asked'
      : p.strength === LOOK_STRENGTH.full
        ? 'full strength'
        : `reduced: the look is ${STYLE_LABELS[look.level]}, the photo is ${styleLabel(p.row.style)}`;
  const groups = strengths.map((s) => ({ strength: s, ids: planned.filter((p) => p.strength === s).map((p) => p.row.id) }));
  const photos = planned.map((p) => ({ id: p.row.id, strength: p.strength }));
  const clamped = [...new Set(planned.flatMap((p) => p.clamped).map(clampText))];
  const noKelvin = planned.filter((p) => p.skipped.length > 0).map((p) => `#${p.row.id}`);
  const kelvinNote = `No temperature in kelvin on ${noKelvin.join(', ')} (not a raw file): the warmth of the look was left out there; warm it by hand with set_develop_settings.`;

  if (dryRun) {
    lines.push(`Dry run: nothing was written. ${planned.length} photo(s) would get the look ${look.title} (history step "${historyName}").`);
    planned.slice(0, DETAILED_PHOTOS).forEach((p) => {
      lines.push(`${photoLine(p.row)} — at ${p.strength} % (${why(p)})`, ...changeLines(Object.keys(p.settings), p.row.settings, p.settings));
    });
    if (planned.length > DETAILED_PHOTOS) lines.push(`… and ${planned.length - DETAILED_PHOTOS} more photo(s).`);
    if (clamped.length > 0) lines.push(`Clamped to the slider limits: ${clamped.join('; ')}.`);
    if (noKelvin.length > 0) lines.push(kelvinNote);
    lines.push(...levelReport(planned.map((p) => ({ id: p.row.id, style: p.row.style, beyond: beyondLevel(p.row.style, p.settings) })), true));
    return { lines, photos, groups, historyName };
  }

  const { data, snapshotName } = await applyRawSettings(ctx, session, planned.map((p) => ({ id: p.row.id, settings: p.settings })), historyName);
  lines.push(`Look ${look.title} applied to ${data.photos.length} photo(s) — history step "${data.historyName ?? historyName}".`);
  let different = 0;
  const report = data.photos.map((row, index) => {
    const plan = planned[index];
    const requested = plan?.settings ?? {};
    if (Object.keys(requested).some((key) => !sameValue(requested[key], row.applied[key]))) different += 1;
    if (plan && index < DETAILED_PHOTOS) {
      lines.push(`${photoLine(row)} — at ${plan.strength} % (${why(plan)})`, ...changeLines(Object.keys(requested), row.before, row.applied, requested));
    }
    // Only what this write set counts against the level.
    const written = Object.fromEntries(Object.keys(requested).map((key) => [key, row.applied[key]]));
    return { id: row.id, style: row.style, beyond: beyondLevel(row.style, written) };
  });
  if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more photo(s).`);
  if (clamped.length > 0) lines.push(`Clamped to the slider limits: ${clamped.join('; ')}.`);
  if (noKelvin.length > 0) lines.push(kelvinNote);
  if (different > 0) {
    lines.push(
      `${different} photo(s) do not show exactly the requested values` +
        (data.settled === false ? ' (Lightroom had not finished after 2 s: read them again with get_develop_settings).' : '.')
    );
  }
  lines.push(...levelReport(report));
  if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
  return { lines, photos, groups, historyName: data.historyName ?? historyName };
}

export function registerLookTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'list_looks',
    {
      title: 'List signature looks',
      description:
        'Lists the signature looks apply_look and create_variations know: what each looks like, the scenes it suits and harms, ' +
        'its values at full strength and the local moves that finish it. A look is a set of global moves on top of the base look ' +
        '(the series preset), not a preset: it keeps the white balance and exposure work already done on the photo.',
      inputSchema: z.strictObject({}),
      annotations: { title: 'List signature looks', ...READ_ONLY }
    },
    async () =>
      textResult(`${LOOKS.length} looks:\n${looksText()}`, {
        looks: LOOKS.map((look) => ({ name: look.name, title: look.title, level: look.level, blackAndWhite: look.profile !== undefined, bestFor: look.bestFor, avoid: look.avoid }))
      })
  );

  server.registerTool(
    'apply_look',
    {
      title: 'Apply a signature look',
      description:
        'Applies a signature look (list_looks) to 1 to 50 photos in one history step: tonal moves relative to what each photo has, the color character ' +
        '(mixer, grading, curve, grain) moved from what the photo has toward the values of the look, and for the black-and-white looks the profile. ' +
        'Apply it after the base look and the per-photo corrections (white balance, exposure), then finish with the masks the look names. ' +
        'Without "strength" each photo gets the look at the strength its creative level allows (a Bold look lands at 35 % on a Polished photo); ' +
        'a given strength is applied as it is and what goes beyond the level is reported. Applying a look twice adds its tonal moves twice: ' +
        `restore the "Claude – before" snapshot or undo first. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_WRITE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        look: z.string().trim().min(1).max(60).describe('Look name from list_looks, e.g. "airy-cycladic".'),
        strength: StrengthSchema,
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Apply a signature look', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        const look = findLook(args.look);
        const applied = await applyLook(ctx, session, look, args.ids, args.strength, args.dry_run);
        const lines = [...applied.lines, `To finish the look: ${look.finish}`];
        if (!args.dry_run) lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { look: look.name, dryRun: args.dry_run, historyName: applied.historyName, groups: applied.groups });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );

  server.registerTool(
    'create_variations',
    {
      title: 'Create look variations',
      description:
        `Makes up to ${MAX_VARIATIONS} versions of one photo in one call: a virtual copy per look (named after the look), the look applied, ` +
        'and one contact sheet with the original first, to choose from. The original is not changed. ' +
        'Start from a photo that already has the base look and its corrections (ideally the Polished version). ' +
        'Without "strength" the creative level of the photo decides (see apply_look); give a strength to see the looks at full power. ' +
        'About 3 s per variation. The copies stay in the catalog: tell the user which to keep; the others leave the catalog only when the user says so (remove_from_catalog). ' +
        HANDS_OFF,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('The photo to make variations of (the #number from list_photos).'),
        looks: z.array(z.string().trim().min(1).max(60)).min(1).max(MAX_VARIATIONS).describe('Look names from list_looks.'),
        strength: StrengthSchema
      }),
      annotations: { title: 'Create look variations', ...WRITE }
    },
    async (args) => {
      try {
        const started = Date.now();
        const looks = args.looks.map(findLook);
        if (new Set(looks.map((l) => l.name)).size !== looks.length) throw new LrError('INVALID_PARAMS', 'Each look once: the same look appears twice in "looks".');
        const lines: string[] = [];
        const made: Array<{ look: Look; id: number | string; strength?: number }> = [];
        for (const look of looks) {
          const raw = await ctx.client.request('create_virtual_copy', { ids: [args.id], name: `Claude – ${look.title}` }, { timeoutMs: COPY_TIMEOUT_MS });
          const copy = parsePluginResult(CopiesSchema, fixList(raw, 'copies'), 'create_virtual_copy').copies[0];
          if (!copy) throw new LrError('INTERNAL', `Lightroom made no virtual copy of #${args.id}.`);
          session.adopt([copy.id]);
          try {
            const applied = await applyLook(ctx, session, look, [copy.id], args.strength, false);
            made.push({ look, id: copy.id, strength: applied.photos[0]?.strength });
          } catch (error) {
            lines.push(`${photoLine(copy)} — the look ${look.title} failed and the copy is left as the original: ${toLrError(error).message}`);
          }
        }
        if (made.length === 0) throw new LrError('INTERNAL', `No variation could be made. ${lines.join(' ')}`);

        const ids = [args.id, ...made.map((m) => m.id)];
        const files = await exportPreviews(ctx.client, ctx.config.home, ids, {
          maxSize: layoutFor(ids.length).cell,
          quality: 0.8,
          mode: 'render',
          timeoutMs: SHEET_TIMEOUT_MS
        });
        const head = [`${made.length} variation(s) of #${args.id}, each on its own virtual copy. Contact sheet, numbered left to right, top to bottom:`];
        files.forEach((file, index) => {
          const variation = made[index - 1];
          head.push(
            index === 0
              ? `1. ${describe(file)} — the photo you started from`
              : `${index + 1}. ${describe(file)} — ${variation?.look.title ?? ''} at ${variation?.strength ?? '?'} %${file.data ? '' : `  — no preview: ${file.error ?? 'unknown reason'}`}`
          );
        });
        head.push(...lines);
        head.push(
          'Each look still wants its local moves (list_looks, "To finish"). Tell the user which copies to keep; the others can be removed in Lightroom (Photo > Remove Photo).'
        );
        const structured = {
          source: args.id,
          variations: made.map((m) => ({ id: m.id, look: m.look.name, strength: m.strength })),
          elapsedMs: Date.now() - started
        };
        if (!files.some((file) => file.data)) return textResult([...head, 'Lightroom produced no preview for the sheet: look at the copies with get_preview.'].join('\n'), structured);
        const sheet = await buildContactSheet(files.map((file, index) => ({ number: index + 1, image: file.data })));
        const image = await fitJpeg(sheet.data);
        return imageResult(image.data, head.join('\n'), structured);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
