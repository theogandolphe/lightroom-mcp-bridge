import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { GROUP_LABELS, GROUPS, PARAMS, type Group, type ParamDef } from '../params/definitions.js';
import {
  applyDeltas,
  findParam,
  formatValue,
  groupOf,
  labelOf,
  parseGroups,
  rangeOf,
  resolveDeltas,
  resolveParam,
  resolveSettings,
  sameValue,
  summarize,
  type Clamped,
  type Settings
} from '../params/params.js';
import { RANGE_TABLE } from '../params/ranges.generated.js';
import { gradingLabels, refuseGradeOnRendered } from './rendered.js';
import { EditSession } from '../session.js';
import { beyondLevel, levelReport } from '../style/levels.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, READ_ONLY, textResult, UNDO_HINT, WRITE, type ToolContext, snapshotLine } from './context.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const READ_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 45_000;
const READ_CHUNK = 20;
export const MAX_WRITE_PHOTOS = 50;
/** Photos detailed in the text of a write result; the structured result always has them all. */
export const DETAILED_PHOTOS = 10;

/** Groups shown by get_develop_settings when none is asked for. */
const DEFAULT_GROUPS: readonly Group[] = GROUPS.filter((g) => g !== 'masks' && g !== 'other');

const SettingsRowSchema = PhotoRowSchema.extend({
  masks: z.number().optional(),
  settings: z.record(z.string(), z.unknown())
});
const SettingsListSchema = z.looseObject({ photos: z.array(SettingsRowSchema) });
type SettingsRow = z.infer<typeof SettingsRowSchema>;

export const AppliedRowSchema = PhotoRowSchema.extend({
  before: z.record(z.string(), z.unknown()),
  applied: z.record(z.string(), z.unknown())
});
const ApplyResultSchema = z.looseObject({
  photos: z.array(AppliedRowSchema),
  historyName: z.string().optional(),
  snapshots: z.number().optional(),
  settled: z.boolean().optional(),
  waitedMs: z.number().optional()
});

type PhotoId = z.infer<typeof PhotoIdSchema>;

/** The plugin encodes an empty Lua table as `[]`: a photo without the asked keys gives `settings: []`. */
export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Reads develop settings from the plugin, 20 photos per call. */
export async function readSettings(ctx: ToolContext, ids: readonly PhotoId[], keys?: readonly string[]): Promise<SettingsRow[]> {
  const rows: SettingsRow[] = [];
  for (let i = 0; i < ids.length; i += READ_CHUNK) {
    const payload: Record<string, unknown> = { ids: ids.slice(i, i + READ_CHUNK) };
    if (keys && keys.length > 0) payload.keys = keys;
    const raw = await ctx.client.request('get_develop_settings', payload, { timeoutMs: READ_TIMEOUT_MS });
    const fixed = asRecord(raw);
    if (Array.isArray(fixed.photos)) {
      fixed.photos = fixed.photos.map((p) => ({ ...asRecord(p), settings: asRecord(asRecord(p).settings) }));
    }
    rows.push(...parsePluginResult(SettingsListSchema, fixed, 'get_develop_settings').photos);
  }
  return rows;
}

function isDefault(key: string, value: unknown): boolean {
  const def = findParam(key);
  const range = def ? rangeOf(def) : undefined;
  return typeof value === 'number' && range?.default !== undefined && sameValue(value, range.default);
}

/** Settings of one photo grouped for reading: `{ tone: { Contrast2012: 15, … }, … }`. */
export function groupSettings(settings: Record<string, unknown>, groups: readonly Group[]): Partial<Record<Group, Record<string, unknown>>> {
  const out: Partial<Record<Group, Record<string, unknown>>> = {};
  const order = new Map(PARAMS.map((p, index) => [p.key, index]));
  const keys = Object.keys(settings).sort(
    (a, b) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b)
  );
  for (const key of keys) {
    const group = groupOf(key);
    if (!groups.includes(group)) continue;
    (out[group] ??= {})[key] = settings[key];
  }
  return out;
}

