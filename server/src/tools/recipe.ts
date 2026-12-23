/**
 * edit_photo: one photo's base edit in one call. The parts run in a fixed order, each through the same
 * code as its own tool (apply_preset, set_upright, set_crop, set_develop_settings, create_mask) and each as its own
 * write, so its own history step and undo entry, with the same clamping, guardrails, creative-level report and
 * "Claude – before" snapshot. A part that fails stops the recipe: the answer says what was applied and what was not.
 * One render at the end, with its figures, regions and checks.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { GUIDE_KINDS } from '../image/guides.js';
import { LrError, toLrError } from '../lr/errors.js';
import { isLandscapeKind, type LocalClamp, resolveAdjustments } from '../masks/model.js';
import { resolveDeltas, resolveSettings } from '../params/params.js';
import { EditSession } from '../session.js';
import { PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, WRITE, type ToolContext } from './context.js';
import { CROP_FIELDS, runSetCrop } from './crop.js';
import { runSetSettings, SettingValueSchema } from './develop.js';
import { checkShape, computedByLightroom, type CreateKind, type CreateMaskArgs, MANUAL_KINDS, MASK_FIELDS, runCreateMask } from './mask-create.js';
import { resolveCurves } from './mask-edit.js';
import { runApplyPreset } from './presets.js';
import { gradingLabels, refuseGradeOnRendered } from './rendered.js';
import { previewResult, PreviewArgsSchema, RegionSchema } from './preview.js';
import { runSetUpright, UPRIGHT_MODES, type UprightMode } from './upright.js';

/** Limits of one recipe: masks Lightroom computes take seconds each, and the whole call must end well inside a tool call's time. */
export const RECIPE = { maxMasks: 4, maxComputedMasks: 2 } as const;

/** The order the parts always run in. */
export const RECIPE_ORDER = ['preset', 'upright', 'crop', 'settings', 'masks'] as const;

/** Mask kinds placed on the preview: a crop or Upright in the same recipe moves the preview under them. */
const PLACED_KINDS = new Set(['linear', 'radial', 'brush', 'object']);

const MaskSchema = z.strictObject(MASK_FIELDS);

export const RecipeArgsSchema = z.strictObject({
  id: PhotoIdSchema.describe('Photo id (the #number from list_photos). Best a virtual copy.'),
  preset: z
    .strictObject({
      name: z.string().trim().min(1).max(200).describe('Preset uuid or exact name (see list_presets).'),
      amount: z.number().int().min(0).max(200).optional().describe('Preset amount, 100 = as saved.')
    })
    .optional()
    .describe('1. The preset to start from, as apply_preset.'),
  upright: z
    .enum(Object.keys(UPRIGHT_MODES) as [UprightMode, ...UprightMode[]])
    .optional()
    .describe('2. Upright mode, as set_upright: off, auto, level, vertical or full.'),
  crop: z
    .strictObject(CROP_FIELDS)
    .optional()
    .describe(
      '3. The crop, as set_crop (ratio, angle, horizon, horizonOn, vertical, subject, guide, space, place, scale). Positions are fractions of the ' +
        'preview as it is before this call: with upright, give only ratio, angle and scale (a position would land elsewhere once Upright warps the picture).'
    ),
  set: z.record(z.string(), SettingValueSchema).optional().describe('4. Absolute Develop values by setting name, as set_develop_settings "set".'),
  adjust: z.record(z.string(), z.number()).optional().describe('4. Relative changes by setting name, as set_develop_settings "adjust" (after the preset).'),
  masks: z
    .array(MaskSchema)
    .min(1)
    .max(RECIPE.maxMasks)
    .optional()
    .describe(
      `5. Up to ${RECIPE.maxMasks} new masks, each as create_mask without ids (kind, name, set, curve, amount, invert and its shape), each its own step; ` +
        `at most ${RECIPE.maxComputedMasks} computed by Lightroom (subject, sky, background, people parts, object). Landscape parts (water, architecture, ` +
        'vegetation, ground) take about a minute: create them with create_mask. With crop or upright, only masks without a position ' +
        '(AI kinds, luminance): place gradients, brushes and objects with create_mask after this call, on the new preview.'
    ),
  size: z.number().int().min(256).max(2560).default(1600).describe('Long edge of the render returned at the end.'),
  regions: z
    .array(RegionSchema)
    .max(4)
    .default([])
    .describe('Rectangles of the final render to measure and check, as get_preview regions (fractions of the new preview).'),
  guides: z.array(z.enum(GUIDE_KINDS)).max(3).default([]).describe('Lines drawn over the final render, as get_preview guides.')
});
export type RecipeArgs = z.infer<typeof RecipeArgsSchema>;

