/**
 * The automatic removals of Lightroom's Remove panel, driven by the plugin (commands/retouch.lua):
 * remove_distracting_people and remove_reflections. Generative AI is used only when a call asks for it
 * (`generative: true`), and the Remove panel preferences the plugin touches are put back after each call (they are
 * Lightroom-wide).
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type MaskFrame, maskToPreview, type Point } from '../masks/geometry.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, HANDS_OFF, requestLong, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';
import { readMasks } from './masks.js';
import { PreviewSchema, withPreview } from './with-preview.js';

const DETECT_TIMEOUT_MS = 60_000;

const AreaSchema = z.looseObject({
  left: z.number().optional(),
  top: z.number().optional(),
  right: z.number().optional(),
  bottom: z.number().optional(),
  blend: z.string().optional()
});
const FilterSchema = z.looseObject({
  name: z.string().optional(),
  areas: z.array(AreaSchema).optional(),
  crop: z.looseObject({ left: z.number().optional(), top: z.number().optional(), right: z.number().optional(), bottom: z.number().optional() }).optional()
});

/** The AI update the plugin runs after a removal Lightroom marks as needing one (Write.refreshAI). */
const AiSchema = z.looseObject({ ms: z.number().optional(), updated: z.boolean().optional(), error: z.string().optional() });

function aiLine(ai: z.infer<typeof AiSchema> | undefined): string | undefined {
  if (!ai) return undefined;
  if (ai.error) return `Lightroom's AI update after the change failed (${ai.error}): call update_ai_masks before get_preview or export_photos.`;
  if (ai.updated === false) return 'Lightroom still marks the photo for an AI update: call update_ai_masks before get_preview or export_photos.';
  return `Lightroom then brought the photo's AI settings up to date${ai.ms !== undefined ? ` in ${(ai.ms / 1000).toFixed(1)} s` : ''} (its own "Update AI Settings" history step).`;
}

const PeopleResultSchema = z.object({
  photo: PhotoRowSchema,
  found: z.number(),
  people: z.array(z.looseObject({ at: z.array(z.number()).optional() })).optional(),
  detectMs: z.number().optional(),
  applied: z.boolean(),
  generative: z.boolean().optional(),
  callback: z.boolean().optional(),
  applyMs: z.number().optional(),
  filter: FilterSchema.optional(),
  ai: AiSchema.optional(),
  prefsRestored: z.boolean().optional(),
  snapshots: z.number().optional()
});

/** An empty Lua table arrives as []. */
const ReflectionStateSchema = z.preprocess(
  (v) => (Array.isArray(v) ? {} : v),
  z.looseObject({ on: z.boolean().optional(), amount: z.number().optional(), quality: z.string().optional(), enabled: z.boolean().optional() })
);
const ReflectionResultSchema = z.object({
  photo: PhotoRowSchema,
  before: ReflectionStateSchema,
  state: ReflectionStateSchema,
  action: z.string(),
  callback: z.boolean().optional(),
  panelMs: z.number().optional(),
  ms: z.number().optional(),
  filter: FilterSchema.optional(),
  ai: AiSchema.optional(),
  prefsRestored: z.boolean().optional(),
  snapshots: z.number().optional()
});

const f2 = (v: number): string => v.toFixed(2);
const pt = (p: Point): string => `(${f2(p[0])}, ${f2(p[1])})`;

/** The rectangles a removal filter covers, as preview fractions (approximate: the filter counts sensor pixels). */
export function filterAreas(mf: MaskFrame, filter: z.infer<typeof FilterSchema> | undefined): Array<{ from: Point; to: Point }> {
  const crop = filter?.crop;
  if (!filter?.areas || !crop || crop.left === undefined || crop.top === undefined || crop.right === undefined || crop.bottom === undefined) return [];
  const w = crop.right - crop.left;
  const h = crop.bottom - crop.top;
  if (w <= 0 || h <= 0) return [];
  const toPreview = (x: number, y: number): Point => maskToPreview(mf, [(x - (crop.left as number)) / w, (y - (crop.top as number)) / h]);
  return filter.areas
    .filter((a) => a.left !== undefined && a.top !== undefined && a.right !== undefined && a.bottom !== undefined)
    .map((a) => {
      const p1 = toPreview(a.left as number, a.top as number);
      const p2 = toPreview(a.right as number, a.bottom as number);
      return { from: [Math.min(p1[0], p2[0]), Math.min(p1[1], p2[1])] as Point, to: [Math.max(p1[0], p2[0]), Math.max(p1[1], p2[1])] as Point };
    });
}

/** "0.6" from "644245094/1073741824" */
function blendValue(text: string | undefined): number | undefined {
  const m = /^(\d+)\/(\d+)$/.exec(text ?? '');
  return m ? Number(m[1]) / Number(m[2]) : undefined;
}

