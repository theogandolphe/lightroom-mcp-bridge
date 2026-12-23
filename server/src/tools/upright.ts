/**
 * set_upright: Lightroom's automatic perspective correction (Transform > Upright).
 *
 * Lightroom keeps the correction of every mode already computed in the photo's settings (`UprightTransform_0` …
 * `_5`, one 3×3 matrix per mode): writing `PerspectiveUpright` picks one, instantly.
 * The mode numbers were read from those matrices: 3 is a pure rotation (Level), 4 has no horizontal
 * perspective term (Vertical), 2 has one (Full). Guided (5) needs lines drawn by hand and is not offered.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { EditSession } from '../session.js';
import { photoLine, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { applyRawSettings, MAX_WRITE_PHOTOS, readSettings } from './develop.js';
import { PreviewSchema, withPreview } from './with-preview.js';

export const UPRIGHT_MODES = { off: 0, auto: 1, full: 2, level: 3, vertical: 4 } as const;
export type UprightMode = keyof typeof UPRIGHT_MODES;
const GUIDED = 5;

export function uprightName(value: unknown): string {
  if (value === GUIDED) return 'guided';
  const found = (Object.keys(UPRIGHT_MODES) as UprightMode[]).find((mode) => UPRIGHT_MODES[mode] === value);
  return found ?? (value === undefined || value === null ? 'off' : `mode ${String(value)}`);
}

/** Arguments of set_upright (also built by edit_photo). */
export interface UprightArgs {
  ids: Array<number | string>;
  mode: UprightMode;
  dry_run?: boolean | undefined;
}

/** set_upright: a dry run, nothing to change, or the write with its readback and snapshot line. Throws on failure. */
export async function runSetUpright(ctx: ToolContext, session: EditSession, args: UprightArgs): Promise<CallToolResult> {
  const value = UPRIGHT_MODES[args.mode];
  const current = await readSettings(ctx, args.ids, ['PerspectiveUpright', 'UprightTransformCount']);
  const rows = current.map((row) => ({
    row,
    before: row.settings.PerspectiveUpright,
    analysed: typeof row.settings.UprightTransformCount === 'number' && row.settings.UprightTransformCount > 0
  }));
  const toChange = rows.filter((r) => r.before !== value);
  const historyName = `Claude – Upright ${args.mode}`;
  const notAnalysed = rows.filter((r) => !r.analysed && value !== 0);
  const analysisNote =
    notAnalysed.length > 0
      ? `Lightroom has not computed Upright on ${notAnalysed.map((r) => `#${r.row.id}`).join(', ')} yet (no stored correction): ` +
        'the mode is written, but the photo may not change until Lightroom analyses it (open it once in the Develop module, Transform panel).'
      : undefined;

  if (args.dry_run || toChange.length === 0) {
    const lines = [
      toChange.length === 0
        ? `Nothing to change: Upright is already ${args.mode} on ${rows.length === 1 ? 'this photo' : `these ${rows.length} photos`}.`
        : `Dry run: nothing was written. Upright would become ${args.mode} on ${toChange.length} photo(s) (history step "${historyName}").`
    ];
    for (const r of rows) lines.push(`${photoLine(r.row)}\n  Upright: ${uprightName(r.before)}${r.before !== value ? ` → ${args.mode}` : ''}`);
    if (analysisNote) lines.push(analysisNote);
    return textResult(lines.join('\n'), {
      dryRun: args.dry_run,
      mode: args.mode,
      photos: rows.map((r) => ({ id: r.row.id, before: uprightName(r.before), changes: r.before !== value }))
    });
  }

  const { data, snapshotName } = await applyRawSettings(
    ctx,
    session,
    toChange.map((r) => ({ id: r.row.id, settings: { PerspectiveUpright: value } })),
    historyName
  );
  const lines = [`Upright ${args.mode} on ${data.photos.length} photo(s) — history step "${data.historyName ?? historyName}".`];
  let failed = 0;
  for (const row of data.photos) {
    const after = row.applied.PerspectiveUpright;
    if (after !== value) failed += 1;
    lines.push(`${photoLine(row)}\n  Upright: ${uprightName(row.before.PerspectiveUpright)} → ${uprightName(after)}${after !== value ? '  (Lightroom kept another value)' : ''}`);
  }
  const unchanged = rows.length - toChange.length;
  if (unchanged > 0) lines.push(`${unchanged} photo(s) already had Upright ${args.mode}.`);
  if (analysisNote) lines.push(analysisNote);
  if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
  lines.push(
    value === 0
      ? 'Check the framing with get_preview. Undo in Lightroom: Edit > Undo (Ctrl+Z).'
      : 'Check verticals and corners with get_preview (guides ["grid"]); reframe with set_crop if an edge was pulled in. Undo in Lightroom: Edit > Undo (Ctrl+Z).'
  );
  return textResult(lines.join('\n'), {
    historyName: data.historyName ?? historyName,
    mode: args.mode,
    failed,
    photos: data.photos.map((row) => ({ id: row.id, before: uprightName(row.before.PerspectiveUpright), after: uprightName(row.applied.PerspectiveUpright) }))
  });
}

export function registerUprightTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'set_upright',
    {
      title: 'Upright',
      description:
        "Straightens perspective with Lightroom's Upright (Transform panel) on 1 to 50 photos. Modes: " +
        '"level" levels the horizon only; "vertical" makes converging verticals parallel and levels (buildings shot from below, ' +
        'village walls and doors); "full" also corrects horizontal perspective (a façade shot at an angle) and may distort; ' +
        '"auto" is Lightroom\'s balanced mix; "off" removes it. Lightroom has the correction of every mode already computed, ' +
        'so the change is immediate. The correction stretches the edges: the crop is kept as it is, so check the corners ' +
        'with get_preview (guides ["grid"] shows whether verticals are straight) and reframe with set_crop if needed. ' +
        'Guided Upright (lines drawn by hand) is not available. ' +
        `${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_WRITE_PHOTOS).describe('Photo ids (the #numbers from list_photos).'),
        mode: z.enum(Object.keys(UPRIGHT_MODES) as [UprightMode, ...UprightMode[]]).describe('off, auto, level, vertical or full.'),
        dry_run: z.boolean().default(false).describe('Only report what would change; nothing is written.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Upright', ...WRITE }
    },
    withPreview(ctx, (args) => args.ids[0], async (args) => {
      try {
        return await runSetUpright(ctx, session, args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
