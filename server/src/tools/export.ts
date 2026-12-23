import type { McpServer } from '@modelcontextprotocol/server';
import { homedir } from 'node:os';
import { access, rename } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import * as z from 'zod';
import type { LrClient } from '../lr/client.js';
import { recordEditFiles } from '../files/edit-files.js';
import { checkDelivery, recordDelivered } from '../runs/gate.js';
import { LrError } from '../lr/errors.js';
import { parsePluginResult, PhotoIdSchema } from './catalog.js';
import { beginLongOperation, errorResult, textResult, type ToolContext } from './context.js';

/** A full-size JPEG of a 33 MP raw takes a few seconds; 50 of them a few minutes. */
const EXPORT_TIMEOUT_MS = 30 * 60_000;
export const MAX_EXPORT_PHOTOS = 50;

const ExportResultSchema = z.looseObject({
  dir: z.string().optional(),
  created: z.boolean().optional(),
  nextToOriginal: z.boolean().optional(),
  folders: z.preprocess((v) => (Array.isArray(v) ? v : undefined), z.array(z.string()).optional()),
  added: z.number().optional(),
  actionName: z.string().optional(),
  format: z.string().optional(),
  seconds: z.number().optional(),
  limitKb: z.number().optional(),
  bitDepth: z.number().optional(),
  // An empty Lua table arrives as {}.
  others: z.preprocess((v) => (Array.isArray(v) ? v : undefined), z.array(z.looseObject({ path: z.string(), bytes: z.number().optional() })).optional()),
  files: z.array(
    z.looseObject({
      id: z.union([z.number(), z.string()]),
      fileName: z.string().optional(),
      copyName: z.string().optional(),
      virtualCopy: z.boolean().optional(),
      path: z.string().optional(),
      bytes: z.number().optional(),
      error: z.string().optional(),
      addedId: z.union([z.number(), z.string()]).optional(),
      stacked: z.boolean().optional(),
      stackPosition: z.number().optional(),
      addError: z.string().optional()
    })
  )
});
type ExportResult = z.infer<typeof ExportResultSchema>;

interface Job {
  dir: string;
  count: number;
  startedAt: number;
  promise: Promise<ExportResult>;
  /** Photos with an empty copyright field when the export started (undefined: it could not be read). */
  unsigned: Unsigned[] | undefined;
}

const jobs = new WeakMap<LrClient, Map<string, Job>>();

export const EXPORT_METADATA = ['all', 'all_except_camera', 'copyright_and_contact', 'copyright'] as const;
/** The values of LR_embeddedMetadataOption (SDK guide, "Lightroom Classic built-in property keys"). */
const LR_METADATA: Record<(typeof EXPORT_METADATA)[number], string> = {
  all: 'all',
  all_except_camera: 'allExceptCameraInfo',
  copyright_and_contact: 'copyrightAndContactOnly',
  copyright: 'copyrightOnly'
};

const CopyrightRowsSchema = z.looseObject({
  photos: z.array(
    z.looseObject({
      id: z.union([z.number(), z.string()]),
      fileName: z.string().optional(),
      copyName: z.string().optional(),
      // An empty Lua table arrives as [].
      before: z.preprocess((v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {}), z.record(z.string(), z.unknown()))
    })
  )
});

interface Unsigned {
  id: number | string;
  fileName?: string | undefined;
  copyName?: string | undefined;
}

/**
 * The photos whose copyright field is empty, read through the dry run of set_photo_text (nothing is written, no
 * history step). Undefined when the field could not be read: an export is never stopped by this read alone.
 */
export async function withoutCopyright(client: LrClient, ids: ReadonlyArray<number | string>): Promise<Unsigned[] | undefined> {
  try {
    const raw = await client.request('set_photo_text', { ids, text: { copyright: '' }, dryRun: true }, { timeoutMs: 30_000 });
    const data = parsePluginResult(CopyrightRowsSchema, raw, 'set_photo_text');
    return data.photos
      .filter((row) => typeof row.before.copyright !== 'string' || row.before.copyright.trim() === '')
      .map((row) => ({ id: row.id, fileName: row.fileName, copyName: row.copyName }));
  } catch {
    return undefined;
  }
}

