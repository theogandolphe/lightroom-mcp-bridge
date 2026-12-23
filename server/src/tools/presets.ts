import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { GROUPS, LOOK_GROUPS, type Group } from '../params/definitions.js';
import { checkGuardrails, warningText } from '../params/guardrails.js';
import { checkValue, findParam, keysOfGroups, labelOf, parseGroups, resolveParam, sameValue, type Clamped } from '../params/params.js';
import { buildPresetXmp, derivePresetXmp, presetFileName } from '../params/xmp.js';
import { EditSession } from '../session.js';
import { recordStarted } from '../runs/started.js';
import { beyondLevel, levelReport } from '../style/levels.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, READ_ONLY, textResult, UNDO_HINT, WRITE, type ToolContext, snapshotLine } from './context.js';
import { AppliedRowSchema, asRecord, changeLines, groupedLines, groupSettings, readSettings } from './develop.js';
import { gradingLabels, refuseGradeOnRendered } from './rendered.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const TIMEOUT_MS = 45_000;
const MAX_PHOTOS = 50;
const DETAILED_PHOTOS = 5;

/** Groups copied by sync_settings when none are given: the look, not what belongs to each photo. */
export const DEFAULT_SYNC_GROUPS: readonly Group[] = GROUPS.filter(
  (g) => !['whiteBalance', 'exposure', 'crop', 'transform', 'lens', 'detail', 'masks', 'other'].includes(g)
);

const PresetRowSchema = z.looseObject({
  uuid: z.string(),
  name: z.string(),
  folder: z.string(),
  user: z.boolean().optional()
});
const PresetListSchema = z.looseObject({
  presets: z.array(PresetRowSchema),
  total: z.number(),
  truncated: z.boolean().optional(),
  userDir: z.string().optional()
});
const PresetSchema = z.looseObject({
  uuid: z.string(),
  name: z.string(),
  folder: z.string().optional(),
  file: z.string().optional(),
  settings: z.record(z.string(), z.unknown()),
  content: z.string().optional()
});
const ApplyPresetSchema = z.looseObject({
  photos: z.array(AppliedRowSchema),
  preset: z.looseObject({ uuid: z.string(), name: z.string(), folder: z.string().optional() }),
  amount: z.number().optional(),
  snapshots: z.number().optional(),
  historyName: z.string().optional()
});
const ApplySettingsSchema = z.looseObject({
  photos: z.array(AppliedRowSchema),
  historyName: z.string().optional(),
  snapshots: z.number().optional()
});
const WrittenSchema = z.looseObject({ path: z.string(), bytes: z.number() });

type PresetInfo = z.infer<typeof PresetSchema>;
type PhotoId = z.infer<typeof PhotoIdSchema>;

function fixApplied(raw: unknown): Record<string, unknown> {
  const data = asRecord(raw);
  if (Array.isArray(data.photos)) {
    data.photos = data.photos.map((p) => ({ ...asRecord(p), before: asRecord(asRecord(p).before), applied: asRecord(asRecord(p).applied) }));
  }
  return data;
}

export async function getPreset(ctx: ToolContext, preset: string, includeFile = false): Promise<PresetInfo> {
  const raw = asRecord(await ctx.client.request('get_preset', { preset, includeFile }, { timeoutMs: TIMEOUT_MS }));
  raw.settings = asRecord(raw.settings);
  return parsePluginResult(PresetSchema, raw, 'get_preset');
}

/** Only plain values: what a readback can compare. */
function scalarKeys(settings: Record<string, unknown>): string[] {
  return Object.keys(settings).filter((key) => {
    const value = settings[key];
    return typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean';
  });
}

/** Checks the values given to save_preset (names or aliases → settings keys, clamped). */
function resolveChanges(changes: Record<string, unknown>): { changes: Record<string, unknown>; clamped: Clamped[] } {
  const out: Record<string, unknown> = {};
  const clamped: Clamped[] = [];
  for (const [name, value] of Object.entries(changes)) {
    const def = resolveParam(name);
    if (['whiteBalance', 'exposure', 'crop', 'masks'].includes(def.group)) {
      throw new LrError('INVALID_PARAMS', `${def.key} does not belong in a look preset (white balance, exposure, crop and masks stay per photo).`);
    }
    out[def.key] = checkValue(def, value, clamped);
  }
  return { changes: out, clamped };
}

