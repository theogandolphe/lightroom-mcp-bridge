import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { photoRecords, recordFinals, reviewCheck } from '../runs/gate.js';
import { readRun } from '../runs/journal.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, READ_ONLY, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { asRecord, changeLines } from './develop.js';
import { PARAMS } from '../params/definitions.js';

const TIMEOUT_MS = 30_000;

const SnapshotSchema = z.looseObject({ id: z.string(), name: z.string() });

const CreatedSchema = z.looseObject({
  photos: z.array(PhotoRowSchema.extend({ snapshot: z.string().optional(), error: z.string().optional() }))
});
const ListSchema = z.looseObject({
  photos: z.array(PhotoRowSchema.extend({ snapshots: z.array(SnapshotSchema) }))
});
const RestoredSchema = PhotoRowSchema.extend({
  snapshot: SnapshotSchema,
  safetySnapshot: z.string().optional(),
  method: z.string().optional(),
  changed: z.boolean().optional(),
  /** 'changes' when before / applied hold every known setting that changed (recent plugin builds). */
  reported: z.string().optional(),
  before: z.record(z.string(), z.unknown()),
  applied: z.record(z.string(), z.unknown()),
  masksBefore: z.number().optional(),
  masksAfter: z.number().optional()
});
/** Every setting the server knows, plus the crop: what restore_snapshot reports when it changed. */
const REPORT_KEYS = [...new Set([...PARAMS.map((def) => def.key), 'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle'])];

export const CopiesSchema = z.looseObject({
  copies: z.array(PhotoRowSchema.extend({ masterId: z.number().optional() })),
  requested: z.number(),
  sourceChanged: z.boolean().optional()
});

/** `[]` from the plugin (empty Lua table) → `{}` or a list, depending on the field. */
export function fixList(raw: unknown, field: string, nested?: string): unknown {
  const data = asRecord(raw);
  if (Array.isArray(data[field]) && nested) {
    data[field] = (data[field] as unknown[]).map((p) => {
      const row = asRecord(p);
      if (!Array.isArray(row[nested])) row[nested] = [];
      return row;
    });
  }
  return data;
}

