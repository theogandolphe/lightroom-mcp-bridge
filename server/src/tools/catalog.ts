import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { STYLES, styleLabel } from '../style/levels.js';
import { errorResult, HANDS_OFF, READ_ONLY, textResult, type ToolContext } from './context.js';

const LIST_TIMEOUT_MS = 20_000;

/** A photo id: Lightroom's local number (preferred) or the photo UUID. */
export const PhotoIdSchema = z.union([z.number().int().positive(), z.string().min(1).max(64)]);

export const PhotoRowSchema = z.looseObject({
  id: z.number(),
  fileName: z.string().optional(),
  copyName: z.string().optional(),
  virtualCopy: z.boolean().optional(),
  rating: z.number().optional(),
  flag: z.string().optional(),
  label: z.string().optional(),
  captureTime: z.string().optional(),
  format: z.string().optional(),
  /** Claude fields of the Metadata panel (set only when filled in). */
  style: z.string().optional(),
  look: z.string().optional(),
  notes: z.string().optional()
});
export type PhotoRow = z.infer<typeof PhotoRowSchema>;

const CollectionsSchema = z.looseObject({
  collections: z.array(
    z.looseObject({
      id: z.number().optional(),
      name: z.string(),
      kind: z.string(),
      path: z.string(),
      count: z.number().optional()
    })
  ),
  truncated: z.boolean().optional()
});

const FoldersSchema = z.looseObject({
  folders: z.array(
    z.looseObject({
      path: z.string(),
      name: z.string(),
      depth: z.number(),
      count: z.number().optional()
    })
  ),
  truncated: z.boolean().optional()
});

const PhotoListSchema = z.looseObject({
  source: z.looseObject({ kind: z.string(), name: z.string().optional(), path: z.string().optional() }).optional(),
  sourceTotal: z.number(),
  total: z.number(),
  offset: z.number(),
  limit: z.number(),
  photos: z.array(PhotoRowSchema)
});

const PhotoInfoSchema = PhotoRowSchema.extend({
  uuid: z.string().optional(),
  path: z.string().optional(),
  folder: z.string().optional(),
  camera: z.string().optional(),
  lens: z.string().optional(),
  /** The camera body's serial number, when the raw records it (the dust map keeps one file per body). */
  serial: z.string().optional(),
  exposure: z.string().optional(),
  iso: z.string().optional(),
  focalLength: z.string().optional(),
  exposureBias: z.string().optional(),
  title: z.string().optional(),
  caption: z.string().optional(),
  keywords: z.array(z.string()).optional(),
  dimensions: z.object({ width: z.number(), height: z.number() }).optional(),
  croppedDimensions: z.object({ width: z.number(), height: z.number() }).optional(),
  cropped: z.boolean().optional(),
  masterId: z.number().optional(),
  virtualCopies: z.number().optional(),
  edited: z.boolean().optional(),
  lastEditTime: z.string().optional(),
  online: z.boolean().optional(),
  /** false when Lightroom has not loaded the Claude fields yet (plugin not reloaded). */
  styleFields: z.boolean().optional(),
  collections: z.array(z.looseObject({ id: z.number().optional(), name: z.string() })).optional()
});
export type PhotoInfo = z.infer<typeof PhotoInfoSchema>;

export const PhotoInfosSchema = z.looseObject({ photos: z.array(PhotoInfoSchema) });

const SelectionSchema = z.looseObject({
  selected: z.number(),
  requested: z.number(),
  activePhoto: PhotoRowSchema.optional(),
  sourceChanged: z.boolean().optional(),
  /** The Library filter that hid the photo and was turned off (clear_filter). */
  filterCleared: z.looseObject({ active: z.boolean().optional(), name: z.string().optional() }).optional()
});

/** Validates a plugin response; a mismatch is a protocol error, not a crash. */
export function parsePluginResult<T>(schema: z.ZodType<T>, raw: unknown, command: string): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues
    .slice(0, 3)
    .map((issue) => issue.path.join('.') || '(root)')
    .join(', ');
  throw new LrError('PROTOCOL', `Unexpected "${command}" response from the Lightroom plugin (fields: ${where}).`);
}