/** One line per group: `  Tone: Contrast +15, Shadows +35`. Returns the lines and how many defaults were hidden. */
export function groupedLines(grouped: Partial<Record<Group, Record<string, unknown>>>, hideDefaults: boolean): { lines: string[]; hidden: number } {
  const lines: string[] = [];
  let hidden = 0;
  for (const group of GROUPS) {
    const values = grouped[group];
    if (!values) continue;
    const parts: string[] = [];
    for (const [key, value] of Object.entries(values)) {
      if (hideDefaults && isDefault(key, value)) {
        hidden += 1;
        continue;
      }
      parts.push(`${labelOf(key)} ${formatValue(key, value)}`);
    }
    if (parts.length > 0) lines.push(`  ${GROUP_LABELS[group]}: ${parts.join(', ')}`);
  }
  return { lines, hidden };
}

function settingsText(row: SettingsRow, grouped: Partial<Record<Group, Record<string, unknown>>>, hideDefaults: boolean): string {
  const { lines, hidden } = groupedLines(grouped, hideDefaults);
  const out = [photoLine(row), ...lines];
  if (row.masks) out.push(`  Masks: ${row.masks}`);
  if (hidden > 0) out.push(`  (${hidden} slider(s) at their default value not shown)`);
  return out.join('\n');
}

function rangeText(def: ParamDef): string {
  const range = rangeOf(def);
  const name = def.label === def.key ? def.key : `${def.key} (${def.label})`;
  if (def.type !== 'number') {
    const kind = def.values ? `one of: ${def.values.join(', ')}` : def.type === 'curve' ? 'curve points [x1, y1, x2, y2, …], 0–255' : def.type;
    return `${name}: ${kind}${def.writable ? '' : ' — read-only'}`;
  }
  const limits = range ? `${range.min} to ${range.max}` + (range.default === undefined ? '' : `, default ${range.default}`) : 'range unknown';
  return `${name}: ${limits}${def.writable ? '' : ' — read-only here'}`;
}

export function clampText(c: Clamped): string {
  return `${labelOf(c.key)} ${formatValue(c.key, c.requested)} → ${formatValue(c.key, c.used)} (range ${c.min} to ${c.max})`;
}

interface Planned {
  id: PhotoId;
  settings: Settings;
  clamped: Clamped[];
}

const PARAM_ORDER = new Map(PARAMS.map((p, index) => [p.key, index]));

/** One line per setting that changes (panel order); settings already at the target value are counted, not listed. */
export function changeLines(keys: readonly string[], before: Record<string, unknown>, after: Record<string, unknown>, requested?: Settings): string[] {
  const sorted = [...keys].sort((a, b) => (PARAM_ORDER.get(a) ?? 1e6) - (PARAM_ORDER.get(b) ?? 1e6) || a.localeCompare(b));
  const lines: string[] = [];
  let unchanged = 0;
  for (const key of sorted) {
    const missed = requested !== undefined && !sameValue(requested[key], after[key]);
    if (!missed && sameValue(before[key], after[key])) {
      unchanged += 1;
      continue;
    }
    let line = `  ${labelOf(key)}: ${formatValue(key, before[key])} → ${formatValue(key, after[key])}`;
    if (missed) line += `  (requested ${formatValue(key, requested?.[key])}: Lightroom kept another value)`;
    lines.push(line);
  }
  if (unchanged > 0) lines.push(`  (${unchanged} setting(s) already at that value)`);
  return lines;
}

