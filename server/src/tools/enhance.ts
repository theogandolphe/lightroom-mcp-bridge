import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { LrClient } from '../lr/client.js';
import { LrError } from '../lr/errors.js';
import { EditSession } from '../session.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { beginLongOperation, errorResult, HANDS_OFF, snapshotLine, textResult, WRITE, type ToolContext } from './context.js';

/** Lightroom computes Denoise before it answers: about 3 minutes for a 33 MP raw (measured on 15.6). */
/** From the moment the command is sent: several Denoise calls queue in the plugin (one computes at a time). */
const DENOISE_TIMEOUT_MS = 60 * 60_000;

const EnhanceStateSchema = z.looseObject({
  denoise: z.boolean(),
  amount: z.number().optional(),
  rawDetails: z.boolean().optional(),
  superResolution: z.boolean().optional()
});

const DenoiseResultSchema = z.looseObject({
  photo: PhotoRowSchema,
  before: EnhanceStateSchema,
  enhance: EnhanceStateSchema,
  action: z.enum(['applied', 'amount', 'removed', 'none']),
  ms: z.number().optional(),
  ai: z.looseObject({ ms: z.number().optional(), updated: z.boolean().optional(), error: z.string().optional() }).optional(),
  snapshots: z.number().optional()
});
type DenoiseResult = z.infer<typeof DenoiseResultSchema>;

/** Raw Details and Super Resolution are stored in the photo (measured on 16.0.1: Super Resolution 18 s on a 33 MP raw). */
const ENHANCE_TIMEOUT_MS = 30 * 60_000;

const SizeSchema = z.looseObject({ width: z.number(), height: z.number() });

const EnhanceResultSchema = z.looseObject({
  photo: PhotoRowSchema,
  kind: z.enum(['rawDetails', 'superRes']),
  before: EnhanceStateSchema,
  enhance: EnhanceStateSchema,
  action: z.enum(['applied', 'removed', 'none']),
  ms: z.number().optional(),
  ai: z.looseObject({ ms: z.number().optional(), updated: z.boolean().optional(), error: z.string().optional() }).optional(),
  sizeBefore: SizeSchema.optional(),
  size: SizeSchema.optional(),
  snapshots: z.number().optional()
});
type EnhanceResult = z.infer<typeof EnhanceResultSchema>;

const KIND = {
  raw_details: { plugin: 'rawDetails', label: 'Raw Details', state: 'rawDetails' },
  super_resolution: { plugin: 'superRes', label: 'Super Resolution', state: 'superResolution' }
} as const;

interface Job {
  id: number | string;
  label: string;
  startedAt: number;
  snapshotName: string;
  promise: Promise<unknown>;
}

const jobs = new WeakMap<LrClient, Map<string, Job>>();

/** Denoise and Enhance computations that may wait in Lightroom at once. */
const MAX_QUEUED = 12;

const MEANWHILE =
  'Reads, previews and edits of other photos go on meanwhile (plugin 0.11 or later); other Denoise, Enhance, AI mask and removal calls wait their turn.';

function stateText(state: z.infer<typeof EnhanceStateSchema>): string {
  return state.denoise ? `on, amount ${state.amount ?? '?'}` : 'off';
}

function aiLine(ai: DenoiseResult['ai']): string | undefined {
  if (!ai) return undefined;
  return ai.error
    ? `The AI masks could not be recomputed (${ai.error}): call update_ai_masks before get_preview.`
    : ai.updated === false
      ? 'The AI masks are still out of date: call update_ai_masks before get_preview.'
      : `The AI masks of the photo were recomputed${ai.ms !== undefined ? ` in ${(ai.ms / 1000).toFixed(1)} s` : ''}.`;
}

function duration(ms: number | undefined): string {
  if (ms === undefined || ms < 500) return '';
  return ` in ${ms >= 10_000 ? `${Math.round(ms / 1000)} s` : `${(ms / 1000).toFixed(1)} s`}`;
}

function sizeText(size: z.infer<typeof SizeSchema> | undefined): string {
  return size ? `${size.width} × ${size.height} px` : '?';
}

