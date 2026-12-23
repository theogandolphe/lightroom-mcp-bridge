import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { GROUPS, PARAMS, type ParamDef } from '../params/definitions.js';
import { keysOfGroups, parseGroups, rangeOf, resolveParam, type SettingValue } from '../params/params.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, textResult, UNDO_HINT, WRITE, type ToolContext, snapshotLine } from './context.js';
import { AppliedRowSchema, asRecord, changeLines, runSetSettings } from './develop.js';

const CONTROLLER_TIMEOUT_MS = 45_000;
/** Photos per call for tools that open each photo in the Develop module. */
export const MAX_CONTROLLER_PHOTOS = 5;

const LINEAR_CURVE = [0, 0, 255, 255];

/** Settings reported after a full reset. */
const RESET_REPORT = [
  'WhiteBalance', 'Temperature', 'Tint', 'Exposure2012', 'Contrast2012', 'Highlights2012', 'Shadows2012', 'Whites2012',
  'Blacks2012', 'Texture', 'Clarity2012', 'Dehaze', 'Vibrance', 'Saturation', 'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle'
];

const ControllerResultSchema = z.looseObject({
  photos: z.array(
    AppliedRowSchema.extend({ changed: z.boolean().optional(), waitedMs: z.number().optional(), masks: z.number().optional() })
  ),
  snapshots: z.number().optional()
});

/** Default value of a setting, when the bridge knows one. */
export function defaultOf(def: ParamDef): SettingValue | undefined {
  if (!def.writable) return undefined;
  if (def.type === 'curve') return LINEAR_CURVE;
  if (def.type === 'number') return rangeOf(def)?.default;
  return undefined;
}

async function controllerCall(
  ctx: ToolContext,
  session: EditSession,
  command: string,
  ids: Array<number | string>,
  extra: Record<string, unknown>
): Promise<{ data: z.infer<typeof ControllerResultSchema>; snapshotName: string }> {
  const snapshotIds = session.pending(ids);
  const snapshotName = session.snapshotName();
  const payload: Record<string, unknown> = { ids, ...extra };
  if (snapshotIds.length > 0) {
    payload.snapshotIds = snapshotIds;
    payload.snapshotName = snapshotName;
  }
  const raw = asRecord(await ctx.client.request(command, payload, { timeoutMs: CONTROLLER_TIMEOUT_MS }));
  if (Array.isArray(raw.photos)) {
    raw.photos = raw.photos.map((p) => ({ ...asRecord(p), before: asRecord(asRecord(p).before), applied: asRecord(asRecord(p).applied) }));
  }
  const data = parsePluginResult(ControllerResultSchema, raw, command);
  session.mark(ids);
  return { data, snapshotName };
}

function changedKeys(before: Record<string, unknown>, applied: Record<string, unknown>): string[] {
  return Object.keys(applied).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(applied[key]));
}

