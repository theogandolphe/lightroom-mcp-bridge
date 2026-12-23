import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Config } from '../config.js';
import type { LrClient } from '../lr/client.js';
import { LrError, toLrError } from '../lr/errors.js';
import type { RenderCache } from '../lr/render-cache.js';
import type { Logger } from '../log.js';
import type { PsLink } from '../ps/link.js';
import type { EditSession } from '../session.js';
import type { UndoRecorder } from '../undo/recorder.js';

export interface ToolContext {
  client: LrClient;
  config: Config;
  log: Logger;
  /** The Photoshop link (created by createServer when missing; it only listens once a Photoshop tool is called). */
  ps?: PsLink;
  /** Automatic snapshots of the current editing session (created by createServer when missing). */
  session?: EditSession;
  /** The last exact renders of the photos, until a write changes them (created by createServer when missing). */
  renders?: RenderCache;
  /** The record of this server's Develop writes, per photo, for undo_last_write (created by createServer when missing). */
  undo?: UndoRecorder;
}

/** Reminder appended to the descriptions of tools that modify Lightroom. */
export const HANDS_OFF =
  'While this runs, the user must not touch Lightroom (the plugin switches module and active photo).';

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

/** Annotations of a tool that changes photos in a way Lightroom can undo. */
export const WRITE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false
} as const;

export const UNDO_HINT =
  'Every change is a named step in the Develop history and can be undone: by undo_last_write (the last write on that photo, through the bridge) or in Lightroom (Edit > Undo).';

export function textResult(text: string, structured?: Record<string, unknown>): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text }] };
  if (structured) result.structuredContent = structured;
  return result;
}

/**
 * Long Lightroom operations in progress (AI Denoise…). Since the plugin's lanes (0.11) only the other heavy
 * computations wait behind them (Denoise, Enhance, AI masks, removals); a plugin not reloaded since holds every call.
 */
const longOperations = new Map<string, number>();

/** Registers a long operation; call the returned function when it ends. */
export function beginLongOperation(what: string, now: () => number = Date.now): () => void {
  longOperations.set(what, now());
  return () => {
    longOperations.delete(what);
  };
}

/** "AI Denoise on #12 (started 95 s ago)", or undefined when nothing long is running. */
export function longOperationNote(now: () => number = Date.now): string | undefined {
  if (longOperations.size === 0) return undefined;
  return [...longOperations].map(([what, since]) => `${what} (started ${Math.round((now() - since) / 1000)} s ago)`).join(', ');
}

/** The longest a Lightroom computation started through requestLong may take. */
const LONG_HARD_TIMEOUT_MS = 10 * 60_000;

/**
 * A plugin command that can outlast a tool call (the Claude app gives a tool about 60 s): AI masks of the Landscape
 * kind take about a minute per photo. The command keeps running in Lightroom; when it has not answered after
 * `config.longWaitMs` the call fails with STILL_RUNNING, which says not to repeat it, and `onDone` still runs when
 * Lightroom finishes (to record the write in the session).
 */
export async function requestLong(
  ctx: ToolContext,
  command: string,
  payload: Record<string, unknown>,
  options: { what: string; onDone?: (raw: unknown) => void; stillRunning?: string }
): Promise<unknown> {
  const end = beginLongOperation(options.what);
  const request = ctx.client.request(command, payload, { timeoutMs: LONG_HARD_TIMEOUT_MS }).finally(end);
  const settled = request.then((raw) => {
    options.onDone?.(raw);
    return { raw };
  });
  // A late failure has no caller left to report to.
  settled.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<{ raw?: undefined; late: true }>((resolve) => {
    timer = setTimeout(() => resolve({ late: true }), ctx.config.longWaitMs);
  });
  try {
    const first = await Promise.race([settled, late]);
    if ('late' in first) {
      throw new LrError(
        'STILL_RUNNING',
        options.stillRunning ??
          `Lightroom is still computing ${options.what} after ${Math.round(ctx.config.longWaitMs / 1000)} s (water, architecture, vegetation and ground masks take about a minute per photo). ` +
            'The change is being made: do not repeat the call. Other photos can be read, rendered and edited meanwhile; other AI masks, Denoise and removals wait their turn. Then check the photo with list_masks.'
      );
    }
    return first.raw;
  } finally {
    clearTimeout(timer);
  }
}

export function errorResult(error: unknown, log?: Logger): CallToolResult {
  const e = toLrError(error);
  log?.warn(`Tool failed: ${e.code}`, e.message);
  const busy = e.code === 'PLUGIN_TIMEOUT' ? longOperationNote() : undefined;
  const text = busy
    ? `Lightroom is still busy with ${busy}, and this call waited behind it. Try again in a moment (for Denoise, call denoise again with the same id to follow it). [${e.code}]`
    : `${e.message} [${e.code}]`;
  return {
    isError: true,
    content: [{ type: 'text', text }]
  };
}

/** Report line for the automatic snapshot. On virtual copies the plugin adds " · copy #id (name)". */
export function snapshotLine(name: string, count: number, before: 'change' | 'reset'): string {
  return `Snapshot "${name}" created on ${count} photo(s) before the ${before} (on a virtual copy the name ends with "· copy #id").`;
}