export function registerSnapshotTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'create_snapshot',
    {
      title: 'Create snapshot',
      description:
        'Saves the current Develop settings of 1 to 50 photos as a named snapshot (Snapshots panel in Develop), to come back to later with restore_snapshot. ' +
        'If the name is taken on a photo, " (2)", " (3)"… is added. Does not change the photos. ' +
        'With "run" it is the Final snapshot of a delivery: the settings of each photo as they are now are recorded for that run, ' +
        'and export_photos with the same "run" refuses a photo that was changed afterwards (take the Final as the last write before the export). ' +
        'With "run" no snapshot is taken while a photo has a panel (lens, transform, crop, tone curve, color mixer, color grading, calibration, effects) left at rest ' +
        'or as its starting preset set it without a reason in its record (run_journal "photo", "panels"), has no measured review of its present settings ' +
        '(review_photos with "run"), or has a measured tilt over its limit that "panels.transform" does not answer; ' +
        'a rendered file is judged on the raw copy named in its record\'s "source".',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(50).describe('Photo ids (the #numbers from list_photos).'),
        name: z.string().trim().min(1).max(100).describe('Snapshot name, e.g. "Warm v3 try".'),
        run: z.string().trim().min(1).max(60).optional().describe('Name of the run (run_journal) this snapshot is the Final of.')
      }),
      annotations: { title: 'Create snapshot', ...WRITE, idempotentHint: false }
    },
    async (args) => {
      try {
        if (args.run !== undefined) {
          // A Final is taken only once every panel of every photo is decided (worked for the picture, or left with a
          // reason) and the server has measured the photo as it is now.
          const file = await readRun(ctx.config.home, args.run);
          if (!file) throw new LrError('NOT_FOUND', `No run named "${args.run}" (run_journal list shows the runs; start creates one).`);
          const problems = await reviewCheck(ctx.client, ctx.config.home, photoRecords(file.sections), args.ids);
          const held = [...problems].filter(([, list]) => list.length > 0);
          if (held.length > 0) {
            const lines = [`No Final taken: ${held.length} of ${args.ids.length} photo(s) are not reviewed, and no snapshot was created.`];
            for (const [id, list] of held) lines.push(`  #${id}: ${list.join('; ')}.`);
            lines.push(
              'A panel: work it for this picture, or write why it stays in the photo\'s record: run_journal action "photo", value {"panels": {"<panel>": "<one line>"}}; ' +
                'for Transform the line says how the horizon or verticals were checked. The measured review: review_photos with "run", after the last Develop write. ' +
                'Then take the Final again.'
            );
            throw new LrError('INVALID_PARAMS', lines.join('\n'));
          }
        }
        const raw = await ctx.client.request('create_snapshot', { ids: args.ids, name: args.name }, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(CreatedSchema, raw, 'create_snapshot');
        const done = data.photos.filter((p) => p.snapshot);
        const lines = [`Snapshot created on ${done.length} of ${data.photos.length} photo(s).`];
        for (const row of data.photos) {
          lines.push(`${photoLine(row)}  → ${row.snapshot ? `"${row.snapshot}"` : `not created: ${row.error ?? 'refused by Lightroom'}`}`);
        }
        let finals: Array<number | string> | undefined;
        if (args.run !== undefined && done.length > 0) {
          try {
            finals = await recordFinals(ctx.client, ctx.config.home, args.run, done.map((p) => ({ id: p.id, snapshot: p.snapshot ?? args.name })));
            lines.push(
              `Final recorded in the run "${args.run}" for ${finals.length} of ${done.length} photo(s): ` +
                'any Develop write on one of them after this needs a new Final before export_photos with "run".'
            );
          } catch (error) {
            finals = [];
            lines.push(`The Final could not be recorded in the run "${args.run}" (${error instanceof Error ? error.message : String(error)}): the snapshot exists, take it again with "run" before the export.`);
          }
        }
        return textResult(lines.join('\n'), { photos: data.photos, ...(finals !== undefined ? { run: args.run, finals } : {}) });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'list_snapshots',
    {
      title: 'List snapshots',
      description: 'Lists the Develop snapshots of 1 to 20 photos (name and id), including the automatic "Claude – before …" ones.',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(20).describe('Photo ids (the #numbers from list_photos).')
      }),
      annotations: { title: 'List snapshots', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('list_snapshots', args, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(ListSchema, fixList(raw, 'photos', 'snapshots'), 'list_snapshots');
        const lines: string[] = [];
        for (const row of data.photos) {
          lines.push(photoLine(row));
          if (row.snapshots.length === 0) lines.push('  No snapshot.');
          for (const snapshot of row.snapshots) lines.push(`  "${snapshot.name}"  (id ${snapshot.id})`);
        }
        return textResult(lines.join('\n'), { photos: data.photos });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'restore_snapshot',
    {
      title: 'Restore snapshot',
      description:
        'Brings one photo back to a snapshot (by exact name or id from list_snapshots): all its Develop settings, crop and masks. ' +
        'The current state is saved first as a "Claude – before restore …" snapshot, so nothing is lost. ' +
        `Lightroom switches to the Develop module on that photo. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        snapshot: z.string().trim().min(1).max(100).describe('Snapshot name (exact) or id.')
      }),
      annotations: { title: 'Restore snapshot', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        const safetyName = session.snapshotName().replace('Claude – before', 'Claude – before restore');
        const raw = asRecord(
          await ctx.client.request('restore_snapshot', { id: args.id, snapshot: args.snapshot, safetyName, reportKeys: REPORT_KEYS }, { timeoutMs: TIMEOUT_MS })
        );
        raw.before = asRecord(raw.before);
        raw.applied = asRecord(raw.applied);
        const row = parsePluginResult(RestoredSchema, raw, 'restore_snapshot');
        session.mark([args.id]);
        const lines = [`${photoLine(row)}`, `Restored snapshot "${row.snapshot.name}".`];
        const keys = [...new Set([...Object.keys(row.before), ...Object.keys(row.applied)])];
        const diff = changeLines(keys, row.before, row.applied).filter((l) => !l.includes('already at that value'));
        if (diff.length > 0) lines.push(`${diff.length} setting(s) changed:`, ...diff);
        else if (row.reported === 'changes') lines.push('  Every setting was already the same as in the snapshot.');
        else if (row.changed === false) lines.push('  The basic settings and the crop were already the same as in the snapshot.');
        if (row.masksBefore !== row.masksAfter) lines.push(`  Masks: ${row.masksBefore ?? '?'} → ${row.masksAfter ?? '?'}`);
        if (row.safetySnapshot) lines.push(`The previous state is saved as snapshot "${row.safetySnapshot}".`);
        lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        return textResult(lines.join('\n'), row as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'create_virtual_copy',
    {
      title: 'Create virtual copy',
      description:
        'Creates a virtual copy of 1 to 20 photos (same original file, separate Develop settings) and returns the ids of the copies. ' +
        'Edit the copy to try a look while keeping the master untouched. The copies become the selection in Lightroom. ' +
        HANDS_OFF,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(20).describe('Photo ids (the #numbers from list_photos).'),
        name: z.string().trim().max(100).optional().describe('Copy name shown in Lightroom (default "Copy 1", "Copy 2"…).')
      }),
      annotations: { title: 'Create virtual copy', ...WRITE }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('create_virtual_copy', args, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(CopiesSchema, fixList(raw, 'copies'), 'create_virtual_copy');
        session.adopt(data.copies.map((copy) => copy.id));
        const lines = [`${data.copies.length} virtual cop${data.copies.length === 1 ? 'y' : 'ies'} created:`];
        for (const copy of data.copies) lines.push(`${photoLine(copy)}${copy.masterId ? `  (of #${copy.masterId})` : ''}`);
        if (data.copies.length < data.requested) lines.push(`${data.requested - data.copies.length} photo(s) got no copy.`);
        if (data.sourceChanged) lines.push("The Library source was switched to the photos' folder.");
        const styled = data.copies.filter((copy) => copy.style || copy.look);
        if (styled.length > 0) {
          lines.push(
            `${styled.length === data.copies.length ? 'Each copy' : `${styled.length} of the copies`} kept the Claude style, look and notes of the photo it was made from ` +
              '(shown in brackets): change the level with set_photo_style if this version is meant to go further or stay closer to the original.'
          );
        }
        if (data.copies.length > 0) {
          lines.push(
            'No automatic "Claude – before" snapshot is taken on these copies in this session (they share the snapshot list of their master): ' +
              'to start over, make a new copy, or compare with the master (compare_photos against "master").'
          );
        }
        lines.push('A copy that is not needed leaves the catalog only when the user asks (remove_from_catalog, or Photo > Remove Photo in Lightroom).');
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