type PartName = (typeof RECIPE_ORDER)[number];
type PhotoId = z.infer<typeof PhotoIdSchema>;

export interface RecipePart {
  part: PartName;
  /** "preset", "upright vertical", "mask 2 (sky)"… */
  label: string;
  run: () => Promise<CallToolResult>;
  /** A result that is not an error but did not do the part (a mask Lightroom did not create). */
  missing?: (result: CallToolResult) => string | undefined;
}

export interface PartOutcome {
  part: PartName;
  label: string;
  status: 'applied' | 'failed' | 'not run';
  text?: string;
  error?: { code: string; message: string };
  result?: Record<string, unknown>;
}

const textOf = (result: CallToolResult): string =>
  result.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');

/** A part's own text without its closing undo hint: the recipe says it once for all parts. */
const partText = (result: CallToolResult): string =>
  textOf(result)
    .split('\n')
    .map((line) => line.replace(/\s*Undo in Lightroom: Edit > Undo \(Ctrl\+Z\)\.$/, '').replace(/\s*Undo: Edit > Undo \(Ctrl\+Z\)\.$/, ''))
    .filter((line) => line.trim() !== '')
    .join('\n');

/**
 * Everything that can be refused without Lightroom, before the first write: names of settings and mask adjustments,
 * mask kinds and shapes, the limits, and the positions a crop or Upright would move.
 */
export function checkRecipe(args: RecipeArgs): void {
  const given = RECIPE_ORDER.filter((part) =>
    part === 'settings' ? args.set !== undefined || args.adjust !== undefined : args[part] !== undefined
  );
  if (given.length === 0) {
    throw new LrError('INVALID_PARAMS', 'Nothing to do: give at least one of preset, upright, crop, set, adjust or masks.');
  }
  if (args.set !== undefined || args.adjust !== undefined) {
    const absolute = resolveSettings(args.set ?? {});
    const deltas = resolveDeltas(args.adjust ?? {});
    const both = Object.keys(deltas).filter((key) => absolute.settings[key] !== undefined);
    if (both.length > 0) throw new LrError('INVALID_PARAMS', `${both.join(', ')}: give a setting either in "set" or in "adjust", not both.`);
    if (Object.keys(absolute.settings).length === 0 && Object.keys(deltas).length === 0) {
      throw new LrError('INVALID_PARAMS', 'set and adjust are empty: give at least one setting, or leave them out.');
    }
  }
  if (args.crop && args.upright !== undefined) {
    const placed = (['subject', 'horizon', 'horizonOn', 'vertical', 'place'] as const).filter((key) => args.crop?.[key] !== undefined);
    if (placed.length > 0) {
      throw new LrError(
        'INVALID_PARAMS',
        `crop ${placed.join(', ')} are positions on the current preview, which Upright warps: with upright give only ratio, angle and scale, ` +
          'or place the crop with set_crop after this call, on the new preview.'
      );
    }
  }
  const masks = args.masks ?? [];
  let computed = 0;
  masks.forEach((mask, index) => {
    const which = `masks[${index}] (${mask.kind})`;
    const manual = MANUAL_KINDS[mask.kind];
    if (manual) throw new LrError('INVALID_PARAMS', `${which}: ${manual}`);
    const kind = mask.kind as CreateKind;
    if (isLandscapeKind(kind)) {
      throw new LrError('INVALID_PARAMS', `${which}: Lightroom needs about a minute for a ${kind} mask: create it with create_mask in its own call.`);
    }
    if (PLACED_KINDS.has(kind) && (args.crop || args.upright !== undefined)) {
      throw new LrError(
        'INVALID_PARAMS',
        `${which}: its position is read on the current preview, which the ${args.crop ? 'crop' : 'Upright'} of this recipe changes: ` +
          'create it with create_mask after this call, on the new preview.'
      );
    }
    try {
      checkShape({ ...mask, kind });
      resolveAdjustments(mask.set ?? {}, [] as LocalClamp[]);
      resolveCurves(mask.curve);
    } catch (error) {
      const e = toLrError(error);
      throw new LrError(e.code, `${which}: ${e.message}`);
    }
    if (computedByLightroom(kind)) computed += 1;
  });
  if (computed > RECIPE.maxComputedMasks) {
    throw new LrError(
      'INVALID_PARAMS',
      `${computed} masks computed by Lightroom: at most ${RECIPE.maxComputedMasks} per recipe (a few seconds each). Create the others with create_mask.`
    );
  }
}

