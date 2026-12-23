import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { fitJpeg } from '../image/fit.js';
import { computeStats, statsChecks, statsText } from '../image/stats.js';
import { toLrError } from '../lr/errors.js';
import { keptText, renderPreviews } from '../lr/render-cache.js';
import type { ToolContext } from './context.js';

const PREVIEW_TIMEOUT_MS = 30_000;
export const WRITE_PREVIEW_SIZE = 1600;

/** The "preview" argument of the tools that change how a photo looks. */
export const PreviewSchema = z
  .boolean()
  .default(false)
  .describe(
    `Also return the photo as it looks after the change (exact render, ${WRITE_PREVIEW_SIZE} px, with its statistics), as get_preview with stats would: ` +
      'one call instead of two. With several photos: the first one. Not with dry_run.'
  );

type PhotoId = number | string;

/**
 * Wraps the handler of a write tool: with `preview: true` (and no dry run) the result also carries the exact render
 * of one photo and its statistics. A preview that fails never turns a successful write into an error.
 */
export function withPreview<A extends { preview?: boolean; dry_run?: boolean }>(
  ctx: ToolContext,
  pick: (args: A) => PhotoId | undefined,
  handler: (args: A) => Promise<CallToolResult>
): (args: A) => Promise<CallToolResult> {
  return async (args) => {
    const result = await handler(args);
    if (!args.preview || args.dry_run || result.isError) return result;
    const id = pick(args);
    if (id === undefined) return result;
    const started = Date.now();
    try {
      // A write drops the kept renders of the photos it changes: a photo the call left alone is not rendered again.
      const [file] = await renderPreviews(ctx.client, ctx.config.home, ctx.renders, [id], {
        maxSize: WRITE_PREVIEW_SIZE,
        quality: 0.85,
        mode: 'render',
        timeoutMs: PREVIEW_TIMEOUT_MS
      });
      if (!file?.data) throw new Error(file?.error ?? 'Lightroom returned no preview');
      const image = await fitJpeg(file.data, { maxEdge: WRITE_PREVIEW_SIZE });
      const stats = await computeStats(file.data);
      const lines = [
        `Preview of #${file.id} after the change — ${image.width} × ${image.height} px, ` +
          (file.source === 'cache'
            ? "Lightroom's stored preview (it may not show the change)"
            : file.kept
              ? keptText(file)
              : 'rendered with the current Develop settings') +
          '.'
      ];
      if (file.warning) lines.push(`Warning: ${file.warning}`);
      lines.push(statsText(stats));
      return {
        ...result,
        content: [...result.content, { type: 'image', data: image.data.toString('base64'), mimeType: 'image/jpeg' }, { type: 'text', text: lines.join('\n') }],
        structuredContent: { ...((result.structuredContent as Record<string, unknown> | undefined) ?? {}), preview: { id: file.id, width: image.width, height: image.height, source: file.source, kept: file.kept === true, stats, checks: statsChecks(stats), elapsedMs: Date.now() - started } }
      };
    } catch (error) {
      return {
        ...result,
        content: [...result.content, { type: 'text', text: `The change was made, but the preview could not be rendered (${toLrError(error).message}): call get_preview.` }]
      };
    }
  };
}