export function registerAdjustTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();
  const idsSchema = z
    .array(PhotoIdSchema)
    .min(1)
    .max(MAX_CONTROLLER_PHOTOS)
    .describe(`Photo ids, at most ${MAX_CONTROLLER_PHOTOS} per call: each photo is opened in the Develop module (2 to 8 s each).`);

  for (const kind of ['tone', 'whiteBalance'] as const) {
    const name = kind === 'tone' ? 'auto_tone' : 'auto_white_balance';
    const title = kind === 'tone' ? 'Auto tone' : 'Auto white balance';
    server.registerTool(
      name,
      {
        title,
        description:
          (kind === 'tone'
            ? "Applies Lightroom's Auto tone (exposure, contrast, highlights, shadows, whites, blacks, vibrance, saturation) "
            : "Applies Lightroom's Auto white balance (temperature and tint) ") +
          `to 1 to ${MAX_CONTROLLER_PHOTOS} photos and returns the values Lightroom chose. A good starting point to refine with set_develop_settings. ` +
          `Lightroom switches to the Develop module and shows each photo. ${UNDO_HINT} ${HANDS_OFF}`,
        inputSchema: z.strictObject({ ids: idsSchema }),
        annotations: { title, ...WRITE }
      },
      async (args) => {
        try {
          const { data, snapshotName } = await controllerCall(ctx, session, 'auto_adjust', args.ids, { kind });
          const lines: string[] = [];
          for (const row of data.photos) {
            lines.push(photoLine(row));
            const keys = changedKeys(row.before, row.applied);
            if (keys.length === 0) lines.push(`  No change: Lightroom kept the current values (already automatic, or it did not answer within 8 s).`);
            else lines.push(...changeLines(keys, row.before, row.applied));
          }
          if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
          lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
          return textResult(lines.join('\n'), { photos: data.photos, snapshot: data.snapshots ? { name: snapshotName, photos: data.snapshots } : undefined });
        } catch (error) {
          return errorResult(error, ctx.log);
        }
      }
    );
  }

  server.registerTool(
    'reset_settings',
    {
      title: 'Reset Develop settings',
      description:
        'Puts Develop settings back to their default value. With groups or keys (e.g. groups ["colorGrading", "effects"], keys ["Dehaze"]): ' +
        'works on 1 to 50 photos without opening them. With all: true: same as the Reset button (masks and crop included), ' +
        `on 1 to ${MAX_CONTROLLER_PHOTOS} photos opened one by one in Develop. White balance has no default: use auto_white_balance or set values. ` +
        `A snapshot is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(50).describe('Photo ids (the #numbers from list_photos).'),
        all: z.boolean().default(false).describe('Reset everything, like the Reset button of the Develop module.'),
        groups: z.array(z.string()).max(GROUPS.length).optional().describe(`Groups to reset: ${GROUPS.join(', ')}.`),
        keys: z.array(z.string()).max(100).optional().describe('Settings to reset (names or aliases).'),
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.')
      }),
      annotations: { title: 'Reset Develop settings', ...WRITE }
    },
    async (args) => {
      try {
        const partial = (args.groups?.length ?? 0) > 0 || (args.keys?.length ?? 0) > 0;
        if (args.all && partial) throw new LrError('INVALID_PARAMS', 'Give either all: true, or groups / keys, not both.');
        if (!args.all && !partial) throw new LrError('INVALID_PARAMS', 'Say what to reset: groups, keys, or all: true.');

        if (!args.all) {
          const set: Record<string, SettingValue> = {};
          const skipped: string[] = [];
          for (const name of args.keys ?? []) {
            const def = resolveParam(name);
            const value = defaultOf(def);
            if (value === undefined) {
              throw new LrError('INVALID_PARAMS', `${def.key} has no default value the bridge can write. Set it with set_develop_settings instead.`);
            }
            set[def.key] = value;
          }
          for (const key of keysOfGroups(parseGroups(args.groups ?? []))) {
            const def = PARAMS.find((p) => p.key === key) as ParamDef;
            const value = defaultOf(def);
            if (value === undefined) skipped.push(key);
            else set[key] = value;
          }
          if (Object.keys(set).length === 0) {
            throw new LrError('INVALID_PARAMS', `Nothing in these groups has a default value the bridge can write (${skipped.join(', ')}).`);
          }
          const label = [...(args.groups ?? []), ...(args.keys ?? []).map((k) => resolveParam(k).label)].join(', ');
          const result = await runSetSettings(ctx, session, { ids: args.ids, set, dry_run: args.dry_run }, `Claude – reset ${label}`);
          if (skipped.length > 0 && !result.isError) {
            result.content.push({ type: 'text', text: `Not reset (no fixed default): ${skipped.join(', ')}.` });
          }
          return result;
        }

        if (args.ids.length > MAX_CONTROLLER_PHOTOS) {
          throw new LrError('INVALID_PARAMS', `all: true works on at most ${MAX_CONTROLLER_PHOTOS} photos per call (each one is opened in Develop).`);
        }
        if (args.dry_run) {
          return textResult(`Dry run: nothing was written. ${args.ids.length} photo(s) would be fully reset (all sliders, crop and masks).`, {
            dryRun: true,
            ids: args.ids
          });
        }
        const { data, snapshotName } = await controllerCall(ctx, session, 'reset_all', args.ids, { keys: RESET_REPORT });
        const lines = [`${data.photos.length} photo(s) fully reset.`];
        for (const row of data.photos) {
          lines.push(photoLine(row), ...changeLines(changedKeys(row.before, row.applied), row.before, row.applied));
        }
        if (data.snapshots) lines.push(`${snapshotLine(snapshotName, data.snapshots, 'reset')} Restore it to get the edit back.`);
        lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), { photos: data.photos, snapshot: data.snapshots ? { name: snapshotName, photos: data.snapshots } : undefined });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
