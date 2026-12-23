import type { McpServer } from '@modelcontextprotocol/server';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { parsePluginResult, PhotoIdSchema } from './catalog.js';
import { errorResult, HANDS_OFF, textResult, WRITE, type ToolContext } from './context.js';

/** Files per call given one by one, and per plugin call (one write block, one entry in Edit > Undo). */
export const MAX_ADD_FILES = 50;
/** Files one call may take from a folder; they go to Lightroom in groups of MAX_ADD_FILES. */
export const MAX_FOLDER_FILES = 500;
export const MAX_REMOVE_PHOTOS = 50;
const TIMEOUT_MS = 120_000;

/** Finished files (an export, another editor's output). */
export const RENDERED_EXTENSIONS = ['.jpg', '.jpeg', '.tif', '.tiff', '.psd', '.psb', '.png', '.heic', '.heif'] as const;
/** Raw files and DNG. */
export const RAW_EXTENSIONS = [
  '.dng', '.arw', '.srf', '.sr2', '.cr2', '.cr3', '.crw', '.nef', '.nrw', '.raf', '.orf', '.rw2', '.pef', '.srw', '.3fr', '.fff', '.iiq', '.x3f', '.erf', '.gpr'
] as const;
/** What add_to_catalog takes: photos, no videos. */
export const ADDABLE_EXTENSIONS: readonly string[] = [...RENDERED_EXTENSIONS, ...RAW_EXTENSIONS];

const FileRowSchema = z.looseObject({
  path: z.string(),
  id: z.union([z.number(), z.string()]).optional(),
  fileName: z.string().optional(),
  added: z.boolean().optional(),
  existed: z.boolean().optional(),
  stackWith: z.union([z.number(), z.string()]).optional(),
  stacked: z.boolean().optional(),
  stackError: z.string().optional(),
  error: z.string().optional()
});
type FileRow = z.infer<typeof FileRowSchema>;

const AddResultSchema = z.looseObject({
  added: z.number().optional(),
  existed: z.number().optional(),
  toAdd: z.number().optional(),
  position: z.string().optional(),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional(),
  files: z.array(FileRowSchema)
});

const RemoveResultSchema = z.looseObject({
  dryRun: z.boolean().optional(),
  masters: z.number().optional(),
  removed: z.number().optional(),
  ms: z.number().optional(),
  photos: z.array(
    z.looseObject({
      id: z.union([z.number(), z.string()]),
      fileName: z.string().optional(),
      copyName: z.string().optional(),
      path: z.string().optional(),
      virtualCopy: z.boolean().optional(),
      master: z.union([z.number(), z.string()]).optional(),
      copies: z.array(z.union([z.number(), z.string()])).optional(),
      fileExists: z.boolean().optional(),
      removed: z.boolean().optional(),
      fileKept: z.boolean().optional(),
      error: z.string().optional()
    })
  )
});

/** The real path of an existing file or folder (links followed); the plain resolved path when it does not exist. */
function realPath(path: string): string {
  const full = resolve(path);
  try {
    return existsSync(full) ? realpathSync.native(full) : full;
  } catch {
    return full;
  }
}

/**
 * Checks that `path` is a file the bridge may add to the catalog: a full path of a photo (rendered or raw, no
 * video). Returns the path to give Lightroom (links and ".." resolved).
 */
export function checkAddable(path: string): string {
  if (!isAbsolute(path)) throw new LrError('INVALID_PARAMS', `"${path}" is not a full path (e.g. D:\\Photos\\2026\\DSC00001.ARW).`);
  const extension = extname(path).toLowerCase();
  if (!ADDABLE_EXTENSIONS.includes(extension)) {
    throw new LrError('INVALID_PARAMS', `"${path}" is not a file this tool adds: it takes photos (${ADDABLE_EXTENSIONS.join(', ')}), not videos or other files.`);
  }
  return realPath(path);
}

/** The photos of a folder (sorted by name), with its subfolders when `recursive`. */
export function listAddable(folder: string, recursive: boolean): string[] {
  if (!isAbsolute(folder)) throw new LrError('INVALID_PARAMS', `"${folder}" is not a full path (e.g. D:\\Photos\\2026\\Coast).`);
  const root = realPath(folder);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new LrError('INVALID_PARAMS', `There is no folder ${folder}.`);
  const found: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive) walk(full);
      } else if (entry.isFile() && ADDABLE_EXTENSIONS.includes(extname(entry.name).toLowerCase())) {
        found.push(full);
        if (found.length > MAX_FOLDER_FILES) {
          throw new LrError('INVALID_PARAMS', `${folder} holds more than ${MAX_FOLDER_FILES} photos: add it in parts (one subfolder per call), or import it in Lightroom (File > Import Photos and Video).`);
        }
      }
    }
  };
  walk(root);
  return found;
}