/** The parts of a recipe, in order, each running its tool's own code on the one photo. */
function planParts(ctx: ToolContext, session: EditSession, args: RecipeArgs): RecipePart[] {
  const ids: PhotoId[] = [args.id];
  const parts: RecipePart[] = [];
  const preset = args.preset;
  if (preset) {
    parts.push({
      part: 'preset',
      label: `preset "${preset.name}"${preset.amount !== undefined && preset.amount !== 100 ? ` at ${preset.amount}` : ''}`,
      run: () => runApplyPreset(ctx, session, { ids, preset: preset.name, amount: preset.amount })
    });
  }
  const upright = args.upright;
  if (upright !== undefined) {
    parts.push({ part: 'upright', label: `upright ${upright}`, run: () => runSetUpright(ctx, session, { ids, mode: upright }) });
  }
  const crop = args.crop;
  if (crop) {
    parts.push({ part: 'crop', label: `crop ${crop.ratio}`, run: () => runSetCrop(ctx, session, { ...crop, ids }) });
  }
  if (args.set !== undefined || args.adjust !== undefined) {
    const settings = { ids, ...(args.set ? { set: args.set } : {}), ...(args.adjust ? { adjust: args.adjust } : {}) };
    parts.push({ part: 'settings', label: 'Develop settings', run: () => runSetSettings(ctx, session, settings) });
  }
  (args.masks ?? []).forEach((mask, index) => {
    const maskArgs: CreateMaskArgs = { ...mask, ids };
    parts.push({
      part: 'masks',
      label: `mask ${index + 1} (${mask.name ?? mask.kind})`,
      run: () => runCreateMask(ctx, session, maskArgs),
      missing: (result) => {
        const photos = (result.structuredContent as { photos?: unknown[] } | undefined)?.photos;
        return Array.isArray(photos) && photos.length > 0 ? undefined : 'Lightroom did not create the mask (see the text above).';
      }
    });
  });
  return parts;
}

/** Runs the parts in order and stops at the first that fails. Exported for the tests. */
export async function runParts(parts: RecipePart[]): Promise<PartOutcome[]> {
  const outcomes: PartOutcome[] = [];
  let stopped = false;
  for (const part of parts) {
    if (stopped) {
      outcomes.push({ part: part.part, label: part.label, status: 'not run' });
      continue;
    }
    try {
      const result = await part.run();
      const text = partText(result);
      const structured = (result.structuredContent as Record<string, unknown> | undefined) ?? {};
      const missing = result.isError ? text : part.missing?.(result);
      if (missing !== undefined) {
        outcomes.push({ part: part.part, label: part.label, status: 'failed', text, error: { code: 'NOT_APPLIED', message: missing }, result: structured });
        stopped = true;
        continue;
      }
      outcomes.push({ part: part.part, label: part.label, status: 'applied', text, result: structured });
    } catch (error) {
      const e = toLrError(error);
      outcomes.push({ part: part.part, label: part.label, status: 'failed', error: { code: e.code, message: e.message } });
      stopped = true;
    }
  }
  return outcomes;
}

function reportLines(id: PhotoId, outcomes: PartOutcome[]): string[] {
  const applied = outcomes.filter((o) => o.status === 'applied');
  const failed = outcomes.find((o) => o.status === 'failed');
  const notRun = outcomes.filter((o) => o.status === 'not run');
  const lines: string[] = [];
  if (failed) {
    const at = outcomes.indexOf(failed) + 1;
    lines.push(
      `Recipe on #${id} stopped at part ${at} of ${outcomes.length}, ${failed.label}: ${failed.error?.message ?? 'failed'}${failed.error ? ` [${failed.error.code}]` : ''}`
    );
    lines.push(
      applied.length > 0
        ? `Applied before it: ${applied.map((o) => o.label).join(', ')} (each its own step in Lightroom's history; Edit > Undo takes them back one at a time).`
        : 'Nothing was applied.'
    );
    if (notRun.length > 0) lines.push(`Not run: ${notRun.map((o) => o.label).join(', ')}.`);
  } else {
    lines.push(
      `Recipe on #${id}: ${applied.length} part(s) applied in order (${applied.map((o) => o.label).join(', ')}), ` +
        "each its own step in Lightroom's history; Edit > Undo (Ctrl+Z) takes them back one at a time."
    );
  }
  outcomes.forEach((o, index) => {
    if (o.status === 'not run' || o.text === undefined || o.text === '') return;
    lines.push(`— ${index + 1}. ${o.label}:`, o.text);
  });
  return lines;
}