/** Where exports go when no parent folder is given. */
export function defaultExportParent(): string {
  const fromEnv = process.env.CLB_EXPORT_DIR;
  return fromEnv && fromEnv !== '' ? fromEnv : join(homedir(), 'Pictures', 'Claude Exports');
}

// A folder name Windows accepts: no path separators or reserved characters, no trailing dot or space.
const FOLDER_NAME = /^[^<>:"/\\|?*\u0000-\u001f]+$/;

function unsignedList(photos: readonly Unsigned[]): string {
  const shown = photos.slice(0, 12).map((photo) => `#${photo.id}${photo.fileName ? ` ${photo.fileName}` : ''}`);
  return shown.join(', ') + (photos.length > shown.length ? `, and ${photos.length - shown.length} more` : '');
}

function megabytes(bytes: number | undefined): string {
  return bytes === undefined ? '' : ` (${(bytes / 1_048_576).toFixed(1)} MB)`;
}

export const EXPORT_FORMATS = ['jpeg', 'tiff', 'psd', 'dng', 'original'] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];
const LR_FORMAT: Record<ExportFormat, string> = { jpeg: 'JPEG', tiff: 'TIFF', psd: 'PSD', dng: 'DNG', original: 'ORIGINAL' };
/** Formats Lightroom renders: size, sharpening, color space and bit depth apply to them only. */
const RENDERED: ReadonlySet<ExportFormat> = new Set(['jpeg', 'tiff', 'psd']);
const FORMAT_LABEL: Record<ExportFormat, string> = { jpeg: 'JPEG', tiff: 'TIFF', psd: 'PSD', dng: 'DNG', original: 'original' };

const fileName = (path: string): string => path.split(/[\\/]/).pop() ?? path;

/**
 * Names the files of a new export folder "<name>-01", "<name>-02"… in the order of the ids given. Only files inside
 * that folder are touched (the bridge has just written them), and never over an existing file.
 */
export async function nameInOrder(
  files: Array<{ id: number | string; path?: string | undefined }>,
  ids: ReadonlyArray<number | string>,
  name: string,
  dir: string
): Promise<number> {
  const digits = Math.max(2, String(ids.length).length);
  let renamed = 0;
  for (const [index, id] of ids.entries()) {
    const file = files.find((f) => String(f.id) === String(id) && f.path);
    if (!file?.path) continue;
    const inside = relative(resolve(dir), resolve(file.path));
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) continue;
    const target = join(dirname(file.path), `${name}-${String(index + 1).padStart(digits, '0')}${extname(file.path).toLowerCase()}`);
    if (target === file.path) continue;
    const taken = await access(target).then(
      () => true,
      () => false
    );
    if (taken) continue;
    await rename(file.path, target);
    file.path = target;
    renamed += 1;
  }
  return renamed;
}

