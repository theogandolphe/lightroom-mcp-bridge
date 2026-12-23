/**
 * invert_mask, combine_mask and copy_masks: all through the settings table (see mask-edit.ts for the write path).
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { copyMask, type CopyNotes } from '../masks/copy.js';
import { AI_KINDS, findMask, invertComponents, MASK_OPS, type MaskInfo, type MaskOp, type Raw } from '../masks/model.js';
import { EditSession } from '../session.js';
import { photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, snapshotLine, textResult, type ToolContext, UNDO_HINT, WRITE } from './context.js';
import { buildComponent, checkShape, computedByLightroom, type CreateArgs, type CreateKind, KIND_LIST, KIND_VALUES, MANUAL_KINDS, SHAPE_FIELDS } from './mask-create.js';
import { checkAvailable, HANDS_OFF_MASKS, MAX_AI_PHOTOS, MAX_TABLE_PHOTOS, quoted, writeMasks } from './mask-edit.js';
import { levelReport, maskBeyondLevel } from '../style/levels.js';
import { maskLine, type ReadPhoto, readMasks } from './masks.js';

const MaskRefSchema = z
  .union([z.number().int().positive(), z.string().min(1).max(100)])
  .describe('The mask: its number from list_masks (creation order), its name, or its id.');

const OP_SIGNS: Record<MaskOp, string> = { add: '+', subtract: '−', intersect: '∩' };

/** Finds the mask on each photo; with several photos the error says which photo lacks it. */
function findOn(photos: readonly ReadPhoto[], ref: number | string): MaskInfo[] {
  return photos.map((photo) => {
    try {
      return findMask(photo.masks, ref);
    } catch (error) {
      if (error instanceof LrError && photos.length > 1) throw new LrError(error.code, `Photo #${photo.row.id}: ${error.message}`);
      throw error;
    }
  });
}

const isComputed = (component: Raw | undefined): boolean => typeof component?.MaskDigest === 'string' && component.MaskDigest !== '';