const photoName = (photo: { id: number | string; fileName?: string; copyName?: string }): string =>
  `#${photo.id}${photo.fileName ? ` ${photo.fileName}` : ''}${photo.copyName ? ` (${photo.copyName})` : ''}`;

export function registerImportTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'add_to_catalog',
    {
      title: 'Add photos to the catalog',
      description:
        'Adds photos to the Lightroom catalog where they are on disk, without moving, copying or renaming them (as "Add" in the Import dialog; no import preset is applied): ' +
        `either "files" (1 to ${MAX_ADD_FILES} full paths, each optionally stacked with the photo it came from through "stack_with"), ` +
        `or "folder" (every photo in that folder, up to ${MAX_FOLDER_FILES}; "recursive": true takes its subfolders too). ` +
        'Raw files, DNG, JPEG, TIFF, PSD, PNG and HEIC are taken; videos and other files are not. A file already in the catalog is reported, never added twice. ' +
        'Lightroom stacks photos of the same folder only: a file in another folder than its source is added and reported as not stacked ' +
        '(put both in a collection instead, with create_collection). Only when the user asks for it. ' +
        `"dry_run": true says what would be added. One entry in Edit > Undo per ${MAX_ADD_FILES} files.`,
      inputSchema: z.strictObject({
        files: z
          .array(
            z.strictObject({
              path: z.string().trim().min(4).max(400).describe('Full path of the file.'),
              stack_with: PhotoIdSchema.optional().describe('Id of the photo it comes from, to stack them (same folder only).')
            })
          )
          .min(1)
          .max(MAX_ADD_FILES)
          .optional()
          .describe(`The files to add (1 to ${MAX_ADD_FILES}). Give "files" or "folder".`),
        folder: z.string().trim().min(3).max(400).optional().describe(`Full path of a folder: every photo in it is added (up to ${MAX_FOLDER_FILES}).`),
        recursive: z.boolean().default(false).describe('With "folder": true also takes the photos of its subfolders.'),
        position: z.enum(['above', 'below']).default('above').describe('Where the new file goes in the stack of its source: above (default) or below.'),
        dry_run: z.boolean().default(false).describe('true: check the files and say what would be added, without changing the catalog.')
      }),
      annotations: { title: 'Add photos to the catalog', ...WRITE }
    },
    async (args) => {
      try {
        if ((args.files === undefined) === (args.folder === undefined)) {
          throw new LrError('INVALID_PARAMS', 'Give either "files" (full paths) or "folder" (a folder whose photos are all added), not both.');
        }
        if (args.recursive && args.folder === undefined) throw new LrError('INVALID_PARAMS', '"recursive" goes with "folder".');
        const seen = new Set<string>();
        let files: Array<{ path: string; stackWith?: number | string }>;
        if (args.folder !== undefined) {
          files = listAddable(args.folder, args.recursive).map((path) => ({ path }));
          if (files.length === 0) {
            return textResult(`No photo in ${args.folder}${args.recursive ? ' or its subfolders' : ' (its subfolders were not read: pass "recursive": true for them)'}. Nothing was added.`, {
              dryRun: args.dry_run,
              added: [],
              existed: [],
              failed: []
            });
          }
        } else {
          files = (args.files ?? []).map((file) => {
            const path = checkAddable(file.path);
            if (seen.has(path.toLowerCase())) throw new LrError('INVALID_PARAMS', `The same file is listed twice: ${file.path}`);
            seen.add(path.toLowerCase());
            return file.stack_with === undefined ? { path } : { path, stackWith: file.stack_with };
          });
        }

        const rows: FileRow[] = [];
        const actions: string[] = [];
        let dryRun = false;
        for (let start = 0; start < files.length; start += MAX_ADD_FILES) {
          const group = files.slice(start, start + MAX_ADD_FILES);
          const actionName = `Claude – add ${group.length} file${group.length === 1 ? '' : 's'} to the catalog`;
          const raw = await ctx.client.request(
            'add_to_catalog',
            { files: group, position: args.position, actionName, dryRun: args.dry_run },
            { timeoutMs: TIMEOUT_MS }
          );
          const data = parsePluginResult(AddResultSchema, raw, 'add_to_catalog');
          rows.push(...data.files);
          dryRun = dryRun || data.dryRun === true;
          if (data.actionName) actions.push(data.actionName);
        }

        const added = rows.filter((file) => file.added);
        const existed = rows.filter((file) => file.existed);
        const failed = rows.filter((file) => file.error);
        const wouldAdd = rows.filter((file) => !file.error && !file.existed && !file.added);
        const lines: string[] = [];
        if (dryRun) {
          lines.push(
            `Dry run: nothing was written. ${wouldAdd.length} file(s) would be added to the catalog` +
              `${existed.length > 0 ? `, ${existed.length} already in it` : ''}${failed.length > 0 ? `, ${failed.length} cannot be added` : ''}.`
          );
        } else if (added.length > 0) {
          lines.push(
            `${added.length} file(s) added to the catalog where they are (nothing moved)${existed.length > 0 ? `; ${existed.length} already in it` : ''}` +
              `${failed.length > 0 ? `; ${failed.length} not added` : ''} — "${actions[0] ?? 'Claude – add to catalog'}"${actions.length > 1 ? ` (${actions.length} steps in Edit > Undo)` : ''}.`
          );
        } else {
          lines.push(`Nothing was added${existed.length > 0 ? `: ${existed.length} file(s) are already in the catalog` : ''}.`);
        }
        let unstacked = 0;
        for (const file of rows) {
          const parts = [file.path];
          if (file.error) parts.push(`— not added: ${file.error}`);
          else if (file.added) parts.push(`→ #${file.id ?? '?'}`);
          else if (file.existed) parts.push(`— already in the catalog as #${file.id ?? '?'}`);
          else parts.push('— would be added');
          if (file.stackWith !== undefined && !file.error) {
            if (dryRun && !file.existed) parts.push(`, to stack with #${file.stackWith}`);
            else if (file.stacked) parts.push(`, stacked with #${file.stackWith}`);
            else {
              parts.push(`, not stacked with #${file.stackWith}`);
              if (file.added) unstacked += 1;
            }
          }
          lines.push(parts.join(' ').replace(' ,', ','));
        }
        if (unstacked > 0) {
          lines.push(
            `${unstacked} file(s) could not be stacked: Lightroom stacks photos of the same folder only, and these are in another folder than their source. ` +
              'To keep them together, put both in a collection (create_collection or add_to_collection).'
          );
        }
        if (added.length > 0) {
          lines.push('The new photos are in the Folders panel under their own folder. To take them out again: Edit > Undo (Ctrl+Z) in Lightroom, or remove_from_catalog (the files stay on disk).');
        }
        return textResult(lines.join('\n'), {
          dryRun,
          added: added.map((file) => ({ id: file.id, path: file.path, stacked: file.stacked })),
          existed: existed.map((file) => ({ id: file.id, path: file.path })),
          failed: failed.map((file) => ({ path: file.path, error: file.error }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'remove_from_catalog',
    {
      title: 'Remove photos from the catalog',
      description:
        `Takes 1 to ${MAX_REMOVE_PHOTOS} photos out of the Lightroom catalog (Photo > Remove Photos). The files on disk are never deleted, moved or changed: ` +
        'only the catalog entries go, with their Develop settings, history, snapshots, keywords and collection memberships. ' +
        'A dry run by default: it lists what would go (each virtual copy, each original and the virtual copies that go with it) and removes nothing; ' +
        'call again with "dry_run": false to remove. Virtual copies are removed as asked. An original (a master photo) is removed only with "masters": true, ' +
        'because its virtual copies and every edit not saved to XMP are lost with it; the file can be added again with add_to_catalog, without those edits. ' +
        'Only when the user asks to remove these photos, named by id or after they saw the dry run: never to tidy up on your own. ' +
        'It opens the Library grid (Lightroom removes only the active photo in Develop) and leaves Lightroom there. ' +
        HANDS_OFF,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(MAX_REMOVE_PHOTOS).describe(`Photo ids to remove (1 to ${MAX_REMOVE_PHOTOS}).`),
        masters: z.boolean().default(false).describe('true: originals among the ids are removed too, with their virtual copies. Without it, a call that names an original removes nothing.'),
        dry_run: z.boolean().default(true).describe('true (default): list what would be removed, remove nothing. false: remove.')
      }),
      annotations: { title: 'Remove photos from the catalog', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const keys = args.ids.map((id) => String(id));
        if (new Set(keys).size !== keys.length) throw new LrError('INVALID_PARAMS', 'The same photo is listed twice.');
        // Always read first: what the photos are decides whether the removal may go on.
        const before = parsePluginResult(
          RemoveResultSchema,
          await ctx.client.request('remove_from_catalog', { ids: args.ids, dryRun: true }, { timeoutMs: TIMEOUT_MS }),
          'remove_from_catalog'
        );
        const originals = before.photos.filter((photo) => !photo.virtualCopy);
        const describe = (photo: (typeof before.photos)[number]): string => {
          const copies = photo.copies ?? [];
          const kind = photo.virtualCopy
            ? `virtual copy${photo.master !== undefined ? ` of #${photo.master}` : ''}`
            : `original${copies.length > 0 ? `, with its ${copies.length} virtual cop${copies.length === 1 ? 'y' : 'ies'} (${copies.map((id) => `#${id}`).join(', ')})` : ''}`;
          return `${photoName(photo)} — ${kind}${photo.path ? `; file ${photo.path}` : ''}${photo.fileExists === false ? ' (not found on disk)' : ''}`;
        };

        if (args.dry_run) {
          const lines = [
            `Dry run: nothing was removed. ${before.photos.length} photo(s) would leave the catalog; no file on disk would be deleted.`,
            ...before.photos.map(describe)
          ];
          if (originals.length > 0) {
            lines.push(
              `${originals.length} of them ${originals.length === 1 ? 'is an original' : 'are originals'}: removing one also removes its virtual copies and every edit not saved to XMP. ` +
                (args.masters ? 'Call again with "dry_run": false to remove.' : 'Call again with "dry_run": false and "masters": true to remove them, or leave them out.')
            );
          } else {
            lines.push('Call again with "dry_run": false to remove.');
          }
          return textResult(lines.join('\n'), { dryRun: true, removed: [], wouldRemove: before.photos.map((photo) => photo.id), originals: originals.map((photo) => photo.id) });
        }
        if (originals.length > 0 && !args.masters) {
          throw new LrError(
            'INVALID_PARAMS',
            `${originals.map(photoName).join(', ')} ${originals.length === 1 ? 'is an original, not a virtual copy' : 'are originals, not virtual copies'}: removing one takes its virtual copies and its edits out of the catalog too. ` +
              'Nothing was removed. Pass "masters": true if the user asked for that, or leave them out.'
          );
        }

        const data = parsePluginResult(
          RemoveResultSchema,
          await ctx.client.request('remove_from_catalog', { ids: args.ids, dryRun: false, masters: args.masters }, { timeoutMs: TIMEOUT_MS }),
          'remove_from_catalog'
        );
        const removed = data.photos.filter((photo) => photo.removed);
        const left = data.photos.filter((photo) => !photo.removed);
        const missingFiles = removed.filter((photo) => photo.fileExists && photo.fileKept === false);
        const lines: string[] = [];
        if (removed.length > 0) {
          lines.push(`${removed.length} photo(s) removed from the catalog. No file was deleted: ${missingFiles.length === 0 ? 'every file is still on disk' : 'see below'}.`);
        } else {
          lines.push('Nothing was removed.');
        }
        for (const photo of data.photos) {
          lines.push(`${describe(photo)} — ${photo.removed ? 'removed' : `not removed${photo.error ? `: ${photo.error}` : ''}`}`);
        }
        if (missingFiles.length > 0) {
          lines.push(`Warning: ${missingFiles.length} file(s) were on disk before and are not found now: ${missingFiles.map((photo) => photo.path).join(', ')}. Check the Recycle Bin and tell the user.`);
        }
        if (left.length > 0) {
          lines.push('If Lightroom shows a dialog, the user has to answer it; then run list_photos to see what is left.');
        }
        if (removed.length > 0) {
          lines.push('To get one back: add_to_catalog adds its file again, without the edits that were only in the catalog.');
        }
        return textResult(lines.join('\n'), {
          dryRun: false,
          removed: removed.map((photo) => ({ id: photo.id, path: photo.path, virtualCopy: photo.virtualCopy === true, fileKept: photo.fileKept })),
          notRemoved: left.map((photo) => ({ id: photo.id, error: photo.error }))
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