function stars(rating: number | undefined): string {
  const value = Math.max(0, Math.min(5, Math.round(rating ?? 0)));
  return value === 0 ? '-' : '★'.repeat(value);
}

function shortTime(iso: string | undefined): string {
  if (!iso) return '';
  return iso.slice(0, 16).replace('T', ' ');
}

/** One line per photo: `#10032  DSC02011.ARW  ★★★  pick  red  2026-06-14 18:32`. */
export function photoLine(row: PhotoRow): string {
  const parts = [`#${row.id}`, row.fileName ?? '?', stars(row.rating)];
  if (row.flag) parts.push(row.flag);
  if (row.label) parts.push(row.label);
  const time = shortTime(row.captureTime);
  if (time) parts.push(time);
  if (row.virtualCopy) parts.push(row.copyName ? `virtual copy "${row.copyName}"` : 'virtual copy');
  else if (row.copyName) parts.push(`"${row.copyName}"`);
  if (row.style || row.look) parts.push(`[${[row.style ? styleLabel(row.style) : '', row.look ? `look “${row.look}”` : ''].filter(Boolean).join(', ')}]`);
  return parts.join('  ');
}

function size(value: { width: number; height: number } | undefined): string | undefined {
  return value ? `${value.width} × ${value.height}` : undefined;
}

export function photoInfoText(info: PhotoInfo): string {
  const lines = [photoLine(info)];
  const add = (label: string, value: string | undefined | false): void => {
    if (value) lines.push(`  ${label}: ${value}`);
  };
  add('Camera', [info.camera, info.lens].filter(Boolean).join(', '));
  add('Exposure', [info.exposure, info.iso, info.focalLength, info.exposureBias].filter(Boolean).join(', '));
  const original = size(info.dimensions);
  const cropped = info.cropped ? size(info.croppedDimensions) : undefined;
  add('Size', original && cropped ? `${original}, cropped to ${cropped}` : original);
  add('Develop', info.edited === undefined ? undefined : info.edited ? 'edited' : 'not edited');
  if (info.virtualCopy) add('Virtual copy of', info.masterId ? `#${info.masterId}` : 'unknown master');
  else if (info.virtualCopies) add('Virtual copies', String(info.virtualCopies));
  add('Keywords', info.keywords?.join(', '));
  add('Title', info.title);
  add('Caption', info.caption);
  add('Collections', info.collections?.map((c) => c.name).join(', '));
  if (info.styleFields === false) {
    lines.push('  Claude fields: not loaded in Lightroom yet (reload the plugin); the style counts as Polished (default).');
  } else {
    add('Claude style', styleLabel(info.style));
    add('Claude look', info.look);
    add('Claude notes', info.notes);
  }
  add('File', info.path);
  if (info.online === false) lines.push('  Original file is OFFLINE (disk unplugged or file moved).');
  return lines.join('\n');
}

const ListPhotosInput = z.strictObject({
  source: z
    .enum(['selection', 'collection', 'folder', 'all'])
    .default('selection')
    .describe('Where to take the photos from. "selection" = the photos selected in Lightroom right now.'),
  collectionId: z.number().int().optional().describe('Collection or collection set id (from list_collections), when source is "collection".'),
  folderPath: z.string().optional().describe('Folder path (from list_folders), when source is "folder".'),
  recursive: z.boolean().optional().describe('For a folder: include subfolders (default true).'),
  minRating: z.number().int().min(0).max(5).optional().describe('Keep photos with at least this many stars.'),
  maxRating: z.number().int().min(0).max(5).optional().describe('Keep photos with at most this many stars (0 = unrated only).'),
  flag: z.enum(['pick', 'reject', 'none']).optional().describe('Keep only picks, rejects, or unflagged photos.'),
  label: z.enum(['red', 'yellow', 'green', 'blue', 'purple', 'none']).optional().describe('Keep only this color label.'),
  keyword: z.string().max(100).optional().describe('Keep photos whose keywords contain this text (case-insensitive).'),
  capturedFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('First capture day to keep, YYYY-MM-DD.'),
  capturedTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last capture day to keep, YYYY-MM-DD.'),
  edited: z.boolean().optional().describe('true = only photos with Develop adjustments, false = only untouched photos.'),
  style: z
    .enum([...STYLES, 'none'])
    .optional()
    .describe('Keep photos whose "Claude style" field (Metadata panel) is this level; "none" = field empty (Polished by default).'),
  sort: z.enum(['captureTime', 'fileName']).default('captureTime'),
  ascending: z.boolean().default(true),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(50)
});
export type ListPhotosArgs = z.infer<typeof ListPhotosInput>;