/** One write through the plugin's apply_settings: automatic snapshot, one history step, readback. Keys are Lightroom's own. */
export async function applyRawSettings(
  ctx: ToolContext,
  session: EditSession,
  items: ReadonlyArray<{ id: PhotoId; settings: Record<string, unknown> }>,
  historyName: string
): Promise<{ data: z.infer<typeof ApplyResultSchema>; snapshotName: string }> {
  const ids = items.map((item) => item.id);
  const snapshotIds = session.pending(ids);
  const snapshotName = session.snapshotName();
  const payload: Record<string, unknown> = { items, historyName };
  if (snapshotIds.length > 0) {
    payload.snapshotIds = snapshotIds;
    payload.snapshotName = snapshotName;
  }
  const raw = await ctx.client.request('apply_settings', payload, { timeoutMs: WRITE_TIMEOUT_MS });
  const fixed = asRecord(raw);
  if (Array.isArray(fixed.photos)) {
    fixed.photos = fixed.photos.map((p) => ({ ...asRecord(p), before: asRecord(asRecord(p).before), applied: asRecord(asRecord(p).applied) }));
  }
  const data = parsePluginResult(ApplyResultSchema, fixed, 'apply_settings');
  session.mark(ids);
  return { data, snapshotName };
}

/** One absolute value of set_develop_settings (and of edit_photo's "set"): a slider, a name, a switch or a curve. */
export const SettingValueSchema = z.union([z.number(), z.string(), z.boolean(), z.array(z.number()), z.array(z.array(z.number()))]);

export interface SetArgs {
  ids: PhotoId[];
  set?: Record<string, unknown>;
  adjust?: Record<string, number>;
  dry_run?: boolean;
}