export function registerMaskCombineTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'invert_mask',
    {
      title: 'Invert mask',
      description:
        'Inverts one mask (by number, name or id) on 1 to 50 photos: the adjustments then apply everywhere except where the mask was. ' +
        'Masks made of several components are inverted as Lightroom does it (De Morgan), so "sky ∩ gradient" becomes ' +
        `"sky (inverted) + gradient (inverted)". ${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_TABLE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        mask: MaskRefSchema,
        dry_run: z.boolean().optional().describe('Show the inverted mask without writing.')
      }),
      annotations: { title: 'Invert mask', ...WRITE }
    },
    async (args) => {
      try {
        const photos = await readMasks(ctx, args.ids);
        checkAvailable(photos);
        const masks = findOn(photos, args.mask);
        const plans = photos.map((photo, i) => {
          const mask = masks[i] as MaskInfo;
          const table = structuredClone(photo.table);
          const correction = table[mask.number - 1] as Raw;
          correction.CorrectionMasks = invertComponents(mask.components.map((c) => c.raw));
          return { photo, mask, table };
        });
        const historyName = `Claude – invert mask ${quoted(masks[0]?.name ?? '')}`.slice(0, 120);
        if (args.dry_run) {
          const lines = [`Dry run: nothing was written (history step would be "${historyName}").`];
          for (const p of plans) lines.push(photoLine(p.photo.row), `  Now:   ${maskLine(p.photo.frame, p.mask)}`);
          return textResult(lines.join('\n'), { dryRun: true, historyName });
        }
        const outcome = await writeMasks(ctx, session, plans.map((p) => ({ photo: p.photo, table: p.table })), historyName);
        const lines = [`Inverted on ${plans.length} photo(s) — history step "${outcome.historyName}".`];
        for (const p of plans) {
          const after = outcome.photos.find((r) => String(r.row.id) === String(p.photo.row.id));
          const mask = after?.masks.find((m) => m.id === p.mask.id);
          lines.push(photoLine(p.photo.row));
          lines.push(after && mask && !after.skipped ? `  ${maskLine(after.frame, mask)}` : '  Not written: its masks changed in Lightroom meanwhile.');
        }
        if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
        lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { historyName: outcome.historyName });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'combine_mask',
    {
      title: 'Combine mask',
      description:
        'Adds a component to an existing mask (by number, name or id) on 1 to 50 photos (1 to 5 for AI kinds): "add" widens the mask, ' +
        '"subtract" removes the new shape from it, "intersect" keeps only the overlap. Typical: a sky mask intersected with a linear ' +
        'gradient so only the top of the sky darkens, or a subject mask minus a radial gradient. The component takes the same ' +
        `kinds and shape parameters as create_mask (positions in preview fractions); "invert" inverts the component itself. ${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_TABLE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        mask: MaskRefSchema,
        op: z.enum(MASK_OPS).describe('add, subtract or intersect.'),
        kind: z.enum(KIND_VALUES).describe(`${KIND_LIST}.`),
        invert: z.boolean().optional().describe('Invert the new component before combining it.'),
        ...SHAPE_FIELDS,
        dry_run: z.boolean().optional().describe('Show the combined mask without writing.')
      }),
      annotations: { title: 'Combine mask', ...WRITE }
    },
    async (args) => {
      try {
        const manual = MANUAL_KINDS[args.kind];
        if (manual) throw new LrError('INVALID_PARAMS', manual);
        const kind = args.kind as CreateKind;
        const shape: CreateArgs = { ...args, kind };
        checkShape(shape);
        const ai = computedByLightroom(kind);
        if (ai && args.ids.length > MAX_AI_PHOTOS) {
          throw new LrError('INVALID_PARAMS', `AI masks take a few seconds each: at most ${MAX_AI_PHOTOS} photos per call. Split the series.`);
        }
        const photos = await readMasks(ctx, args.ids);
        checkAvailable(photos);
        const masks = findOn(photos, args.mask);
        const plans = photos.map((photo, i) => {
          const mask = masks[i] as MaskInfo;
          const { component } = buildComponent(shape, photo.frame, args.op);
          const table = structuredClone(photo.table);
          const correction = table[mask.number - 1] as Raw;
          correction.CorrectionMasks = [...mask.components.map((c) => c.raw), component];
          return { photo, mask, table, componentId: component.MaskID as string };
        });
        const added = `${kind === 'luminance' ? 'luminance range' : kind}${args.invert ? ' (inverted)' : ''}`;
        const historyName = `Claude – mask ${quoted(masks[0]?.name ?? '')} ${OP_SIGNS[args.op]} ${added}`.slice(0, 120);
        if (args.dry_run) {
          const lines = [`Dry run: nothing was written (history step would be "${historyName}").`];
          for (const p of plans) lines.push(photoLine(p.photo.row), `  Now: ${maskLine(p.photo.frame, p.mask)}`, `  Then: ${OP_SIGNS[args.op]} ${added}.`);
          return textResult(lines.join('\n'), { dryRun: true, historyName });
        }
        const outcome = await writeMasks(ctx, session, plans.map((p) => ({ photo: p.photo, table: p.table })), historyName, { updateAI: ai });
        const lines = [`Combined on ${plans.length} photo(s) — history step "${outcome.historyName}".`];
        for (const p of plans) {
          const after = outcome.photos.find((r) => String(r.row.id) === String(p.photo.row.id));
          const mask = after?.masks.find((m) => m.id === p.mask.id);
          lines.push(photoLine(p.photo.row));
          if (!after || !mask || after.skipped) {
            lines.push('  Not written: its masks changed in Lightroom meanwhile.');
            continue;
          }
          lines.push(`  ${maskLine(after.frame, mask)}`);
          if (ai) {
            const component = mask.components.find((c) => c.id === p.componentId);
            const u = after.row.aiUpdate;
            if (u?.error) lines.push(`  Lightroom could not compute the ${kind}: ${u.error}. Try update_ai_masks.`);
            else if (isComputed(component?.raw)) lines.push(`  Computed by Lightroom${u?.ms !== undefined ? ` in ${(u.ms / 1000).toFixed(1)} s` : ''}.`);
            else lines.push('  Not computed yet: try update_ai_masks, then check with get_preview.');
          }
        }
        if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
        lines.push('Check with get_preview (masks: true for gradients). Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { historyName: outcome.historyName });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'copy_masks',
    {
      title: 'Copy masks to other photos',
      description:
        'Copies masks from one photo to 1 to 50 others (1 to 5 when they contain AI masks), after their existing masks: a subject lift ' +
        'or a sky gradient for a whole series. AI masks (subject, sky, background, water…) are detected again by Lightroom on each ' +
        'photo; gradients keep their place in the preview (they follow each crop); brush strokes keep their place on the uncropped ' +
        'photo. People and object masks cannot be copied. By default every mask is copied; "masks" picks some by number or name. ' +
        'With AI masks, Lightroom adds its own "Update AI Settings" history step after the copy. ' +
        `${UNDO_HINT} ${HANDS_OFF_MASKS}`,
      inputSchema: z.strictObject({
        from: PhotoIdSchema.describe('The photo whose masks are copied.'),
        to: z.array(PhotoIdSchema).min(1).max(MAX_TABLE_PHOTOS).describe('The photos that receive them.'),
        masks: z.array(MaskRefSchema).min(1).max(20).optional().describe('Masks to copy (default: all).'),
        dry_run: z.boolean().optional().describe('Show what would be copied without writing.')
      }),
      annotations: { title: 'Copy masks to other photos', ...WRITE }
    },
    async (args) => {
      try {
        if (args.to.some((id) => String(id) === String(args.from))) {
          throw new LrError('INVALID_PARAMS', 'The source photo is also in "to": a photo cannot receive its own masks.');
        }
        const [source] = await readMasks(ctx, [args.from]);
        if (!source) throw new LrError('NOT_FOUND', `Photo ${args.from} not found.`);
        if (source.masks.length === 0) throw new LrError('INVALID_PARAMS', `Photo #${source.row.id} has no mask to copy.`);
        const picked: MaskInfo[] = [];
        for (const ref of args.masks ?? source.masks.map((m) => m.number)) {
          const mask = findMask(source.masks, ref);
          if (!picked.includes(mask)) picked.push(mask);
        }
        const targets = await readMasks(ctx, args.to);
        checkAvailable(targets);
        const notes: CopyNotes = { ai: false, brush: false };
        const plans = targets.map((target) => {
          const copies = picked.map((mask) => copyMask(mask, source.frame, target.frame, notes));
          return { target, copies, table: [...target.table, ...copies] };
        });
        if (notes.ai && targets.length > MAX_AI_PHOTOS) {
          throw new LrError('INVALID_PARAMS', `These masks contain AI masks, which take a few seconds per photo: at most ${MAX_AI_PHOTOS} photos per call. Split the series.`);
        }
        const names = picked.map((m) => quoted(m.name)).join(', ');
        const historyName = `Claude – masks from #${source.row.id}: ${names}`.slice(0, 120);
        // A copy carries the source's strength: the target photo may be at a quieter level.
        const levelRows = targets.map((t) => ({
          id: t.row.id,
          style: t.row.style,
          beyond: [...new Set(picked.flatMap((m) => maskBeyondLevel(t.row.style, { kinds: m.components.map((c) => c.kind), adjustments: m.adjustments })))]
        }));
        if (args.dry_run) {
          const lines = [`Dry run: nothing was written. Would copy ${picked.length} mask(s) to ${plans.length} photo(s) (history step "${historyName}"):`];
          for (const m of picked) lines.push(`  ${maskLine(source.frame, m)}`);
          if (notes.ai) lines.push('AI masks would be detected again on each photo.');
          if (notes.brush) lines.push('Brush strokes would keep their place on the uncropped photo.');
          lines.push(...levelReport(levelRows, true));
          return textResult(lines.join('\n'), { dryRun: true, historyName, masks: picked.map((m) => m.number) });
        }
        const outcome = await writeMasks(ctx, session, plans.map((p) => ({ photo: p.target, table: p.table })), historyName, { updateAI: notes.ai });
        const lines = [`Copied ${picked.length} mask(s) from #${source.row.id} to ${plans.length} photo(s) — history step "${outcome.historyName}".`];
        let pending = 0;
        for (const p of plans) {
          const after = outcome.photos.find((r) => String(r.row.id) === String(p.target.row.id));
          lines.push(photoLine(p.target.row));
          if (!after || after.skipped) {
            lines.push('  Not written: its masks changed in Lightroom meanwhile.');
            continue;
          }
          for (const copy of p.copies) {
            const mask = after.masks.find((m) => m.id === copy.CorrectionID);
            if (!mask) {
              lines.push(`  ${quoted(String(copy.CorrectionName))} is missing when read back: check with list_masks.`);
              continue;
            }
            lines.push(`  ${maskLine(after.frame, mask)}`);
            pending += mask.components.filter((c) => (c.kind === 'landscape' || c.kind === 'people' || (AI_KINDS as readonly string[]).includes(c.kind)) && !isComputed(c.raw)).length;
          }
          const u = after.row.aiUpdate;
          if (u?.error) lines.push(`  Lightroom could not compute its AI masks: ${u.error}.`);
          else if (u?.ms !== undefined) lines.push(`  AI masks computed by Lightroom in ${(u.ms / 1000).toFixed(1)} s.`);
        }
        if (pending > 0) lines.push(`${pending} AI component(s) are not computed yet: use update_ai_masks on those photos.`);
        if (notes.brush) lines.push('Brush strokes kept their place on the uncropped photo: check them on each photo.');
        lines.push(...levelReport(levelRows));
        if (outcome.snapshots > 0) lines.push(snapshotLine(outcome.snapshotName, outcome.snapshots, 'change'));
        lines.push('Check each photo with get_preview (masks: true for gradients); fine-tune with set_mask_adjustments. Undo: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { historyName: outcome.historyName, copied: picked.length, photos: plans.map((p) => p.target.row.id) });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