/** Arguments of apply_preset (also built by edit_photo). */
export interface ApplyPresetArgs {
  ids: PhotoId[];
  preset: string;
  amount?: number | undefined;
  dry_run?: boolean | undefined;
}

/** apply_preset: a dry run, or the write with its readback, guardrails, creative-level report and snapshot line. Throws on failure. */
export async function runApplyPreset(ctx: ToolContext, session: EditSession, args: ApplyPresetArgs): Promise<CallToolResult> {
  if (args.dry_run) {
    const preset = await getPreset(ctx, args.preset);
    // Only Develop settings: a preset also holds file details (Version…).
    const keys = scalarKeys(preset.settings).filter((key) => findParam(key) !== undefined);
    const rows = await readSettings(ctx, args.ids, keys);
    const lines = [`Dry run: nothing was written. Preset "${preset.name}" would change (at amount 100):`];
    for (const row of rows.slice(0, DETAILED_PHOTOS)) {
      lines.push(photoLine(row), ...changeLines(keys, row.settings, preset.settings));
    }
    const warnings = warningText(checkGuardrails(preset.settings));
    if (warnings) lines.push(warnings);
    lines.push(...levelReport(rows.map((row) => ({ id: row.id, style: row.style, beyond: beyondLevel(row.style, preset.settings) })), true));
    return textResult(lines.join('\n'), { dryRun: true, preset: { uuid: preset.uuid, name: preset.name }, photos: rows });
  }
  await refuseGradeOnRendered(ctx, args.ids, `The preset "${args.preset}"`, async () => gradingLabels(Object.keys((await getPreset(ctx, args.preset)).settings).filter((key) => findParam(key) !== undefined)));
  const snapshotIds = session.pending(args.ids);
  const snapshotName = session.snapshotName();
  const payload: Record<string, unknown> = { ids: args.ids, preset: args.preset };
  if (args.amount !== undefined) payload.amount = args.amount;
  if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
  const raw = await ctx.client.request('apply_preset', payload, { timeoutMs: TIMEOUT_MS });
  const data = parsePluginResult(ApplyPresetSchema, fixApplied(raw), 'apply_preset');
  session.mark(args.ids);
  // The gate later tells a panel worked for the picture from one left as this preset set it.
  await recordStarted(ctx.config.home, data.photos.map((row) => row.id), data.preset.name).catch(() => undefined);
  const amount = args.amount === undefined || args.amount === 100 ? '' : ` at ${args.amount}`;
  const step = data.historyName ? ` — history step "${data.historyName}"` : '';
  const lines = [`Preset "${data.preset.name}"${amount} applied to ${data.photos.length} photo(s)${step}.`];
  for (const row of data.photos.slice(0, DETAILED_PHOTOS)) {
    lines.push(photoLine(row), ...changeLines(Object.keys(row.applied), row.before, row.applied));
  }
  if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
  const first = data.photos[0];
  const warnings = first ? warningText(checkGuardrails(first.applied)) : '';
  if (warnings) lines.push(warnings);
  lines.push(...levelReport(data.photos.map((row) => ({ id: row.id, style: row.style, beyond: beyondLevel(row.style, row.applied) }))));
  if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
  lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
  return textResult(lines.join('\n'), data as Record<string, unknown>);
}