/** Shared by set_develop_settings and reset_settings: checks, optional dry run, write, readback report. */
export async function runSetSettings(ctx: ToolContext, session: EditSession, args: SetArgs, historyOverride?: string): Promise<CallToolResult> {
    const absolute = resolveSettings(args.set ?? {});
    const deltas = resolveDeltas(args.adjust ?? {});
    const both = Object.keys(deltas).filter((key) => absolute.settings[key] !== undefined);
    if (both.length > 0) {
      throw new LrError('INVALID_PARAMS', `${both.join(', ')}: give a setting either in "set" or in "adjust", not both.`);
    }
    const deltaKeys = Object.keys(deltas);
    if (Object.keys(absolute.settings).length === 0 && deltaKeys.length === 0) {
      throw new LrError('INVALID_PARAMS', 'Nothing to change: give at least one setting in "set" or "adjust".');
    }
    // A reset (historyOverride) may take a grade off a PSD or TIFF; nothing may put one on.
    if (historyOverride === undefined) {
      await refuseGradeOnRendered(ctx, args.ids, 'These Develop settings', gradingLabels([...Object.keys(absolute.settings), ...deltaKeys]));
    }

    // Current values are only needed for relative changes and for a dry run.
    let current: SettingsRow[] | undefined;
    if (deltaKeys.length > 0 || args.dry_run) {
      current = await readSettings(ctx, args.ids, [...Object.keys(absolute.settings), ...deltaKeys]);
    }
    const planned: Planned[] = args.ids.map((id, index) => {
      if (deltaKeys.length === 0) return { id, settings: { ...absolute.settings }, clamped: absolute.clamped };
      const relative = applyDeltas(current?.[index]?.settings ?? {}, deltas);
      // An explicit white balance preset in "set" wins over the "Custom" added for a relative temperature.
      const settings = { ...relative.settings, ...absolute.settings };
      return { id, settings, clamped: [...absolute.clamped, ...relative.clamped] };
    });

    const what = [
      summarize(absolute.settings, 3),
      ...deltaKeys.slice(0, 3).map((key) => `${labelOf(key)} by ${(deltas[key] as number) > 0 ? '+' : ''}${deltas[key]}`)
    ]
      .filter(Boolean)
      .join(', ');
    const historyName = (historyOverride ?? `Claude – ${what}`).slice(0, 120);
    const clampNotes = (list: Clamped[]): string[] => [...new Set(list.map(clampText))];

    if (args.dry_run) {
      const lines = [`Dry run: nothing was written. ${planned.length} photo(s) would change (history step "${historyName}").`];
      planned.slice(0, DETAILED_PHOTOS).forEach((plan, index) => {
        const row = current?.[index];
        if (row) lines.push(photoLine(row));
        lines.push(...changeLines(Object.keys(plan.settings), row?.settings ?? {}, plan.settings));
      });
      if (planned.length > DETAILED_PHOTOS) lines.push(`… and ${planned.length - DETAILED_PHOTOS} more photo(s) (see the structured result).`);
      const clamped = clampNotes(planned.flatMap((p) => p.clamped));
      if (clamped.length > 0) lines.push(`Clamped to the slider limits: ${clamped.join('; ')}.`);
      lines.push(
        ...levelReport(
          planned.map((plan, index) => ({
            id: current?.[index]?.id ?? plan.id,
            style: current?.[index]?.style,
            beyond: beyondLevel(current?.[index]?.style, plan.settings)
          })),
          true
        )
      );
      return textResult(lines.join('\n'), {
        dryRun: true,
        historyName,
        photos: planned.map((plan, index) => ({
          id: current?.[index]?.id ?? plan.id,
          before: current?.[index]?.settings ?? {},
          planned: plan.settings,
          clamped: plan.clamped
        }))
      });
    }

    const { data, snapshotName } = await applyRawSettings(
      ctx,
      session,
      planned.map((plan) => ({ id: plan.id, settings: plan.settings })),
      historyName
    );

    let different = 0;
    const photos = data.photos.map((row, index) => {
      const requested = planned[index]?.settings ?? {};
      const mismatches = Object.keys(requested).filter((key) => !sameValue(requested[key], row.applied[key]));
      if (mismatches.length > 0) different += 1;
      // Only what this write set counts against the level: older values are not this edit's doing.
      const written = Object.fromEntries(Object.keys(requested).map((key) => [key, row.applied[key]]));
      return { ...row, requested, mismatches, clamped: planned[index]?.clamped ?? [], beyond: beyondLevel(row.style, written) };
    });

    const lines = [`${data.photos.length} photo(s) changed — history step "${data.historyName ?? historyName}".`];
    photos.slice(0, DETAILED_PHOTOS).forEach((row) => {
      lines.push(photoLine(row), ...changeLines(Object.keys(row.requested), row.before, row.applied, row.requested));
    });
    if (photos.length > DETAILED_PHOTOS) lines.push(`… and ${photos.length - DETAILED_PHOTOS} more photo(s) (see the structured result).`);
    const clamped = clampNotes(planned.flatMap((p) => p.clamped));
    if (clamped.length > 0) lines.push(`Clamped to the slider limits: ${clamped.join('; ')}.`);
    const customWb =
      absolute.added.includes('WhiteBalance') ||
      (absolute.settings.WhiteBalance === undefined && (deltas.Temperature !== undefined || deltas.Tint !== undefined));
    if (customWb) lines.push('White balance preset set to Custom (needed for a hand-set temperature or tint).');
    if (different > 0) {
      lines.push(
        `${different} photo(s) do not show exactly the requested values` +
          (data.settled === false ? ' (Lightroom had not finished after 2 s: read them again with get_develop_settings).' : '.')
      );
    }
    lines.push(...levelReport(photos));
    if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
    lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
    return textResult(lines.join('\n'), {
      historyName: data.historyName ?? historyName,
      snapshot: data.snapshots ? { name: snapshotName, photos: data.snapshots } : undefined,
      settled: data.settled,
      waitedMs: data.waitedMs,
      photos
    });
}