const structuredParts = (outcomes: PartOutcome[]): Array<Record<string, unknown>> =>
  outcomes.map((o) => ({ part: o.part, label: o.label, status: o.status, ...(o.error ? { error: o.error } : {}), ...(o.text ? { text: o.text } : {}), ...(o.result ? { result: o.result } : {}) }));

export function registerRecipeTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'edit_photo',
    {
      title: 'Edit a photo (recipe)',
      description:
        'Applies the base edit of ONE photo in one call, always in this order: 1. preset (name, amount), 2. upright, 3. crop, ' +
        '4. Develop settings (set: absolute values, adjust: changes added after the preset), 5. masks (up to 4, as create_mask). ' +
        'Each part runs the code of its own tool (apply_preset, set_upright, set_crop, set_develop_settings, create_mask): same clamping, ' +
        'guardrails, creative-level report, and one "Claude – before" snapshot before the first change; each part is its own step in ' +
        "Lightroom's history. Everything that can be checked first (setting names, mask kinds and shapes, positions) is checked before anything is written. " +
        'A part that fails stops the recipe: the answer says what was applied, what failed and what was not run. ' +
        'Ends with one exact render of the photo with its statistics and checks (regions to measure a face, a sky or the sea; guides to judge the crop): ' +
        'look at it before the next step. Positions (crop subject or horizon, gradients, brushes) are fractions of the preview as it is before the call. ' +
        `No dry run: use the separate tools' dry_run to try a part. ${HANDS_OFF}`,
      inputSchema: RecipeArgsSchema,
      annotations: { title: 'Edit a photo (recipe)', ...WRITE }
    },
    async (args) => {
      try {
        checkRecipe(args);
        // A PSD or TIFF takes only the crop, the vignette and the grain: said before any part is written.
        const settingNames = [...Object.keys(args.set ?? {}), ...Object.keys(args.adjust ?? {})];
        if (args.preset || args.upright !== undefined || (args.masks ?? []).length > 0 || settingNames.length > 0) {
          await refuseGradeOnRendered(ctx, [args.id], 'This recipe', async () => [
            ...(args.preset ? [`the preset "${args.preset.name}"`] : []),
            ...(args.upright !== undefined ? ['Upright'] : []),
            ...gradingLabels(Object.keys(resolveSettings(args.set ?? {}).settings)),
            ...gradingLabels(Object.keys(resolveDeltas(args.adjust ?? {}))),
            ...((args.masks ?? []).length > 0 ? ['masks'] : [])
          ]);
        }
        // A crop is planned before anything is written: an impossible crop then stops the recipe while it is still whole.
        if (args.crop) await runSetCrop(ctx, session, { ...args.crop, ids: [args.id], dry_run: true });
      } catch (error) {
        return errorResult(error, ctx.log);
      }

      const outcomes = await runParts(planParts(ctx, session, args));
      const lines = reportLines(args.id, outcomes);
      const failed = outcomes.find((o) => o.status === 'failed');
      const structured: Record<string, unknown> = {
        id: args.id,
        completed: failed === undefined,
        applied: outcomes.filter((o) => o.status === 'applied').map((o) => o.label),
        ...(failed ? { failed: { label: failed.label, ...failed.error } } : {}),
        notRun: outcomes.filter((o) => o.status === 'not run').map((o) => o.label),
        parts: structuredParts(outcomes)
      };
      if (failed) {
        return { isError: true, content: [{ type: 'text', text: lines.join('\n') }], structuredContent: structured };
      }

      try {
        const preview = await previewResult(
          ctx,
          PreviewArgsSchema.parse({ id: args.id, size: args.size, stats: true, regions: args.regions, guides: args.guides })
        );
        const previewStructured = (preview.structuredContent as Record<string, unknown> | undefined) ?? {};
        return {
          content: [{ type: 'text', text: lines.join('\n') }, ...preview.content],
          structuredContent: { ...structured, preview: previewStructured }
        };
      } catch (error) {
        lines.push(`The recipe was applied, but the render could not be made (${toLrError(error).message}): call get_preview with stats.`);
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: structured };
      }
    }
  );
}