export function registerEnhanceTools(server: McpServer, ctx: ToolContext): void {
  const waitMs = ctx.config.longWaitMs;
  const session = ctx.session ?? new EditSession();
  const running = (): Map<string, Job> => {
    let map = jobs.get(ctx.client);
    if (!map) {
      map = new Map();
      jobs.set(ctx.client, map);
    }
    return map;
  };

  /**
   * Lightroom computes one at a time; the others wait their turn in the plugin (its lane for the Develop module),
   * so a batch can be started at once and each call followed. Past MAX_QUEUED the call is refused.
   */
  const busy = (map: Map<string, Job>): void => {
    if (map.size >= MAX_QUEUED) {
      const first = [...map.values()][0]!;
      throw new LrError(
        'BUSY',
        `${map.size} Denoise / Enhance computations are already waiting in Lightroom (the oldest: ${first.label} on #${first.id}, ` +
          `started ${Math.round((Date.now() - first.startedAt) / 1000)} s ago). Follow those first (same call, same id), then start this one.`
      );
    }
  };

  /** "2 other computations are ahead of it" for a job that waits behind others. */
  const ahead = (map: Map<string, Job>, job: Job): string => {
    const before = [...map.values()].filter((other) => other !== job && other.startedAt <= job.startedAt).length;
    return before > 0 ? ` ${before} other computation${before === 1 ? ' is' : 's are'} ahead of it in Lightroom.` : '';
  };

  /** Waits for a job up to the long-call limit; the job is kept until a call has read its outcome. */
  const follow = async <T>(map: Map<string, Job>, key: string, job: Job): Promise<{ data?: T }> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        (job.promise as Promise<T>).then((data) => ({ data })),
        new Promise<{ data?: undefined }>((resolve) => {
          timer = setTimeout(() => resolve({}), waitMs);
        })
      ]);
    } catch (error) {
      map.delete(key);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  server.registerTool(
    'denoise',
    {
      title: 'AI Denoise',
      description:
        "Applies Lightroom's AI Denoise (Detail > Denoise) to one raw photo, changes its amount, or removes it. " +
        'For high-ISO photos (about ISO 3200 and above) and photos whose shadows are lifted a lot; it is not a default step: ' +
        'a clean low-ISO file gains nothing. amount 1–100 (Lightroom\'s default 50; 30–45 keeps more fine texture, above 65 skin and foliage turn waxy). ' +
        'Lightroom computes the first application for 15 s to 4 minutes per photo (shortest before the photo has AI masks: denoise first, then edit); ' +
        'other photos can be read, rendered and edited meanwhile, and several denoise calls may be started at once: they compute one after the other. The call answers after ' +
        `${Math.round(ctx.config.longWaitMs / 1000)} s at the latest, and calling it again with the same id follows the computation and gives the result. ` +
        'Changing the amount of a denoised photo and removing Denoise ("remove": true) are immediate. ' +
        'The AI masks of the photo are recomputed afterwards. With Denoise on, leave the manual Luminance noise reduction at 0 ' +
        `and judge at 100 % in Lightroom (a 1600 px preview hides the noise). ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos). One photo per call.'),
        amount: z.number().int().min(1).max(100).default(50).describe('Denoise amount, 1–100.'),
        remove: z.boolean().default(false).describe('Take Denoise off instead (immediate).')
      }),
      annotations: { title: 'AI Denoise', ...WRITE }
    },
    async (args) => {
      try {
        const key = `denoise:${args.id}`;
        const map = running();
        let job = map.get(key);
        if (!job) {
          busy(map);
          const snapshotIds = session.pending([args.id]);
          const snapshotName = session.snapshotName();
          const payload: Record<string, unknown> = { id: args.id, amount: args.amount, remove: args.remove };
          if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
          const end = beginLongOperation(`AI Denoise on #${args.id}`);
          const promise = ctx.client
            .request('denoise', payload, { timeoutMs: DENOISE_TIMEOUT_MS })
            .then((raw) => {
              const data = parsePluginResult(DenoiseResultSchema, raw, 'denoise');
              if (data.action !== 'none') session.mark([args.id]);
              return data;
            })
            .finally(end);
          // The job is kept until a call has read its outcome.
          promise.catch(() => undefined);
          job = { id: args.id, label: 'Denoise', startedAt: Date.now(), snapshotName, promise };
          map.set(key, job);
        }

        const waited = await follow<DenoiseResult>(map, key, job);
        if (!waited.data) {
          const seconds = Math.round((Date.now() - job.startedAt) / 1000);
          return textResult(
            `Lightroom is computing Denoise on #${job.id} (${seconds} s so far; usually 15 s to 4 minutes, the Lightroom window title shows the progress).${ahead(map, job)} ` +
              `${MEANWHILE} Call denoise again with the same id to get the result.`,
            { id: job.id, running: true, elapsedMs: Date.now() - job.startedAt }
          );
        }
        map.delete(key);
        const data = waited.data;
        const lines: string[] = [];
        const time = duration(data.ms);
        if (data.action === 'applied') lines.push(`AI Denoise applied at ${data.enhance.amount ?? args.amount}${time}.`);
        else if (data.action === 'amount') lines.push(`Denoise amount ${data.before.amount ?? '?'} → ${data.enhance.amount ?? args.amount}.`);
        else if (data.action === 'removed') lines.push('AI Denoise removed.');
        else lines.push(`Nothing to change: Denoise is already ${stateText(data.enhance)}.`);
        lines.push(`${photoLine(data.photo)}\n  Denoise: ${stateText(data.before)} → ${stateText(data.enhance)}`);
        const ai = aiLine(data.ai);
        if (ai) lines.push(ai);
        if ((data.snapshots ?? 0) > 0) lines.push(snapshotLine(job.snapshotName, data.snapshots ?? 0, 'change'));
        if (data.action === 'applied') {
          lines.push('Judge the grain at 100 % in Lightroom. To change the strength call denoise with another amount (immediate); "remove": true takes it off.');
        }
        return textResult(lines.join('\n'), {
          id: data.photo.id,
          action: data.action,
          before: data.before,
          enhance: data.enhance,
          computeMs: data.ms,
          running: false
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'enhance',
    {
      title: 'Raw Details and Super Resolution',
      description:
        "Turns Lightroom's Raw Details or Super Resolution (Detail > Enhance) on or off for one raw photo. Only when the user asks for it. " +
        'Both are stored inside the photo, like Denoise: no new file is written and no photo is added. ' +
        'raw_details: finer demosaicing (fine textures, edges, fewer artifacts), the pixel size is unchanged; Denoise and Super Resolution already include it. ' +
        'super_resolution: doubles the width and height of the photo (four times the pixels) for a large print or a tight crop; ' +
        'exports get four times bigger, so leave it off for the web. Best on a virtual copy (create_virtual_copy) so the original keeps its size. ' +
        `The first application takes seconds to minutes (other photos can be read, rendered and edited meanwhile): the call answers after ${Math.round(ctx.config.longWaitMs / 1000)} s at the latest, ` +
        'and calling again with the same arguments gives the result. Turning it off ("remove": true) and on again is immediate. ' +
        `The AI masks of the photo are recomputed afterwards. ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        id: PhotoIdSchema.describe('Photo id (the #number from list_photos). One photo per call.'),
        kind: z.enum(['raw_details', 'super_resolution']).describe('raw_details or super_resolution.'),
        remove: z.boolean().default(false).describe('Turn it off instead (immediate).')
      }),
      annotations: { title: 'Raw Details and Super Resolution', ...WRITE }
    },
    async (args) => {
      try {
        const kind = KIND[args.kind];
        const key = `enhance:${args.id}:${args.kind}:${args.remove}`;
        const map = running();
        let job = map.get(key);
        if (!job) {
          busy(map);
          const snapshotIds = session.pending([args.id]);
          const snapshotName = session.snapshotName();
          const payload: Record<string, unknown> = { id: args.id, kind: kind.plugin, remove: args.remove };
          if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
          const end = beginLongOperation(`${kind.label} on #${args.id}`);
          const promise = ctx.client
            .request('enhance', payload, { timeoutMs: ENHANCE_TIMEOUT_MS })
            .then((raw) => {
              const data = parsePluginResult(EnhanceResultSchema, raw, 'enhance');
              if (data.action !== 'none') session.mark([args.id]);
              return data;
            })
            .finally(end);
          promise.catch(() => undefined);
          job = { id: args.id, label: kind.label, startedAt: Date.now(), snapshotName, promise };
          map.set(key, job);
        }

        const waited = await follow<EnhanceResult>(map, key, job);
        if (!waited.data) {
          const seconds = Math.round((Date.now() - job.startedAt) / 1000);
          return textResult(
            `Lightroom is computing ${kind.label} on #${job.id} (${seconds} s so far).${ahead(map, job)} ` +
              `${MEANWHILE} Call enhance again with the same arguments to get the result.`,
            { id: job.id, running: true, elapsedMs: Date.now() - job.startedAt }
          );
        }
        map.delete(key);
        const data = waited.data;
        const on = (state: z.infer<typeof EnhanceStateSchema>): string => (state[kind.state] ? 'on' : 'off');
        const lines: string[] = [];
        if (data.action === 'applied') lines.push(`${kind.label} turned on${duration(data.ms)}.`);
        else if (data.action === 'removed') lines.push(`${kind.label} turned off.`);
        else lines.push(`Nothing to change: ${kind.label} is already ${on(data.enhance)}.`);
        lines.push(`${photoLine(data.photo)}\n  ${kind.label}: ${on(data.before)} → ${on(data.enhance)}`);
        if (data.sizeBefore && data.size && (data.sizeBefore.width !== data.size.width || data.sizeBefore.height !== data.size.height)) {
          lines.push(`Size (after crop): ${sizeText(data.sizeBefore)} → ${sizeText(data.size)}.`);
        }
        const ai = aiLine(data.ai);
        if (ai) lines.push(ai);
        if ((data.snapshots ?? 0) > 0) lines.push(snapshotLine(job.snapshotName, data.snapshots ?? 0, 'change'));
        if (data.action === 'applied' && args.kind === 'super_resolution') {
          lines.push('Exports of this photo are now four times the pixels: give long_edge for anything but a large print. "remove": true takes it off.');
        }
        return textResult(lines.join('\n'), {
          id: data.photo.id,
          kind: args.kind,
          action: data.action,
          before: data.before,
          enhance: data.enhance,
          sizeBefore: data.sizeBefore,
          size: data.size,
          computeMs: data.ms,
          running: false
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