export function registerPresetTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'list_presets',
    {
      title: 'List Develop presets',
      description:
        "Lists the Develop presets of the Presets panel with their uuid. Without a filter: the user's own presets in full, and the other folders " +
        "(Adobe's) with their size. With a filter: every preset whose name or folder contains the text.",
      inputSchema: z.strictObject({
        filter: z.string().trim().max(100).optional().describe('Text to look for in the preset or folder name.')
      }),
      annotations: { title: 'List Develop presets', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('list_presets', args.filter ? { filter: args.filter } : {}, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(PresetListSchema, raw, 'list_presets');
        const byFolder = new Map<string, z.infer<typeof PresetRowSchema>[]>();
        for (const preset of data.presets) {
          const list = byFolder.get(preset.folder) ?? [];
          list.push(preset);
          byFolder.set(preset.folder, list);
        }
        const lines: string[] = [];
        if (data.total === 0) lines.push(args.filter ? `No preset matches "${args.filter}".` : 'No Develop presets found.');
        const others: string[] = [];
        for (const [folder, presets] of byFolder) {
          const full = Boolean(args.filter) || presets.some((p) => p.user);
          if (full) {
            lines.push(`${folder}${presets.some((p) => p.user) ? ' (your presets)' : ''}`);
            for (const preset of presets) lines.push(`  ${preset.name}  — uuid ${preset.uuid}`);
          } else {
            others.push(`${folder} (${presets.length})`);
          }
        }
        if (others.length > 0) lines.push(`Other folders (use a filter to list their presets): ${others.join(', ')}.`);
        if (data.truncated) lines.push('(list truncated: use a filter)');
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'get_preset',
    {
      title: 'Read a Develop preset',
      description:
        'Shows the settings stored in a Develop preset (by uuid or exact name), grouped like the Develop panels, with the guardrails ' +
        'of the lightroom-pro-edit skill that it breaks (warmth stacked, cyan blues, a matte curve floor). Read-only.',
      inputSchema: z.strictObject({ preset: z.string().trim().min(1).max(200).describe('Preset uuid or exact name (see list_presets).') }),
      annotations: { title: 'Read a Develop preset', ...READ_ONLY }
    },
    async (args) => {
      try {
        const preset = await getPreset(ctx, args.preset);
        const { lines } = groupedLines(groupSettings(preset.settings, GROUPS.filter((g) => g !== 'other')), false);
        const warnings = warningText(checkGuardrails(preset.settings));
        const text = [
          `${preset.name}  (${preset.folder ?? '?'}, uuid ${preset.uuid})`,
          ...lines,
          ...(warnings ? [warnings] : [])
        ].join('\n');
        return textResult(text, { ...preset, warnings: checkGuardrails(preset.settings) });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'apply_preset',
    {
      title: 'Apply a Develop preset',
      description:
        'Applies a Develop preset (by uuid or exact name) to 1 to 50 photos, at an amount from 0 to 200 (100 = as saved). ' +
        "The amount scales each slider of the preset toward its default (50 = half the preset's value, not halfway from the photo's current value); " +
        'calibration is applied at 100% whatever the amount. ' +
        'Returns the settings that changed and the guardrails the result breaks (warmth, blues, black point). A snapshot is taken before the first change to a photo in a session. ' +
        `${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        preset: z.string().trim().min(1).max(200).describe('Preset uuid or exact name (see list_presets).'),
        amount: z.number().int().min(0).max(200).optional().describe('Preset amount, 100 = as saved.'),
        dry_run: z.boolean().default(false).describe('Only report what would change at amount 100; nothing is written.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Apply a Develop preset', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        return await runApplyPreset(ctx, session, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );

  server.registerTool(
    'sync_settings',
    {
      title: 'Copy settings to other photos',
      description:
        'Copies the Develop settings of one photo to 1 to 50 others, group by group (like Sync in Lightroom). ' +
        `Default groups: ${DEFAULT_SYNC_GROUPS.join(', ')} — the look, without white balance, exposure, crop, transform, lens or detail, which stay per photo. ` +
        `Groups: ${GROUPS.filter((g) => g !== 'masks' && g !== 'other').join(', ')}. Masks are never copied. ` +
        `A snapshot is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        from: PhotoIdSchema.describe('Photo whose settings are copied.'),
        to: z.array(PhotoIdSchema).min(1).max(MAX_PHOTOS).describe('Photos that receive them.'),
        groups: z.array(z.string()).max(GROUPS.length).optional().describe('Groups to copy (default: the look).'),
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.')
      }),
      annotations: { title: 'Copy settings to other photos', ...WRITE }
    },
    async (args) => {
      try {
        const groups = args.groups ? parseGroups(args.groups) : [...DEFAULT_SYNC_GROUPS];
        if (groups.includes('masks')) throw new LrError('INVALID_PARAMS', 'Masks cannot be copied with sync_settings: they would replace the masks of the target photos.');
        if (groups.includes('other')) throw new LrError('INVALID_PARAMS', 'The group "other" cannot be copied.');
        const targets = args.to.filter((id) => String(id) !== String(args.from));
        if (targets.length === 0) throw new LrError('INVALID_PARAMS', 'Give at least one target photo other than the source.');
        const [source] = await readSettings(ctx, [args.from]);
        if (!source) throw new LrError('NOT_FOUND', `Photo ${args.from} not found.`);
        const wanted = new Set(keysOfGroups(groups));
        const settings = Object.fromEntries(Object.entries(source.settings).filter(([key]) => wanted.has(key)));
        if (Object.keys(settings).length === 0) throw new LrError('INVALID_PARAMS', 'The source photo has no settings in these groups.');
        const compared = scalarKeys(settings);
        const historyName = `Claude – sync ${groups.join(', ')} from #${source.id}`.slice(0, 120);

        if (args.dry_run) {
          const rows = await readSettings(ctx, targets, compared);
          const lines = [`Dry run: nothing was written. ${Object.keys(settings).length} setting(s) of ${photoLine(source)} would be copied (${groups.join(', ')}):`];
          for (const row of rows.slice(0, DETAILED_PHOTOS)) lines.push(photoLine(row), ...changeLines(compared, row.settings, settings));
          return textResult(lines.join('\n'), { dryRun: true, groups, settings, photos: rows });
        }

        await refuseGradeOnRendered(ctx, targets, `The settings of #${source.id} (${groups.join(', ')})`, gradingLabels(Object.keys(settings)));
        const snapshotIds = session.pending(targets);
        const snapshotName = session.snapshotName();
        const payload: Record<string, unknown> = { items: targets.map((id) => ({ id, settings })), historyName };
        if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
        const raw = await ctx.client.request('apply_settings', payload, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(ApplySettingsSchema, fixApplied(raw), 'apply_settings');
        session.mark(targets);
        const lines = [`${Object.keys(settings).length} setting(s) copied from ${photoLine(source)} (${groups.join(', ')}) to ${data.photos.length} photo(s).`];
        let missed = 0;
        for (const [index, row] of data.photos.entries()) {
          if (compared.some((key) => !sameValue(settings[key], row.applied[key]))) missed += 1;
          if (index < DETAILED_PHOTOS) lines.push(photoLine(row), ...changeLines(compared, row.before, row.applied));
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (missed > 0) lines.push(`${missed} photo(s) do not show exactly the source values: check them with get_develop_settings.`);
        lines.push(...levelReport(data.photos.map((row) => ({ id: row.id, style: row.style, beyond: beyondLevel(row.style, row.applied) }))));
        if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
        lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { groups, historyName: data.historyName, photos: data.photos });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'save_preset',
    {
      title: 'Save a new Develop preset',
      description:
        'Saves a NEW Develop preset in the user\'s Camera Raw presets folder; it appears in the Presets panel after Lightroom is restarted. ' +
        'Either from a base preset with some values changed (exact copy otherwise: profile, curves…), or from a photo\'s settings ' +
        `(default groups: ${LOOK_GROUPS.join(', ')} — never white balance, exposure, crop, transform, lens, detail or masks). ` +
        'Never replaces an existing preset or file: an existing name is refused. Reports the guardrails the preset breaks (warmth, blues, black point). ' +
        'Use dry_run first to check the content.',
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(100).describe('Name of the new preset, e.g. "Travel 26 - 1 Warm Base v3".'),
        group: z.string().trim().min(1).max(100).default('Claude').describe('Preset group (folder in the Presets panel).'),
        basePreset: z.string().trim().max(200).optional().describe('Uuid or exact name of the preset to start from.'),
        fromPhoto: PhotoIdSchema.optional().describe('Photo whose settings are saved (instead of basePreset).'),
        groups: z.array(z.string()).max(GROUPS.length).optional().describe('With fromPhoto: groups to save (default: the look).'),
        changes: z
          .record(z.string(), z.union([z.number(), z.string(), z.boolean(), z.array(z.number())]))
          .optional()
          .describe('Values changed from the base (names or aliases, e.g. {"Highlight saturation": 10, "Calibration red hue": 5}).'),
        dry_run: z.boolean().default(false).describe('Build the preset and report it without writing the file.')
      }),
      annotations: { title: 'Save a new Develop preset', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        if (Boolean(args.basePreset) === (args.fromPhoto !== undefined)) {
          throw new LrError('INVALID_PARAMS', 'Give either basePreset or fromPhoto.');
        }
        const fileName = presetFileName(args.name);
        const existing = parsePluginResult(PresetListSchema, await ctx.client.request('list_presets', { filter: args.name }, { timeoutMs: TIMEOUT_MS }), 'list_presets');
        const clash = existing.presets.find((p) => p.name.toLowerCase() === args.name.toLowerCase());
        if (clash) {
          throw new LrError('INVALID_PARAMS', `A preset named "${clash.name}" already exists (folder "${clash.folder}"). Existing presets are never replaced: choose another name.`);
        }
        const { changes, clamped } = resolveChanges(args.changes ?? {});

        let xmp: string;
        let finalSettings: Record<string, unknown>;
        let summary: string[];
        if (args.basePreset) {
          const base = await getPreset(ctx, args.basePreset, true);
          if (!base.content) throw new LrError('NOT_FOUND', `The file of preset "${base.name}" could not be read.`);
          const derived = derivePresetXmp(base.content, { name: args.name, group: args.group, changes });
          xmp = derived.xmp;
          finalSettings = { ...base.settings, ...changes };
          summary = [
            `Based on "${base.name}" (${base.folder ?? '?'}); everything else is copied unchanged.`,
            ...Object.entries(derived.changed).map(([key, c]) => `  ${labelOf(key)} (${key}): ${c.from ?? '(not set)'} → ${c.to}`)
          ];
        } else {
          const groups = args.groups ? parseGroups(args.groups) : [...LOOK_GROUPS];
          const forbidden = groups.filter((g) => ['whiteBalance', 'exposure', 'crop', 'masks', 'other'].includes(g));
          if (forbidden.length > 0) throw new LrError('INVALID_PARAMS', `These groups stay per photo and are not saved in a preset: ${forbidden.join(', ')}.`);
          const [photo] = await readSettings(ctx, [args.fromPhoto as number | string]);
          if (!photo) throw new LrError('NOT_FOUND', `Photo ${args.fromPhoto} not found.`);
          const wanted = new Set(keysOfGroups(groups).filter((key) => key !== 'CameraProfile'));
          const settings = Object.fromEntries(Object.entries(photo.settings).filter(([key]) => wanted.has(key)));
          if (typeof photo.settings.ProcessVersion === 'string') settings.ProcessVersion = photo.settings.ProcessVersion;
          Object.assign(settings, changes);
          const built = buildPresetXmp({ name: args.name, group: args.group, settings });
          xmp = built.xmp;
          finalSettings = settings;
          summary = [
            `From ${photoLine(photo)}: ${built.written.length} setting(s) (${groups.join(', ')}).`,
            ...(Object.keys(changes).length > 0 ? [`  Changed from the photo: ${Object.keys(changes).join(', ')}`] : []),
            ...(built.skipped.length > 0 ? [`  Left out (not storable as a preset value): ${built.skipped.join(', ')}`] : [])
          ];
        }

        const warnings = checkGuardrails(finalSettings);
        const lines = [...summary];
        if (clamped.length > 0) lines.push(`Clamped to the slider limits: ${clamped.map((c) => `${c.key} ${c.requested} → ${c.used}`).join('; ')}.`);
        if (warnings.length > 0) lines.push(warningText(warnings));
        else lines.push('Guardrails (warmth, blues, black point): all respected.');

        if (args.dry_run) {
          lines.unshift(`Dry run: preset "${args.name}" (group "${args.group}") was built but not written (file ${fileName}, ${xmp.length} bytes).`);
          return textResult(lines.join('\n'), { dryRun: true, name: args.name, group: args.group, fileName, xmp, warnings });
        }
        const written = parsePluginResult(
          WrittenSchema,
          await ctx.client.request('write_preset_file', { fileName, content: xmp, presetName: args.name }, { timeoutMs: TIMEOUT_MS }),
          'write_preset_file'
        );
        lines.unshift(
          `Preset "${args.name}" saved in group "${args.group}": ${written.path}.`,
          'It appears in the Presets panel after Lightroom is restarted (File > Exit, then open Lightroom again).'
        );
        return textResult(lines.join('\n'), { name: args.name, group: args.group, path: written.path, warnings });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