export function registerDevelopTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'get_develop_settings',
    {
      title: 'Read Develop settings',
      description:
        'Reads the Develop settings of 1 to 20 photos, grouped like the Develop panels (white balance, exposure, tone, presence, tone curve, ' +
        'color mixer, color grading, detail, lens, transform, effects, calibration, profile, crop). ' +
        'Sliders still at their default value are left out of the text. Use the setting names it returns with set_develop_settings.',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(20).describe('Photo ids (the #numbers from list_photos).'),
        groups: z
          .array(z.string())
          .max(GROUPS.length)
          .optional()
          .describe(`Only these groups: ${GROUPS.join(', ')}. Default: all except masks and other.`),
        keys: z.array(z.string()).max(100).optional().describe('Only these settings (names or aliases, e.g. "Exposure", "Orange saturation").'),
        showDefaults: z.boolean().default(false).describe('Also list the sliders that are at their default value.')
      }),
      annotations: { title: 'Read Develop settings', ...READ_ONLY }
    },
    async (args) => {
      try {
        const keys = args.keys?.map((name) => resolveParam(name).key);
        const groups = args.groups ? parseGroups(args.groups) : keys ? [...GROUPS] : DEFAULT_GROUPS;
        const rows = await readSettings(ctx, args.ids, keys);
        const photos = rows.map((row) => {
          const { settings, ...photo } = row;
          return { ...photo, settings: groupSettings(settings, groups) };
        });
        const hideDefaults = !args.showDefaults && !keys;
        const text = rows.map((row, i) => settingsText(row, photos[i]?.settings ?? {}, hideDefaults)).join('\n\n');
        return textResult(text, { photos });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'get_param_range',
    {
      title: 'Develop setting limits',
      description:
        'Gives the exact name, limits and default value of a Develop setting, or lists every setting of a group. ' +
        'Does not call Lightroom. Values outside the limits are clamped by set_develop_settings.',
      inputSchema: z.strictObject({
        name: z.string().max(80).optional().describe('Setting name or alias (e.g. "Exposure", "Temp", "Orange saturation").'),
        group: z.string().max(40).optional().describe(`List the settings of one group: ${GROUPS.join(', ')}.`)
      }),
      annotations: { title: 'Develop setting limits', ...READ_ONLY }
    },
    async (args) => {
      try {
        const provisional =
          RANGE_TABLE.source === 'provisional' ? '\nNote: these limits have not been read from Lightroom yet (provisional table).' : '';
        if (args.name) {
          const def = resolveParam(args.name);
          const range = rangeOf(def);
          const lines = [rangeText(def), `  Group: ${def.group}`];
          if (def.aliases.length > 0 || def.label !== def.key) {
            lines.push(`  Also accepted: ${[def.label, ...def.aliases].filter((n) => n !== def.key).join(', ')}`);
          }
          return textResult(lines.join('\n') + provisional, {
            key: def.key,
            label: def.label,
            group: def.group,
            type: def.type,
            writable: def.writable,
            ...(range ?? {}),
            ...(def.values ? { values: def.values } : {})
          });
        }
        const groups = args.group ? parseGroups([args.group]) : [...GROUPS];
        const lines: string[] = [];
        for (const group of groups) {
          const defs = PARAMS.filter((p) => p.group === group);
          if (defs.length === 0) continue;
          lines.push(`${GROUP_LABELS[group]} (${group})`, ...defs.map((d) => `  ${rangeText(d)}`));
        }
        return textResult(lines.join('\n') + provisional, {
          settings: PARAMS.filter((p) => groups.includes(p.group)).map((p) => ({
            key: p.key,
            label: p.label,
            group: p.group,
            type: p.type,
            writable: p.writable,
            ...(rangeOf(p) ?? {})
          }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'set_develop_settings',
    {
      title: 'Change Develop settings',
      description:
        'Changes Develop settings on 1 to 50 photos. "set" gives absolute values (e.g. {"Exposure": 0.3, "Orange saturation": -10}); ' +
        '"adjust" gives relative changes added to each photo\'s current value (e.g. {"Exposure": 0.3} brightens every photo by 0.3 EV). ' +
        'Values are clamped to the slider limits and the result lists what Lightroom really stored. ' +
        'A snapshot "Claude – before …" is taken before the first change to a photo in a session. ' +
        'Setting the white balance preset back to "As Shot" does not bring back the as-shot temperature and tint: set them too. ' +
        `${UNDO_HINT} Use dry_run to see the changes without writing. Crop and masks have their own tools. ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_WRITE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        set: z
          .record(z.string(), SettingValueSchema)
          .optional()
          .describe('Absolute values by setting name. Curves are point lists [x1, y1, x2, y2, …] (0–255).'),
        adjust: z.record(z.string(), z.number()).optional().describe('Relative changes by setting name (sliders only).'),
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Change Develop settings', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        return await runSetSettings(ctx, session, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
