/**
 * undo_last_write: takes back the last write(s) this server made on one photo.
 *
 * The record is kept by `UndoRecorder` (server/src/undo/): for each write, the keys it changed with their values
 * before and after. Undo writes the "before" values back through the plugin's existing commands (`apply_settings`
 * for sliders, curves, crop, profile and the spots table; `mask_write` for the masks table), and only when the photo
 * still holds the recorded "after" values.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { structureOf, type Raw } from '../masks/model.js';
import { formatValue, labelOf } from '../params/params.js';
import { EditSession } from '../session.js';
import { MASKS_KEY, planUndo, sameStored, SPOTS_KEY, UNDO, type Settings, type UndoStep } from '../undo/journal.js';
import type { UndoRecorder } from '../undo/recorder.js';
import { PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, requestLong, snapshotLine, textResult, WRITE, type ToolContext } from './context.js';
import { applyRawSettings } from './develop.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const WRITE_TIMEOUT_MS = 45_000;
/** Settings listed one by one in the answer; the structured result names them all. */
const LISTED_KEYS = 40;
/** Lightroom's index of the spots (one entry per spot), stored beside `RetouchAreas` and changed with it. */
const SPOTS_INDEX_KEY = 'RetouchInfo';
const FALLBACK = 'restore_snapshot is the coarse way back (list_snapshots shows the "Claude – before" snapshot of the session).';