const PREFS_NOT_RESTORED =
  'The Remove panel preferences could not be put back as they were: check "Use Generative AI" and the spot type in the Remove panel.';

export function registerRemovalTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'remove_distracting_people',
    {
      title: 'Remove distracting people',
      description:
        "Removes the people Lightroom finds distracting on one photo (Remove > Distracting People): passers-by, tourists in the " +
        'background, someone at the edge of the frame; the main subject is left alone. The gaps are filled from the photo ' +
        'itself (content-aware, default) or, with generative: true, by Generative AI (Adobe Firefly: better on large gaps ' +
        "and detailed backgrounds; the photo goes to Adobe's servers, an internet connection is needed, each run gives " +
        'another fill). Lightroom decides who is distracting: run with dry_run first, which only detects and ' +
        'reports where the people are, and look at those places on get_preview; if one of them is wanted, do not remove (the ' +
        'removal takes all of them). Detection takes up to about 25 s and the removal up to a few minutes; Lightroom names ' +
        "the history step itself. A photo already cleaned this way is refused. " +
        `${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        dry_run: z.boolean().default(false).describe('Only detect and report the people found; nothing is removed.'),
        generative: z
          .boolean()
          .default(false)
          .describe("Fill with Generative AI (Adobe Firefly, online) instead of the photo's own content."),
        preview: PreviewSchema
      }),
      annotations: { title: 'Remove distracting people', ...WRITE }
    },
    withPreview(ctx, (args) => args.id, async (args) => {
      try {
        const [photo] = await readMasks(ctx, [args.id]);
        const id = photo?.row.id ?? args.id;
        let raw: unknown;
        const snapshotName = session.snapshotName();
        if (args.dry_run) {
          raw = await ctx.client.request('remove_people', { id, detectOnly: true }, { timeoutMs: DETECT_TIMEOUT_MS });
        } else {
          const snapshotIds = session.pending([id]);
          const payload: Record<string, unknown> = { id, generative: args.generative };
          if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
          raw = await requestLong(ctx, 'remove_people', payload, {
            what: `the removal of distracting people on #${id}`,
            onDone: (done) => {
              const parsed = PeopleResultSchema.safeParse(done);
              if (!parsed.success || parsed.data.applied) session.mark([id]);
            },
            stillRunning:
              `Lightroom is still removing the distracting people of #${id} (detection and removal can take a few minutes). ` +
              'The change is being made: do not repeat the call. Other photos can be read, rendered and edited meanwhile; other removals, AI masks and Denoise wait their turn. Then check the photo with get_preview.'
          });
        }
        const data = parsePluginResult(PeopleResultSchema, raw, 'remove_people');
        if (data.applied) session.mark([id]);
        const mf = photo?.frame;
        const places = (data.people ?? [])
          .map((p) => (p.at && p.at.length === 2 && mf ? maskToPreview(mf, [p.at[0] as number, p.at[1] as number]) : undefined))
          .filter((p): p is Point => p !== undefined);
        const lines = [photoLine(data.photo)];
        if (data.found === 0) {
          lines.push(`Lightroom found no distracting person on this photo (detection ${Math.round((data.detectMs ?? 0) / 1000)} s): nothing was changed.`);
        } else {
          lines.push(
            `${data.found} distracting ${data.found === 1 ? 'person' : 'people'} found` +
              (places.length > 0 ? ` at ${places.map(pt).join(', ')} (preview fractions, a point on each person)` : '') +
              '.'
          );
          if (!data.applied) {
            lines.push('Dry run: nothing was removed. Look at those places with get_preview (regions) before removing: the removal takes all of them.');
          } else {
            const areas = mf ? filterAreas(mf, data.filter) : [];
            lines.push(
              `Removed in ${Math.round((data.applyMs ?? 0) / 1000)} s, ${data.generative ? 'with Generative AI' : 'without Generative AI (content-aware fill)'}` +
                (data.filter?.name ? ` (Lightroom's filter "${data.filter.name}"` + (areas.length > 0 ? `, area ${areas.map((a) => `${pt(a.from)}–${pt(a.to)}`).join(', ')}` : '') + ')' : '') +
                '.'
            );
            if (data.callback === false) lines.push('Lightroom had not said it was finished when the call ended: the render may still show the people for a moment.');
            if (!data.filter) lines.push('The removal does not show in the settings yet: check with get_preview in a moment.');
            const ai = aiLine(data.ai);
            if (ai) lines.push(ai);
            if ((data.snapshots ?? 0) > 0) lines.push(snapshotLine(snapshotName, data.snapshots ?? 0, 'change'));
            lines.push('Check the filled areas with get_preview (regions on them). Undo in Lightroom: Edit > Undo (Ctrl+Z).');
          }
        }
        if (data.prefsRestored === false) lines.push(PREFS_NOT_RESTORED);
        return textResult(lines.join('\n'), {
          id: data.photo.id,
          found: data.found,
          people: places,
          removed: data.applied,
          generative: data.applied ? data.generative === true : null,
          detectMs: data.detectMs ?? null,
          applyMs: data.applyMs ?? null,
          areas: mf ? filterAreas(mf, data.filter) : [],
          prefsRestored: data.prefsRestored ?? null
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );

  server.registerTool(
    'remove_reflections',
    {
      title: 'Remove reflections',
      description:
        "Removes or reduces reflections on glass with Lightroom's Remove > Reflections on one photo: a shop window, a car " +
        'window, a museum case, a photo taken through a plane or train window. "amount" 1–100 removes the reflection (100 = ' +
        'all of it); a negative amount keeps the reflection and removes what is behind the glass. "quality": "preview" ' +
        '(fast), "standard" (default) or "best" (slowest). Call again with another amount or quality to change it, or ' +
        '"remove": true to turn it off. Lightroom offers it on raw photos only and needs about 20 s to open the panel; ' +
        `computing can take a minute or more. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos).'),
        amount: z.number().int().min(-100).max(100).default(100).describe('−100…100 (default 100: the whole reflection is removed).'),
        quality: z.enum(['preview', 'standard', 'best']).default('standard'),
        remove: z.boolean().default(false).describe('Turn reflection removal off.'),
        preview: PreviewSchema
      }),
      annotations: { title: 'Remove reflections', ...WRITE }
    },
    withPreview(ctx, (args) => args.id, async (args) => {
      try {
        const snapshotIds = session.pending([args.id]);
        const snapshotName = session.snapshotName();
        const payload: Record<string, unknown> = { id: args.id, amount: args.amount, quality: args.quality, remove: args.remove };
        if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
        const raw = await requestLong(ctx, 'remove_reflections', payload, {
          what: `reflection removal on #${args.id}`,
          onDone: (done) => {
            const parsed = ReflectionResultSchema.safeParse(done);
            if (!parsed.success || parsed.data.action !== 'none') session.mark([args.id]);
          },
          stillRunning:
            `Lightroom is still computing the reflection removal of #${args.id} ("best" quality and large raws take longer). ` +
            'The change is being made: do not repeat the call. Other photos can be read, rendered and edited meanwhile; other removals, AI masks and Denoise wait their turn. Then check the photo with get_preview.'
        });
        const data = parsePluginResult(ReflectionResultSchema, raw, 'remove_reflections');
        if (data.action !== 'none') session.mark([data.photo.id]);
        const state = (s: z.infer<typeof ReflectionStateSchema>): string => (s.on ? `on, amount ${s.amount ?? '?'}, quality ${s.quality ?? '?'}` : 'off');
        const lines = [photoLine(data.photo)];
        if (data.action === 'none') {
          lines.push(`Nothing to change: reflection removal is already ${state(data.state)}.`);
        } else {
          lines.push(`Reflection removal ${state(data.before)} → ${state(data.state)} in ${Math.round((data.ms ?? 0) / 1000)} s (panel ready after ${Math.round((data.panelMs ?? 0) / 1000)} s).`);
          const blend = blendValue(data.filter?.areas?.[0]?.blend);
          if (data.filter && blend !== undefined) {
            const stored = Math.round(blend * 100);
            lines.push(`Stored as Lightroom's filter "${data.filter.name ?? 'Reflections'}" at ${stored} %.`);
            if (!args.remove && Math.abs(stored) !== Math.abs(args.amount)) {
              lines.push(`Lightroom had stored ${stored} % instead of ${Math.abs(args.amount)} % when the call ended: check with get_develop_settings in a moment, or call again.`);
            }
          }
          if (data.callback === false) lines.push('Lightroom had not said it was finished when the call ended: the render may lag for a moment.');
          const expectedOn = !args.remove;
          if (data.state.on !== expectedOn || (expectedOn && (data.state.amount !== args.amount || data.state.quality !== args.quality))) {
            lines.push('Lightroom reports another state than the one asked: check the Remove > Reflections panel.');
          }
          const ai = aiLine(data.ai);
          if (ai) lines.push(ai);
          if ((data.snapshots ?? 0) > 0) lines.push(snapshotLine(snapshotName, data.snapshots ?? 0, 'change'));
          lines.push('Check the glass with get_preview (regions on it). Undo in Lightroom: Edit > Undo (Ctrl+Z).');
        }
        if (data.prefsRestored === false) lines.push(PREFS_NOT_RESTORED);
        return textResult(lines.join('\n'), {
          id: data.photo.id,
          action: data.action,
          before: data.before,
          after: data.state,
          ms: data.ms ?? null,
          prefsRestored: data.prefsRestored ?? null
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    })
  );
}