export function registerExportTools(server: McpServer, ctx: ToolContext): void {
  const waitMs = ctx.config.longWaitMs;
  const running = (): Map<string, Job> => {
    let map = jobs.get(ctx.client);
    if (!map) {
      map = new Map();
      jobs.set(ctx.client, map);
    }
    return map;
  };

  server.registerTool(
    'export_photos',
    {
      title: 'Export finished photos',
      description:
        `Exports 1 to ${MAX_EXPORT_PHOTOS} photos as finished files (JPEG, or 16-bit TIFF or PSD for print and retouching) with their current Develop settings, masks and crop, ` +
        'into a NEW folder: the folder is created by the call and an existing folder is refused, so no file on disk is ever replaced. ' +
        'Without "parent" the folder is made in Pictures\\Claude Exports of the user. Without "long_edge" the files are full size; ' +
        'for the web give long_edge (2048–3000) and keep "sharpen": "screen". "max_kb" (JPEG) lets Lightroom pick the quality to stay under an upload limit: ' +
        'give a long_edge with it, a full-size photo cannot go under about 1 MB. ' +
        '"format": "dng" writes a DNG that keeps the raw data and carries the Develop settings (for an archive, or another raw editor); ' +
        '"original" copies the original file as it is, with its settings beside it (an .xmp file for a raw, and an .acr file when the photo has AI masks or removals): ' +
        'neither is rendered, so size, sharpening and color space do not apply to them. ' +
        'Files keep the name of the original; a virtual copy with a copy name ' +
        'is written as "<name> - <copy name>", and photos that still share a name get "-2", "-3". Export only when the user asks for files, and only the versions they chose. ' +
        'The copyright field of the photos is read first: the answer names the photos that have none (their files carry no copyright and no author), and "require_copyright": true refuses the export instead. ' +
        '"run" makes it a delivery of that run (run_journal): nothing is exported unless every photo has a record with nothing open, a dust result, a 1:1 verdict and a section 4a review, ' +
        'and still has the Develop settings of its Final snapshot (create_snapshot with "run"); the refusal names each photo held back and why, and the ids that are ready. ' +
        '"next_to_original": true (only when the user asks for it, e.g. "stack the edit with the raw") writes each JPEG, TIFF or PSD into the folder of its original photo instead, ' +
        'named "<name>-Edit" (a virtual copy: "<name> - <copy name>"), never over an existing file (a number is added), then adds it to the catalog stacked on top of its photo, ' +
        'as Lightroom\'s Edit In does: no "folder" or "parent" then. The bridge never deletes the file afterwards. ' +
        'About 3–5 s per full-size photo: when it takes longer than the call may last, the answer says so and calling again with the same arguments gives the result. ' +
        'Each export adds an "Export" step to the Develop history of the photos (settings untouched). ' +
        'A photo whose AI masks are out of date is not exported (update_ai_masks first).',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_EXPORT_PHOTOS).describe('Photo ids (the #numbers from list_photos), usually virtual copies.'),
        folder: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .optional()
          .describe('Name of the new folder, e.g. "Travel 2026 - Selects - web". It must not exist yet. Required unless next_to_original.'),
        parent: z.string().trim().min(3).max(200).optional().describe('Full path of the existing folder to create it in (default: Pictures\\Claude Exports).'),
        format: z
          .enum(EXPORT_FORMATS)
          .default('jpeg')
          .describe('jpeg (default); tiff or psd (16 bit, for print or further retouching); dng (raw data kept, settings inside); original (the original file and its settings).'),
        quality: z.number().int().min(10).max(100).default(92).describe('JPEG quality, 10–100. Not used with max_kb.'),
        max_kb: z.number().int().min(50).max(100_000).optional().describe('JPEG only: target file size in kilobytes; Lightroom chooses the quality. Use it with long_edge.'),
        bit_depth: z.union([z.literal(8), z.literal(16)]).default(16).describe('TIFF and PSD: 16 (default) or 8 bits per channel.'),
        tiff_compression: z.enum(['none', 'zip']).default('none').describe('TIFF: none (default, opens everywhere) or zip (smaller, lossless).'),
        sequence_name: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe(
            'Name the files in the order of "ids": "Coast" gives Coast-01.jpg, Coast-02.jpg… (the order a set is meant to be seen in). ' +
              'Without it the files keep the names of their photos. Not with next_to_original, dng or original.'
          ),
        long_edge: z.number().int().min(256).max(30000).optional().describe('Longest side in pixels (never enlarged). Leave out for full size.'),
        sharpen: z.enum(['none', 'screen', 'matte', 'glossy']).default('screen').describe('Output sharpening, standard amount: screen, matte paper, glossy paper, or none.'),
        color_space: z.enum(['sRGB', 'AdobeRGB', 'ProPhotoRGB']).default('sRGB').describe('sRGB for screens and labs; AdobeRGB or ProPhotoRGB only for a print workflow that asks for it.'),
        metadata: z
          .enum(EXPORT_METADATA)
          .default('all')
          .describe(
            'Embedded metadata, as the "Include" menu of the Export dialog: all; all_except_camera (the caption, keywords, copyright and contact stay, the camera and Camera Raw details are left out); ' +
              'copyright_and_contact; or only the copyright. An empty copyright field exports as nothing: the answer names the photos that have none.'
          ),
        require_copyright: z
          .boolean()
          .default(false)
          .describe('true: refuse the export, before any file is written, when a photo has an empty copyright field (a delivery). Without it the export runs and the answer names those photos.'),
        run: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .optional()
          .describe('Name of the run this export delivers (run_journal). With it the delivery gate is checked first; leave it out for a test or a working export.'),
        remove_location: z.boolean().default(false).describe('Strip the GPS position (for photos shared in public).'),
        next_to_original: z
          .boolean()
          .default(false)
          .describe('true: write each file (JPEG, TIFF or PSD) beside its original photo, add it to the catalog and stack it with the photo. Only on the user\'s request.')
      }),
      annotations: { title: 'Export finished photos', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const nextTo = args.next_to_original;
        const rendered = RENDERED.has(args.format);
        if (nextTo) {
          if (args.folder !== undefined || args.parent !== undefined) {
            throw new LrError('INVALID_PARAMS', '"next_to_original" writes into the folder of each original: leave "folder" and "parent" out.');
          }
          if (!rendered) {
            throw new LrError(
              'INVALID_PARAMS',
              `"next_to_original" takes JPEG, TIFF or PSD files: a ${FORMAT_LABEL[args.format]} file beside its original would be a second copy of the raw. Export it to a new folder instead.`
            );
          }
        } else if (args.folder === undefined) {
          throw new LrError('INVALID_PARAMS', 'Give "folder", the name of the new folder to export into (or "next_to_original": true when the user asked for the files beside the originals).');
        } else if (!FOLDER_NAME.test(args.folder) || /[. ]$/.test(args.folder) || args.folder === '.' || args.folder === '..') {
          throw new LrError('INVALID_PARAMS', `"${args.folder}" is not a folder name: give a plain name without \\ / : * ? " < > | (the place goes in "parent").`);
        }
        if (args.max_kb !== undefined && args.format !== 'jpeg') throw new LrError('INVALID_PARAMS', '"max_kb" limits the size of a JPEG: it does not go with "format": "' + args.format + '".');
        if (args.long_edge !== undefined && !rendered) {
          throw new LrError('INVALID_PARAMS', `"long_edge" does not go with "format": "${args.format}": ${FORMAT_LABEL[args.format]} files keep the full raw data. Leave it out.`);
        }
        if (args.tiff_compression !== 'none' && args.format !== 'tiff') throw new LrError('INVALID_PARAMS', '"tiff_compression" only goes with "format": "tiff".');
        if (args.bit_depth !== 16 && args.format !== 'tiff' && args.format !== 'psd') throw new LrError('INVALID_PARAMS', '"bit_depth" only goes with "format": "tiff" or "psd".');
        if (args.sequence_name !== undefined) {
          if (nextTo || !rendered) throw new LrError('INVALID_PARAMS', '"sequence_name" names rendered files in a new folder: it does not go with "next_to_original", "dng" or "original".');
          if (!FOLDER_NAME.test(args.sequence_name) || /[. ]$/.test(args.sequence_name)) {
            throw new LrError('INVALID_PARAMS', `"${args.sequence_name}" cannot start a file name: give a plain name without \\ / : * ? " < > |.`);
          }
        }
        const parent = args.parent ?? defaultExportParent();
        if (!nextTo && !isAbsolute(parent)) throw new LrError('INVALID_PARAMS', `"parent" must be a full path (e.g. D:\\Exports), got "${parent}".`);
        const dir = nextTo ? 'the folders of the originals' : join(parent, args.folder ?? '');
        const key = nextTo ? `next to original: ${args.ids.join(',')}` : dir.toLowerCase();
        const map = running();
        let job = map.get(key);
        if (!job) {
          const other = [...map.values()][0];
          if (other) {
            throw new LrError(
              'BUSY',
              `Lightroom is still exporting ${other.count} photo(s) to ${other.dir} (started ${Math.round((Date.now() - other.startedAt) / 1000)} s ago): ` +
                'one export at a time. Call export_photos with that folder to follow it, then this one.'
            );
          }
          // The delivery gate (before it existed, files left before the dust pass, with known leftovers, and with
          // writes made after their Final snapshot).
          if (args.run !== undefined) {
            const gate = await checkDelivery(ctx.client, ctx.config.home, args.run, args.ids);
            if (gate.held.length > 0) {
              throw new LrError(
                'INVALID_PARAMS',
                `Delivery gate of the run "${args.run}": ${gate.held.length} of ${args.ids.length} photo(s) are held back, nothing was exported.\n` +
                  gate.held.map((photo) => `#${photo.id}: ${photo.reasons.join('; ')}.`).join('\n') +
                  `\n${gate.ready.length > 0 ? `Ready: ${gate.ready.map((id) => `#${id}`).join(', ')}.` : 'No photo is ready.'} ` +
                  'Finish or record each photo held back (run_journal "photo"), or export the ready ones alone and list the others as held back in the report.'
              );
            }
          }
          // An empty copyright field exports as nothing (one real delivery: 176 files without a name in them).
          const unsigned = args.format === 'original' ? [] : await withoutCopyright(ctx.client, args.ids);
          if (args.require_copyright && (unsigned === undefined || unsigned.length > 0)) {
            throw new LrError(
              'INVALID_PARAMS',
              unsigned === undefined
                ? 'The copyright field of these photos could not be read, and "require_copyright" asks for it: nothing was exported. Read it with set_photo_text (dry_run), then export again.'
                : `${unsigned.length} of ${args.ids.length} photo(s) have an empty copyright field (${unsignedList(unsigned)}): nothing was exported. ` +
                  'Apply the user’s metadata preset (list_metadata_presets, apply_metadata_preset) or write the field with set_photo_text, on their word, then export again.'
            );
          }
          const payload: Record<string, unknown> = {
            ids: args.ids,
            ...(nextTo ? { nextToOriginal: true, actionName: `Claude – add ${args.ids.length === 1 ? 'an export' : 'exports'} to the catalog` } : { dir }),
            format: LR_FORMAT[args.format],
            quality: args.quality / 100,
            colorSpace: args.color_space,
            metadata: LR_METADATA[args.metadata],
            removeLocation: args.remove_location
          };
          if (args.long_edge !== undefined) payload.longEdge = args.long_edge;
          if (rendered && args.sharpen !== 'none') payload.sharpen = args.sharpen;
          if (args.max_kb !== undefined) payload.limitKb = args.max_kb;
          if (args.format === 'tiff' || args.format === 'psd') payload.bitDepth = args.bit_depth;
          if (args.format === 'tiff' && args.tiff_compression !== 'none') payload.tiffCompression = args.tiff_compression;
          const end = beginLongOperation(`the export of ${args.ids.length} photo(s) to ${dir}`);
          const promise = ctx.client
            .request('export_photos', payload, { timeoutMs: EXPORT_TIMEOUT_MS })
            .then((raw) => parsePluginResult(ExportResultSchema, raw, 'export_photos'))
            .finally(end);
          // The job is kept until a call has read its outcome.
          promise.catch(() => undefined);
          job = { dir, count: args.ids.length, startedAt: Date.now(), promise, unsigned };
          map.set(key, job);
        }

        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([
          job.promise.then((data) => ({ data })),
          new Promise<{ data?: undefined }>((resolve) => {
            timer = setTimeout(() => resolve({}), waitMs);
          })
        ])
          .catch((error: unknown) => {
            map.delete(key);
            throw error;
          })
          .finally(() => clearTimeout(timer));

        if (!waited.data) {
          const seconds = Math.round((Date.now() - job.startedAt) / 1000);
          return textResult(
            `Lightroom is exporting ${job.count} photo(s) to ${job.dir} (${seconds} s so far). Other Lightroom calls go on meanwhile, previews a little slower. ` +
              'Call export_photos again with the same arguments to get the result; do not start another export.',
            { dir: job.dir, running: true, elapsedMs: Date.now() - job.startedAt }
          );
        }
        map.delete(key);
        const data = waited.data;
        const renamed = args.sequence_name !== undefined ? await nameInOrder(data.files, args.ids, args.sequence_name, dir) : undefined;
        const done = data.files.filter((file) => file.path);
        const failed = data.files.filter((file) => !file.path);
        // A PSD or TIFF written beside its original is a master Photoshop may open and save in place (ps_open, ps_save).
        const masters = data.nextToOriginal ? await recordEditFiles(ctx.config.home, done.map((file) => file.path ?? '')).catch(() => 0) : 0;
        if (args.run !== undefined) {
          await recordDelivered(ctx.config.home, args.run, done.map((file) => ({ id: file.id, path: file.path ?? '' }))).catch(() => undefined);
        }
        const others = data.others ?? [];
        const total = done.reduce((sum, file) => sum + (file.bytes ?? 0), 0) + others.reduce((sum, file) => sum + (file.bytes ?? 0), 0);
        const limit = data.limitKb ?? args.max_kb;
        const over = limit === undefined ? [] : done.filter((file) => (file.bytes ?? 0) > limit * 1024);
        const kind = { JPEG: 'JPEG', TIFF: `${data.bitDepth ?? 16}-bit TIFF`, PSD: `${data.bitDepth ?? 16}-bit PSD`, DNG: 'DNG', ORIGINAL: 'original' }[data.format ?? ''] ?? '';
        const where = data.nextToOriginal ? 'next to their originals' : `to the new folder ${data.dir}`;
        const lines = [
          done.length > 0
            ? `${done.length} photo(s) exported${kind ? ` as ${kind} file(s)` : ''} ${where}${data.seconds ? ` in ${data.seconds} s` : ''}${megabytes(total || undefined)}.`
            : `Nothing was exported${data.created || data.nextToOriginal ? '' : ' and no folder was created'}.`
        ];
        let unstacked = 0;
        for (const file of data.files) {
          const name = `#${file.id}  ${file.fileName ?? '?'}${file.virtualCopy ? `  virtual copy${file.copyName ? ` "${file.copyName}"` : ''}` : ''}`;
          if (!file.path) {
            lines.push(`${name} — not exported: ${file.error ?? 'unknown reason'}`);
            continue;
          }
          let line = `${name} → ${file.path}${megabytes(file.bytes)}`;
          if (data.nextToOriginal) {
            if (file.addedId !== undefined) {
              line += `, added as #${file.addedId}`;
              if (file.stacked) line += file.stackPosition === 1 ? `, on top of the stack of #${file.id}` : `, stacked with #${file.id}`;
              else {
                line += `, not stacked with #${file.id}`;
                unstacked += 1;
              }
            } else {
              line += ` — written, not added to the catalog: ${file.addError ?? 'unknown reason'}`;
            }
          }
          lines.push(line);
        }
        if (unstacked > 0) lines.push(`${unstacked} file(s) could not be stacked: check them in Lightroom (Photo > Stacking).`);
        if (others.length > 0) {
          lines.push(`Lightroom also wrote ${others.length} file(s) beside them (the settings of each original): ${others.map((file) => `${fileName(file.path)}${megabytes(file.bytes)}`).join(', ')}.`);
        }
        if (over.length > 0 && limit !== undefined) {
          lines.push(
            `${over.length} file(s) are larger than the ${limit} KB asked (${over.map((file) => `#${file.id} ${Math.round((file.bytes ?? 0) / 1024)} KB`).join(', ')}): ` +
              'Lightroom was already at its lowest quality. Export again to another new folder with a smaller "long_edge".'
          );
        } else if (limit !== undefined && done.length > 0) {
          lines.push(`Every file is under ${limit} KB (Lightroom chose the quality).`);
        }
        if (data.format === 'DNG' && done.length > 0) lines.push('A DNG keeps the raw data; the Develop settings travel inside it and are read by Lightroom and Camera Raw.');
        if (data.format === 'ORIGINAL' && done.length > 0) lines.push('These are copies of the original files, not rendered: the edit is in the files beside them and is read by Lightroom and Camera Raw only.');
        if (failed.length > 0 && done.length > 0) {
          lines.push(`${failed.length} photo(s) were not exported: fix the reason and export them again${data.nextToOriginal ? '' : ' to another new folder'}.`);
        }
        if (data.nextToOriginal && (data.added ?? 0) > 0) {
          lines.push(
            `The new files are in the folders of their originals and in the catalog — "${data.actionName ?? 'Claude – add exports to the catalog'}" (Edit > Undo in Lightroom takes the step back; the files stay on disk). ` +
              'The bridge never deletes the files: remove_from_catalog takes them out of the catalog on request, Delete from Disk in Lightroom removes the files too.'
          );
        }
        const unsigned = job.unsigned?.filter((photo) => done.some((file) => String(file.id) === String(photo.id)));
        if (unsigned && unsigned.length > 0) {
          lines.push(
            `${unsigned.length} of the exported photo(s) have an empty copyright field, so the file(s) carry no copyright and no author (${unsignedList(unsigned)}). ` +
              'For files that leave the machine: apply the user’s metadata preset (list_metadata_presets, apply_metadata_preset) or set_photo_text on their word, then export again to another new folder; "require_copyright": true refuses such an export.'
          );
        } else if (job.unsigned === undefined && args.format !== 'original' && done.length > 0) {
          lines.push('The copyright field of these photos could not be read before the export: check one file (set_photo_text with dry_run reads the field).');
        }
        if (masters > 0) {
          lines.push(`Photoshop may open and save ${masters === 1 ? 'this file' : 'these files'} in place (ps_open with the path): the bridge wrote ${masters === 1 ? 'it' : 'them'}.`);
        }
        if (args.run !== undefined && done.length > 0) lines.push(`Delivery gate of the run "${args.run}" passed for these photos; each is marked delivered in its journal record.`);
        if (renamed !== undefined) lines.push(`${renamed} file(s) named "${args.sequence_name}-NN" in the order given.`);
        if (done.length > 0) lines.push('Each exported photo has a new "Export" step in its Develop history; its settings are unchanged.');
        return textResult(lines.join('\n'), {
          dir: data.dir,
          nextToOriginal: data.nextToOriginal === true,
          running: false,
          format: args.format,
          added: done.filter((file) => file.addedId !== undefined).map((file) => ({ id: file.addedId, from: file.id, path: file.path, stacked: file.stacked })),
          exported: done.map((file) => ({ id: file.id, path: file.path, bytes: file.bytes })),
          others: others.map((file) => ({ path: file.path, bytes: file.bytes })),
          overLimit: over.map((file) => file.id),
          withoutCopyright: (unsigned ?? []).map((photo) => photo.id),
          failed: failed.map((file) => ({ id: file.id, error: file.error }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