function clock(at: number): string {
  const d = new Date(at);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function isTable(value: unknown): boolean {
  return value !== null && typeof value === 'object';
}

function listOf(value: unknown): Raw[] {
  return Array.isArray(value) ? (value as Raw[]) : [];
}

function maskNames(table: readonly Raw[]): string {
  const names = table.map((c) => (typeof c.CorrectionName === 'string' && c.CorrectionName !== '' ? c.CorrectionName : 'unnamed'));
  return names.length > 0 ? ` (${names.join(', ')})` : '';
}

/** Whether a masks table holds a component Lightroom computes (subject, sky, people, object…), at any depth. */
function hasAI(table: readonly Raw[]): boolean {
  return JSON.stringify(table).includes('"Mask/Image"');
}

function plainValue(key: string, value: unknown): string {
  if (value === undefined || value === null) return 'not set';
  if (typeof value === 'string') return value === '' ? '(empty)' : value;
  if (isTable(value)) {
    if (Array.isArray(value)) return formatValue(key, value);
    return Object.keys(value as object).length === 0 ? 'none' : 'a table';
  }
  return formatValue(key, value);
}

/** `Spots: 5 → 3`, `Masks: 3 (Sky, Face, Brush) → 2 (Sky, Face)`, `Exposure: +0.3 → 0`. */
export function undoLine(key: string, from: unknown, to: unknown): string {
  if (key === SPOTS_KEY) return `  Spots: ${listOf(from).length} → ${listOf(to).length}`;
  if (key === MASKS_KEY) {
    const a = listOf(from);
    const b = listOf(to);
    if (a.length === b.length) return `  Masks: ${b.length}${maskNames(b)}, back to their earlier shapes and adjustments`;
    return `  Masks: ${a.length}${maskNames(a)} → ${b.length}${maskNames(b)}`;
  }
  if (isTable(from) && isTable(to) && !Array.isArray(from) && !Array.isArray(to)) return `  ${labelOf(key)}: back to its earlier value`;
  return `  ${labelOf(key)}: ${plainValue(key, from)} → ${plainValue(key, to)}`;
}

function stepTitle(step: UndoStep): string {
  const names = [...new Set(step.entries.map((e) => e.historyName).filter((n): n is string => n !== undefined))];
  const what = step.tool ?? step.entries[step.entries.length - 1]?.command ?? 'write';
  return `${what}${names.length > 0 ? ` — ${names.map((n) => `“${n}”`).join(', ')}` : ''}, at ${clock(step.at)}`;
}

/** `Claude – undo remove_spots (heal 2 spots)`: no double quote (Lightroom's SQL fails on it), at most 120 characters. */
export function undoHistoryName(steps: readonly UndoStep[]): string {
  const tools = [...new Set(steps.map((s) => s.tool ?? s.entries[s.entries.length - 1]?.command ?? 'write'))];
  let name: string;
  if (steps.length === 1) {
    const step = steps[0] as UndoStep;
    const last = [...step.entries].reverse().find((e) => e.historyName !== undefined)?.historyName;
    const detail = last?.replace(/^Claude\s+[–-]\s+/, '');
    name = `Claude – undo ${tools[0]}${detail ? ` (${detail})` : ''}`;
  } else {
    name = `Claude – undo ${steps.length} steps (${tools.join(', ')})`;
  }
  name = name.replace(/"/g, "'");
  return name.length > 120 ? `${name.slice(0, 119)}…` : name;
}

/** Why the undo cannot go past the steps it was given, in words. */
function stopReason(recorder: UndoRecorder, photo: string, steps: readonly UndoStep[], taken: number): string {
  const next = steps[taken];
  if (!next) {
    return recorder.journal.hasOlder(photo)
      ? `older writes have left the record (${UNDO.maxEntries} commands per photo)`
      : `no earlier write on this photo was recorded since the server started at ${clock(recorder.journal.startedAt)}`;
  }
  if (next.barrier) return `the write before that is ${next.barrier} (${stepTitle(next)}), which undo_last_write cannot take back`;
  if (next.truncated) return `part of the tool call before that (${stepTitle(next)}) has left the record`;
  return `${steps.length - taken} more step(s) are recorded`;
}

export function registerUndoTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();
  const recorder = ctx.undo;

  server.registerTool(
    'undo_last_write',
    {
      title: 'Undo the last write on a photo',
      description:
        'Takes back the last write(s) this server made on ONE photo: the Develop settings they changed go back to the values they had just before, ' +
        'spots (the whole spot list: a bad remove_spots is undone, the earlier spots stay) and masks (the whole mask table) included. ' +
        `One step is one tool call (an edit_photo with a preset, a crop and masks is one step); steps: 1 to ${UNDO.maxSteps}, newest first. ` +
        'It is a dry run unless dry_run is false: the dry run lists the steps and what every setting would go back to. ' +
        'Refused, naming the settings, when the photo no longer holds what those writes left (changed by hand in Lightroom or by a write this server did not see): it never undoes across somebody else’s change. ' +
        "It is per photo, unlike Lightroom's Edit > Undo, so it is safe while other photos are being edited. " +
        'Not undoable here, and it says so: AI Denoise and enhance (use those tools to turn them off), distracting people and reflection removals, snapshots, ' +
        'ratings, labels, keywords and other library writes, collections, exports, photos added to or removed from the catalog, ' +
        `and anything older than the record (${UNDO.maxEntries} commands per photo, kept in memory since the server started). ${FALLBACK} ` +
        `The undo is its own named step in the Develop history; there is no redo tool (every step stays in the History panel). ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        steps: z.number().int().min(1).max(UNDO.maxSteps).default(1).describe(`How many tool calls to take back, newest first (1 to ${UNDO.maxSteps}).`),
        dry_run: z.boolean().default(true).describe('Only report what would be undone (the default). Pass false to undo.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Undo the last write on a photo', ...WRITE }
    },
    withPreview(ctx, (args) => args.id, async (args) => {
      try {
        if (!recorder?.enabled) {
          throw new LrError('UNDO_OFF', `The undo record is turned off on this server (CLB_UNDO=0): nothing was recorded. ${FALLBACK}`);
        }
        // Resolves the id (a UUID is accepted) and fails early on a photo that is not in the catalog.
        const [found] = await recorder.read([args.id]);
        if (!found) throw new LrError('NOT_FOUND', `Photo ${args.id} not found.`);
        const id = found.id;
        const photo = String(id);

        return await recorder.exclusive(id, async () => {
          const steps = recorder.journal.steps(photo);
          let reachable = 0;
          while (reachable < steps.length && !steps[reachable]?.barrier && !steps[reachable]?.truncated) reachable += 1;
          if (reachable === 0) {
            throw new LrError('NOTHING_TO_UNDO', `Nothing to undo on #${id}: ${stopReason(recorder, photo, steps, 0)}. Nothing was written. ${FALLBACK}`);
          }
          if (args.steps > reachable && !args.dry_run) {
            throw new LrError(
              'NOTHING_TO_UNDO',
              `Only ${reachable} step(s) can be undone on #${id}: ${stopReason(recorder, photo, steps, reachable)}. Nothing was written. Call again with steps: ${reachable}, or: ${FALLBACK}`
            );
          }
          const chosen = steps.slice(0, Math.min(args.steps, reachable));
          const plan = planUndo(chosen);
          const [current] = await recorder.read([id]);
          if (!current) throw new LrError('NOT_FOUND', `Photo ${id} not found.`);
          const now = current.settings;

          const moved = plan.keys.filter((key) => !sameStored(now[key], plan.expected[key]));
          const conflicts = [...new Set([...moved, ...plan.broken])];
          if (conflicts.length > 0) {
            const shown = conflicts.slice(0, LISTED_KEYS).map((key) => (key === MASKS_KEY ? 'Masks' : key === SPOTS_KEY ? 'Spots' : labelOf(key)));
            throw new LrError(
              'UNDO_REFUSED',
              `Nothing was written. #${id} no longer holds what ${chosen.length === 1 ? 'that write' : 'those writes'} left for: ${shown.join(', ')}` +
                `${conflicts.length > shown.length ? ` (+${conflicts.length - shown.length} more)` : ''}. ` +
                'They were changed since, by hand in Lightroom or by a write this server did not record, and undoing would overwrite that change. ' +
                `Set them with the usual tools, or: ${FALLBACK}`
            );
          }

          // The plugin cuts a table nested deeper than eight levels when it reads it: such a value cannot go back whole.
          const cut = plan.keys.filter((key) => (JSON.stringify(plan.target[key]) ?? '').includes('"(nested table)"'));
          if (cut.length > 0) {
            throw new LrError(
              'UNDO_REFUSED',
              `Nothing was written. The earlier value of ${cut.map(labelOf).join(', ')} on #${id} is too deeply nested for the bridge to write back whole. ${FALLBACK}`
            );
          }

          // What goes back. A key that was absent before can only be emptied when it is a table.
          const settings: Settings = {};
          const unwritable: string[] = [];
          const restoreMasks = plan.keys.includes(MASKS_KEY);
          for (const key of plan.keys) {
            if (key === MASKS_KEY) continue;
            const target = plan.target[key];
            if (target !== undefined && target !== null) settings[key] = target;
            else if (isTable(now[key])) settings[key] = [];
            else unwritable.push(key);
          }
          const maskTarget = listOf(plan.target[MASKS_KEY]);
          const stepLines = chosen.map((step, index) => `  Step ${index + 1}${index === 0 ? ' (newest)' : ''}: ${stepTitle(step)}`);
          // RetouchInfo is Lightroom's own index of the spots: it follows the spot list and is not a line of its own.
          const keyLines = plan.keys
            .filter((key) => !unwritable.includes(key) && !(key === SPOTS_INDEX_KEY && plan.keys.includes(SPOTS_KEY)))
            .slice(0, LISTED_KEYS)
            .map((key) => undoLine(key, now[key], plan.target[key]));
          const more = plan.keys.length - unwritable.length - keyLines.length;
          if (more > 0) keyLines.push(`  … and ${more} more setting(s) (see the structured result).`);
          const cannot = unwritable.length > 0
            ? `Cannot be taken out again by the bridge (not in the photo's settings before): ${unwritable.map(labelOf).join(', ')}.`
            : undefined;
          const then = `After ${chosen.length === 1 ? 'this step' : 'these steps'}: ${stopReason(recorder, photo, steps, chosen.length)}.`;
          const historyName = undoHistoryName(chosen);
          const structured = {
            id,
            steps: chosen.map((step) => ({
              tool: step.tool,
              at: new Date(step.at).toISOString(),
              commands: step.entries.map((e) => e.command),
              historyNames: step.entries.map((e) => e.historyName).filter((n) => n !== undefined)
            })),
            keys: plan.keys,
            spots: plan.keys.includes(SPOTS_KEY) ? { from: listOf(now[SPOTS_KEY]).length, to: listOf(plan.target[SPOTS_KEY]).length } : undefined,
            masks: restoreMasks ? { from: listOf(now[MASKS_KEY]).length, to: maskTarget.length } : undefined,
            cannotRestore: unwritable,
            historyName
          };

          if (args.dry_run) {
            const lines = [
              `Dry run: nothing was written. Undoing ${chosen.length} step(s) on #${id} would put ${plan.keys.length - unwritable.length} setting(s) back (history step "${historyName}"):`,
              ...stepLines,
              ...keyLines
            ];
            if (cannot) lines.push(cannot);
            if (args.steps > chosen.length) lines.push(`Only ${chosen.length} of the ${args.steps} step(s) asked for can be undone.`);
            lines.push(then, 'Call again with dry_run: false to undo.');
            return textResult(lines.join('\n'), { dryRun: true, ...structured });
          }

          let snapshots = 0;
          let snapshotName = session.snapshotName();
          let aiNote: string | undefined;
          try {
            await recorder.untracked(async () => {
              if (Object.keys(settings).length > 0) {
                const written = await applyRawSettings(ctx, session, [{ id, settings }], historyName);
                snapshots += written.data.snapshots ?? 0;
                snapshotName = written.snapshotName;
              }
              if (restoreMasks) {
                const updateAI = hasAI(maskTarget);
                const snapshotIds = session.pending([id]);
                const payload: Record<string, unknown> = {
                  items: [{ id, masks: maskTarget, expect: structureOf(listOf(now[MASKS_KEY])) }],
                  historyName,
                  updateAI
                };
                if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
                const raw = updateAI
                  ? await requestLong(ctx, 'mask_write', payload, { what: `the AI masks of #${id}`, onDone: () => session.mark([id]) })
                  : await ctx.client.request('mask_write', payload, { timeoutMs: WRITE_TIMEOUT_MS });
                session.mark([id]);
                const answer = raw !== null && typeof raw === 'object' ? (raw as Raw) : {};
                const row = listOf(answer.photos)[0] ?? {};
                if (row.skipped === true) {
                  throw new LrError('CATALOG_BUSY', `The masks of #${id} changed while the undo was being written: the masks were left as they are.`);
                }
                if (typeof answer.snapshots === 'number') snapshots += answer.snapshots;
                const ai = row.aiUpdate !== null && typeof row.aiUpdate === 'object' ? (row.aiUpdate as Raw) : undefined;
                if (ai) aiNote = ai.updated === false ? 'Lightroom still marks the AI masks as out of date: run update_ai_masks.' : 'Lightroom recomputed the AI masks.';
              }
            });
          } catch (error) {
            // Part of it may be written: the record no longer describes the photo.
            recorder.journal.mark(photo, { call: chosen[0]?.call ?? 0, tool: 'undo_last_write', command: 'undo', reason: 'an undo that did not finish' });
            throw error;
          }

          const [after] = await recorder.read([id]);
          const back = after?.settings ?? {};
          const missed = plan.keys.filter((key) => !unwritable.includes(key) && !sameStored(back[key], plan.target[key]));
          recorder.journal.drop(photo, chosen.length);

          const lines = [`Undone on #${id}: ${chosen.length} step(s), ${plan.keys.length - unwritable.length - missed.length} setting(s) back — history step "${historyName}".`, ...stepLines, ...keyLines];
          if (missed.length > 0) {
            lines.push(
              `Not back at their earlier value (Lightroom kept another one): ${missed.map((key) => (key === MASKS_KEY ? 'Masks' : key === SPOTS_KEY ? 'Spots' : labelOf(key))).join(', ')}. Check the photo with inspect_photo.`
            );
          }
          if (cannot) lines.push(cannot);
          if (aiNote) lines.push(aiNote);
          if (snapshots > 0) lines.push(snapshotLine(snapshotName, snapshots, 'change'));
          lines.push(then);
          return textResult(lines.join('\n'), { dryRun: false, ...structured, notRestored: missed });
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