export const PhotoFilterShape = ListPhotosInput.shape;

export async function listPhotos(ctx: ToolContext, args: Partial<ListPhotosArgs>): Promise<z.infer<typeof PhotoListSchema>> {
  if (args.source === 'collection' && args.collectionId === undefined) {
    throw new LrError('INVALID_PARAMS', 'collectionId is required when source is "collection" (see list_collections).');
  }
  if (args.source === 'folder' && !args.folderPath) {
    throw new LrError('INVALID_PARAMS', 'folderPath is required when source is "folder" (see list_folders).');
  }
  const raw = await ctx.client.request('list_photos', args, { timeoutMs: LIST_TIMEOUT_MS });
  return parsePluginResult(PhotoListSchema, raw, 'list_photos');
}

function sourceLabel(source: { kind: string; name?: string; path?: string } | undefined): string {
  if (!source) return 'photos';
  if (source.kind === 'selection') return 'the current selection';
  if (source.kind === 'all') return 'the whole catalog';
  if (source.kind === 'folder') return `folder ${source.path ?? ''}`.trim();
  return `${source.kind === 'set' ? 'collection set' : 'collection'} "${source.name ?? '?'}"`;
}

export function registerCatalogTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'list_collections',
    {
      title: 'List collections',
      description:
        'Lists the collection sets, collections and smart collections of the open Lightroom catalog, with their ids and photo counts. ' +
        'Use an id with list_photos (source "collection").',
      inputSchema: z.strictObject({
        counts: z.boolean().default(true).describe('Include the photo count of each collection (slower on big catalogs).')
      }),
      annotations: { title: 'List collections', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('list_collections', args, { timeoutMs: LIST_TIMEOUT_MS });
        const data = parsePluginResult(CollectionsSchema, raw, 'list_collections');
        const lines = data.collections.map((c) => {
          const depth = c.path.split('/').length - 1;
          const count = c.count === undefined ? '' : `  (${c.count})`;
          const kind = c.kind === 'set' ? 'set' : c.kind === 'smart' ? 'smart collection' : 'collection';
          return `${'  '.repeat(depth)}${c.name}${count}  — ${kind}${c.id === undefined ? '' : `, id ${c.id}`}`;
        });
        const text =
          data.collections.length === 0
            ? 'This catalog has no collections.'
            : lines.join('\n') + (data.truncated ? '\n(list truncated)' : '');
        return textResult(text, { collections: data.collections, truncated: data.truncated === true });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'list_folders',
    {
      title: 'List folders',
      description:
        'Lists the folders of the open Lightroom catalog (Folders panel) with their paths and photo counts. ' +
        'Use a path with list_photos (source "folder").',
      inputSchema: z.strictObject({
        counts: z.boolean().default(true).describe('Include the photo count of each folder, subfolders excluded.')
      }),
      annotations: { title: 'List folders', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('list_folders', args, { timeoutMs: LIST_TIMEOUT_MS });
        const data = parsePluginResult(FoldersSchema, raw, 'list_folders');
        const lines = data.folders.map((f) => {
          const count = f.count === undefined ? '' : `  (${f.count})`;
          return `${'  '.repeat(f.depth)}${f.depth === 0 ? f.path : f.name}${count}`;
        });
        const text =
          data.folders.length === 0
            ? 'This catalog has no folders.'
            : lines.join('\n') +
              (data.truncated ? '\n(list truncated)' : '') +
              '\nFull paths are in the structured result (folders[].path).';
        return textResult(text, { folders: data.folders, truncated: data.truncated === true });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'list_photos',
    {
      title: 'List photos',
      description:
        'Lists photos of the Lightroom catalog from the current selection, a collection, a folder or the whole catalog, ' +
        'with optional filters (stars, flag, color label, keyword, capture dates, edited or not). ' +
        'Returns one line per photo with its id (#number), used by every other tool. Results come in pages (offset / limit).',
      inputSchema: ListPhotosInput,
      annotations: { title: 'List photos', ...READ_ONLY }
    },
    async (args) => {
      try {
        const data = await listPhotos(ctx, args);
        const from = sourceLabel(data.source);
        let text: string;
        if (data.total === 0) {
          text =
            data.sourceTotal === 0
              ? data.source?.kind === 'selection'
                ? 'No photo is selected in Lightroom.'
                : `No photos in ${from}.`
              : `No photo matches the filters (${data.sourceTotal} photos in ${from}).`;
        } else {
          const first = data.offset + 1;
          const last = data.offset + data.photos.length;
          const filtered = data.total === data.sourceTotal ? '' : ` matching the filters (out of ${data.sourceTotal})`;
          const header = `${data.total} photo(s)${filtered} in ${from}` + (data.photos.length < data.total ? ` — showing ${first}–${last}` : '') + ':';
          const more = last < data.total ? `\nMore: call again with offset ${last}.` : '';
          text = [header, ...data.photos.map(photoLine)].join('\n') + more;
        }
        return textResult(text, data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'get_photo_info',
    {
      title: 'Photo details',
      description:
        'Details of 1 to 20 photos: camera, lens, exposure, dimensions and crop, capture time, stars, flag, color label, keywords, ' +
        'title and caption, virtual copy and master, whether it has Develop adjustments, collections, file path and whether the original is online.',
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(20).describe('Photo ids (the #numbers from list_photos).')
      }),
      annotations: { title: 'Photo details', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('get_photo_info', args, { timeoutMs: LIST_TIMEOUT_MS });
        const data = parsePluginResult(PhotoInfosSchema, raw, 'get_photo_info');
        return textResult(data.photos.map(photoInfoText).join('\n\n'), { photos: data.photos });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'select_photos',
    {
      title: 'Select photos',
      description:
        'Selects photos in Lightroom; the first id becomes the active photo. Does not change module. ' +
        "If a photo is not visible in the current Library source, Lightroom switches to the photo's folder. " +
        'A photo hidden by the Library filter bar cannot be selected: "clear_filter" turns the filter off when that happens ' +
        '(its values stay; Library > Enable Filters brings it back) and says so. ' +
        HANDS_OFF,
      inputSchema: z.strictObject({
        ids: z.array(PhotoIdSchema).min(1).max(200).describe('Photo ids; the first one becomes the active photo.'),
        clear_filter: z.boolean().default(false).describe('Turn off the Library filter bar if it hides the photo.')
      }),
      annotations: {
        title: 'Select photos',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request('select_photos', { ids: args.ids, clearFilter: args.clear_filter }, { timeoutMs: LIST_TIMEOUT_MS });
        const data = parsePluginResult(SelectionSchema, raw, 'select_photos');
        const lines = [`${data.selected} photo(s) selected in Lightroom.`];
        if (data.activePhoto) lines.push(`Active photo: ${photoLine(data.activePhoto)}`);
        if (data.sourceChanged) lines.push("The Library source was switched to the photo's folder.");
        if (data.filterCleared) lines.push('The Library filter bar hid the photo and was turned off; Library > Enable Filters (Ctrl+L) brings it back.');
        if (data.selected < data.requested) {
          lines.push(
            `${data.requested - data.selected} requested photo(s) could not be selected (hidden by a filter, a collapsed stack, or in another folder).`
          );
        }
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
