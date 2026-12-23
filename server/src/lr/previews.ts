import { randomUUID } from 'node:crypto';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import * as z from 'zod';
import type { Logger } from '../log.js';
import type { LrClient } from './client.js';
import { LrError } from './errors.js';

const STALE_AFTER_MS = 60 * 60 * 1000;
const REQUEST_DIR = /^[A-Za-z0-9-]{8,64}$/;

const ExportSchema = z.looseObject({
  previews: z.array(
    z.looseObject({
      id: z.number(),
      path: z.string().optional(),
      source: z.string().optional(),
      warning: z.string().optional(),
      error: z.string().optional(),
      fileName: z.string().optional(),
      copyName: z.string().optional(),
      virtualCopy: z.boolean().optional()
    })
  )
});

export interface PreviewFile {
  id: number;
  /** JPEG bytes; absent when Lightroom could not produce the preview (see `error`). */
  data?: Buffer;
  /** "render" = exported with the current Develop settings; "cache" = Lightroom's stored preview. */
  source?: string;
  warning?: string;
  error?: string;
  fileName?: string;
  copyName?: string;
  virtualCopy?: boolean;
}

export interface ExportOptions {
  maxSize: number;
  quality: number;
  /** "render" (exact) or "cache" (fast, possibly out of date). */
  mode: 'render' | 'cache';
  timeoutMs: number;
  /** No size limit: the photo at its full (cropped) size, for 1:1 zoom crops. */
  full?: boolean;
  /** "tiff16": a 16-bit ProPhoto RGB TIFF (always rendered), for gamut measures; default a JPEG in sRGB. */
  format?: 'jpeg' | 'tiff16';
}

export function previewsDir(home: string): string {
  return join(home, 'previews');
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * Asks the plugin to write preview JPEGs, reads them, then deletes the request folder.
 * Only files inside our own `previews/<request id>/` folder are ever read or deleted.
 */
export async function exportPreviews(
  client: LrClient,
  home: string,
  ids: Array<number | string>,
  options: ExportOptions
): Promise<PreviewFile[]> {
  const requestId = randomUUID();
  const dir = join(previewsDir(home), requestId);
  try {
    const raw = await client.request(
      'export_previews',
      {
        ids,
        maxSize: options.maxSize,
        quality: options.quality,
        mode: options.mode,
        requestId,
        ...(options.full ? { full: true } : {}),
        ...(options.format === 'tiff16' ? { format: 'tiff16' } : {})
      },
      { timeoutMs: options.timeoutMs }
    );
    const parsed = ExportSchema.safeParse(raw);
    if (!parsed.success) {
      throw new LrError('PROTOCOL', 'Unexpected "export_previews" response from the Lightroom plugin.');
    }
    const files: PreviewFile[] = [];
    for (const entry of parsed.data.previews) {
      const file: PreviewFile = {
        id: entry.id,
        source: entry.source,
        warning: entry.warning,
        error: entry.error,
        fileName: entry.fileName,
        copyName: entry.copyName,
        virtualCopy: entry.virtualCopy
      };
      if (entry.path) {
        if (!isInside(dir, entry.path)) {
          throw new LrError('PROTOCOL', `The plugin returned a preview outside its folder: ${entry.path}`);
        }
        try {
          file.data = await readFile(entry.path);
        } catch {
          file.error = 'The preview file written by Lightroom could not be read.';
        }
      }
      files.push(file);
    }
    return files;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Removes request folders left behind by an interrupted call (older than one hour). */
export async function cleanupStalePreviews(home: string, log?: Logger, now = Date.now()): Promise<number> {
  const root = previewsDir(home);
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!REQUEST_DIR.test(name)) continue;
    const dir = join(root, name);
    try {
      const info = await stat(dir);
      if (!info.isDirectory() || now - info.mtimeMs < STALE_AFTER_MS) continue;
      await rm(dir, { recursive: true, force: true });
      removed += 1;
    } catch {
      // someone else removed it, or it is in use: try again next time
    }
  }
  if (removed > 0) log?.info(`Removed ${removed} leftover preview folder(s)`);
  return removed;
}
