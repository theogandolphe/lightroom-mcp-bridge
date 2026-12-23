/**
 * Photoshop documents and layers: ps_open, ps_list_layers, ps_get_preview, ps_save, ps_close,
 * ps_set_layer, ps_delete_layer.
 *
 * The rules of the phase are enforced here, not in the plugin:
 * - files are opened and saved only inside the bridge's export folder (Pictures\Claude Exports, CLB_EXPORT_DIR),
 *   plus the PSD and TIFF masters the bridge itself wrote beside an original (export_photos next_to_original,
 *   listed in edit-files.json); a save never replaces a file the bridge did not write in place;
 * - a document is changed, saved or closed only when it is Claude's: opened by ps_open, in the export folder, or
 *   named by the user (ps_open with doc);
 * - only Claude's layers (the top "Claude" group, its content, "Claude – …" layers) are changed or deleted.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, extname, isAbsolute, normalize, sep } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { fitJpeg } from '../image/fit.js';
import { drawOverlays, GUIDE_KINDS, GUIDES_LEGEND, guidesSvg } from '../image/guides.js';
import { computeStats, statsChecks, statsText } from '../image/stats.js';
import { isEditFile } from '../files/edit-files.js';
import { LrError } from '../lr/errors.js';
import type { PsLink } from '../ps/link.js';
import { errorResult, READ_ONLY, textResult, WRITE, type ToolContext } from './context.js';
import { defaultExportParent } from './export.js';
import { imageResult, regionStats, RegionSchema, regionsSvg } from './preview.js';

export type PsContext = ToolContext & { ps: PsLink };

const OPEN_TIMEOUT_MS = 55_000;
const OPENABLE = new Set(['.psd', '.psb', '.tif', '.tiff']);
const SAVEABLE = new Set(['.psd', '.psb']);

export const BLEND_MODES = [
  'normal', 'dissolve', 'darken', 'multiply', 'color burn', 'linear burn', 'darker color', 'lighten', 'screen',
  'color dodge', 'linear dodge', 'lighter color', 'overlay', 'soft light', 'hard light', 'vivid light', 'linear light',
  'pin light', 'hard mix', 'difference', 'exclusion', 'subtract', 'divide', 'hue', 'saturation', 'color', 'luminosity',
  'pass through'
] as const;

const LayerSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  kind: z.string().optional(),
  depth: z.number().default(0),
  parentID: z.number().nullable().optional(),
  visible: z.boolean().nullable().optional(),
  opacity: z.number().nullable().optional(),
  blendMode: z.string().optional(),
  isBackground: z.boolean().optional(),
  locked: z.boolean().optional(),
  claude: z.boolean().default(false)
});
type Layer = z.infer<typeof LayerSchema>;

const DocumentSchema = z.looseObject({
  id: z.number(),
  name: z.string().nullable().optional(),
  path: z.string().nullable().optional(),
  width: z.number().nullable().optional(),
  height: z.number().nullable().optional(),
  bitsPerChannel: z.string().nullable().optional(),
  colorProfileName: z.string().nullable().optional(),
  saved: z.boolean().nullable().optional(),
  claimed: z.boolean().optional()
});
type PsDocument = z.infer<typeof DocumentSchema>;

const InfoSchema = z.looseObject({
  document: DocumentSchema,
  layers: z.array(LayerSchema).default([]),
  selections: z.array(z.string()).default([])
});
export type Info = z.infer<typeof InfoSchema>;

export const DocIdSchema = z.number().int().positive().describe('Photoshop document id (from ps_status or ps_open). Default: the active document.');

/** The folder the bridge writes into; every file Photoshop opens or saves for Claude is inside it. */
export function bridgeRoot(): string {
  return normalize(defaultExportParent());
}

/** True when `path` is strictly inside `root` (case-insensitive, as on Windows). */
export function isInside(path: string, root: string): boolean {
  const p = normalize(path).toLowerCase();
  const r = normalize(root).toLowerCase().replace(/[\\/]+$/, '');
  return p.startsWith(r + sep.toLowerCase()) || p.startsWith(r + '/') || p.startsWith(r + '\\');
}

export function parseInfo(raw: unknown): Info {
  const parsed = InfoSchema.safeParse(raw);
  if (!parsed.success) throw new LrError('PROTOCOL', 'Unexpected answer from the Photoshop plugin (document info).');
  return parsed.data;
}

export async function docInfo(ctx: PsContext, doc: number | undefined): Promise<Info> {
  return parseInfo(await ctx.ps.request('doc_info', doc === undefined ? {} : { documentID: doc }));
}

/** True when the bridge made the file at `path`: inside its export folder, or a master it wrote beside an original. */
export function isBridgeFile(path: string, root: string, home?: string): boolean {
  return isInside(path, root) || (home !== undefined && isEditFile(home, path));
}

/** Claude may change, save or close this document. `home` (the shared folder) adds the masters beside originals. */
export function isClaudes(document: PsDocument, root: string, home?: string): boolean {
  return document.claimed === true || (typeof document.path === 'string' && document.path !== '' && isBridgeFile(document.path, root, home));
}

export function assertClaudes(info: Info, root: string, action: string, home?: string): void {
  if (!isClaudes(info.document, root, home)) {
    throw new LrError(
      'NOT_ALLOWED',
      `Document ${info.document.id} "${info.document.name ?? '?'}" was not opened by Claude: it cannot ${action} it. ` +
        'If the user asked to work on it, call ps_open with doc first.'
    );
  }
}

function assertClaudeLayer(info: Info, layerId: number): Layer {
  const layer = info.layers.find((l) => l.id === layerId);
  if (!layer) throw new LrError('NOT_FOUND', `Document ${info.document.id} has no layer ${layerId}: ps_list_layers lists them.`);
  if (!layer.claude || layer.isBackground) {
    throw new LrError('NOT_ALLOWED', `Layer ${layerId} "${layer.name}" is not one of Claude's layers: Claude only changes its own ("Claude" group, "Claude – …").`);
  }
  return layer;
}

export function documentLine(document: PsDocument): string {
  const size = document.width && document.height ? ` ${Math.round(document.width)}×${Math.round(document.height)}` : '';
  const depth = document.bitsPerChannel ? `, ${document.bitsPerChannel}` : '';
  const profile = document.colorProfileName ? `, ${document.colorProfileName}` : '';
  const unsaved = document.saved === false ? ', unsaved changes' : '';
  return `doc ${document.id}: ${document.name ?? '?'}${size}${depth}${profile}${unsaved}${document.path ? ` — ${document.path}` : ''}`;
}

export function layersText(layers: readonly Layer[]): string {
  if (layers.length === 0) return 'No layer.';
  return layers
    .map((l) => {
      const marks = [
        l.claude ? "Claude's" : undefined,
        l.isBackground ? 'background' : undefined,
        l.visible === false ? 'hidden' : undefined,
        typeof l.opacity === 'number' && l.opacity !== 100 ? `${Math.round(l.opacity)} %` : undefined,
        l.blendMode && !/normal|passThrough/i.test(l.blendMode) ? l.blendMode : undefined,
        l.kind && l.kind !== 'pixel' ? l.kind : undefined,
        l.locked ? 'locked' : undefined
      ].filter(Boolean);
      return `${'  '.repeat(l.depth)}- layer ${l.id}: ${l.name}${marks.length ? ` (${marks.join(', ')})` : ''}`;
    })
    .join('\n');
}

export function infoText(info: Info, first: string): string {
  const selections = info.selections.length > 0 ? `\nSaved selections (ps_select): ${info.selections.join(', ')}` : '';
  return `${first}\n${documentLine(info.document)}\nLayers, top to bottom:\n${layersText(info.layers)}${selections}`;
}

export function structuredInfo(info: Info, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { document: info.document, layers: info.layers, selections: info.selections, ...extra };
}

/** Checks a path to open: absolute, a file the bridge made, a PSD/PSB/TIFF that exists. */
export function checkOpenPath(path: string, root: string, home?: string): void {
  if (!isAbsolute(path)) throw new LrError('INVALID_PARAMS', `Give the full path of the file (got "${path}").`);
  if (!isBridgeFile(path, root, home)) {
    throw new LrError(
      'NOT_ALLOWED',
      `Photoshop only opens files the bridge made: inside ${root}, or a PSD or TIFF it wrote beside an original (export_photos with next_to_original). ` +
        'For a document the user has open, use ps_open with doc.'
    );
  }
  if (!OPENABLE.has(extname(path).toLowerCase())) throw new LrError('INVALID_PARAMS', 'Only PSD, PSB and TIFF files are opened (export them from Lightroom with export_photos).');
  if (!existsSync(path)) throw new LrError('FILE_MISSING', `No file at ${path}.`);
}

/** Checks a path to save as: absolute, in the bridge folder, .psd or .psb, no file there yet. */
export function checkSavePath(path: string, root: string): 'psd' | 'psb' {
  if (!isAbsolute(path)) throw new LrError('INVALID_PARAMS', `Give the full path of the file (got "${path}").`);
  if (!isInside(path, root)) throw new LrError('NOT_ALLOWED', `Photoshop only saves inside the bridge folder ${root}.`);
  const ext = extname(path).toLowerCase();
  if (!SAVEABLE.has(ext)) throw new LrError('INVALID_PARAMS', 'Save as .psd (or .psb past 2 GB): layers are kept.');
  if (existsSync(path)) throw new LrError('NOT_ALLOWED', `${path} already exists: Claude never saves over a file; choose a new name.`);
  return ext === '.psb' ? 'psb' : 'psd';
}

export function registerPsDocumentTools(server: McpServer, ctx: PsContext): void {
  server.registerTool(
    'ps_open',
    {
      title: 'Open in Photoshop',
      description:
        'Opens a PSD, PSB or TIFF in Photoshop for Claude to work on, and lists its layers. Only files inside the bridge ' +
        'export folder (Pictures\\Claude Exports by default: made by export_photos), and the PSD or TIFF masters ' +
        'export_photos wrote beside an original (next_to_original), can be opened by path. ' +
        'With doc instead of path: takes a document the user already has open (id from ps_status) — only when the user ' +
        'asked in this conversation to work on that document. Claude changes, saves or closes only documents taken this way. ' +
        'A file that is already open is not opened twice.',
      inputSchema: z
        .strictObject({
          path: z.string().trim().min(3).max(400).optional().describe('Full path of the file to open (Windows path).'),
          doc: z.number().int().positive().optional().describe('Id of a document the user has open and asked Claude to work on.')
        })
        .refine((a) => (a.path === undefined) !== (a.doc === undefined), { message: 'Give either path or doc.' }),
      annotations: { title: 'Open in Photoshop', ...WRITE }
    },
    async (args) => {
      try {
        if (args.doc !== undefined) {
          const info = parseInfo(await ctx.ps.request('adopt', { documentID: args.doc }));
          return textResult(infoText(info, `Working on the user's document ${args.doc}. Claude's changes go into a "Claude" layer group; the user's layers are not touched.`), structuredInfo(info));
        }
        const path = normalize(args.path as string);
        checkOpenPath(path, bridgeRoot(), ctx.config.home);
        const raw = (await ctx.ps.request('open', { path }, { timeoutMs: OPEN_TIMEOUT_MS })) as Record<string, unknown>;
        const info = parseInfo(raw);
        return textResult(infoText(info, raw.alreadyOpen === true ? 'Already open in Photoshop.' : 'Opened in Photoshop.'), structuredInfo(info, { alreadyOpen: raw.alreadyOpen === true }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_list_layers',
    {
      title: 'Photoshop layers',
      description:
        "Lists the layers of a Photoshop document, top to bottom, with ids, visibility, opacity, blend mode, and which are Claude's " +
        '(the "Claude" group at the top and the "Claude – …" layers, the only ones Claude may change). Read only.',
      inputSchema: z.strictObject({ doc: DocIdSchema.optional() }),
      annotations: { title: 'Photoshop layers', ...READ_ONLY }
    },
    async (args) => {
      try {
        const info = await docInfo(ctx, args.doc);
        const claudes = isClaudes(info.document, bridgeRoot(), ctx.config.home);
        const owner = claudes ? 'Claude may work on this document.' : 'Not opened by Claude: read only.';
        return textResult(infoText(info, owner), structuredInfo(info, { claudes }));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_get_preview',
    {
      title: 'Photoshop preview',
      description:
        'Returns a JPEG of a Photoshop document as it looks now (all visible layers, converted to sRGB), or of one layer alone. ' +
        'before: true renders it without the "Claude" group, to compare with what Claude added (nothing is changed: the hidden ' +
        'group is restored and no history step remains). stats, regions and guides work as in get_preview. Read only.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        layer: z.number().int().positive().optional().describe('Render only this layer (id from ps_list_layers).'),
        before: z.boolean().default(false).describe('Hide the "Claude" group for this render.'),
        size: z.number().int().min(256).max(2560).default(1600).describe('Long edge in pixels.'),
        stats: z.boolean().default(false).describe('Also return histogram, clipping and color-cast figures.'),
        guides: z.array(z.enum(GUIDE_KINDS)).max(3).default([]).describe('Lines drawn over the image: "thirds", "golden", "grid".'),
        regions: z.array(RegionSchema).max(4).default([]).describe('Rectangles to measure, as fractions of the image.')
      }),
      annotations: { title: 'Photoshop preview', ...READ_ONLY }
    },
    async (args) => {
      try {
        const started = Date.now();
        const payload: Record<string, unknown> = { size: args.size, before: args.before };
        if (args.doc !== undefined) payload.documentID = args.doc;
        if (args.layer !== undefined) payload.layerID = args.layer;
        const raw = (await ctx.ps.request('preview', payload, { timeoutMs: OPEN_TIMEOUT_MS })) as Record<string, unknown>;
        if (typeof raw.jpegBase64 !== 'string') throw new LrError('PROTOCOL', 'The Photoshop plugin returned no image.');
        const source = Buffer.from(raw.jpegBase64, 'base64');
        const image = await fitJpeg(source, { maxEdge: args.size });
        const what = args.layer !== undefined ? `layer ${args.layer} alone` : args.before ? 'without the "Claude" group (before)' : 'as it looks now';
        const lines = [`Photoshop doc ${String(raw.documentID)} ${what} — ${image.width} × ${image.height} px, sRGB.`];
        const structured: Record<string, unknown> = { documentID: raw.documentID, width: image.width, height: image.height, before: raw.before === true, pluginMs: raw.ms };
        if (args.stats) {
          const stats = await computeStats(source);
          lines.push(statsText(stats));
          structured.stats = stats;
          structured.checks = statsChecks(stats);
        }
        const overlays: string[] = [];
        if (args.regions.length > 0) {
          const measured = await regionStats(source, args.regions);
          lines.push(...measured.lines);
          structured.regions = measured.structured;
          overlays.push(regionsSvg(image.width, image.height, args.regions));
        }
        if (args.guides.length > 0) {
          overlays.push(guidesSvg(image.width, image.height, args.guides));
          lines.push(GUIDES_LEGEND);
        }
        const jpeg = await drawOverlays(image.data, overlays);
        structured.elapsedMs = Date.now() - started;
        return imageResult(jpeg, lines.join('\n'), structured);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_save',
    {
      title: 'Save in Photoshop',
      description:
        'Saves a document Claude works on, layers kept. Without path: saves it in place, only when its file is in the bridge ' +
        'export folder or is a master the bridge wrote beside an original (the user saves their own files themselves). With path: saves it as a new .psd (.psb past 2 GB) inside ' +
        'the bridge export folder; never over an existing file.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        path: z.string().trim().min(3).max(400).optional().describe('Full path of a new .psd or .psb file in the bridge export folder.')
      }),
      annotations: { title: 'Save in Photoshop', ...WRITE }
    },
    async (args) => {
      try {
        const root = bridgeRoot();
        const info = await docInfo(ctx, args.doc);
        assertClaudes(info, root, 'save', ctx.config.home);
        const payload: Record<string, unknown> = { documentID: info.document.id };
        if (args.path !== undefined) {
          const path = normalize(args.path);
          payload.format = checkSavePath(path, root);
          payload.path = path;
          if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
        } else if (!info.document.path || !isBridgeFile(info.document.path, root, ctx.config.home)) {
          throw new LrError(
            'NOT_ALLOWED',
            info.document.path
              ? `${info.document.path} is not a file the bridge made: the user saves it (Ctrl+S in Photoshop), or give a path in ${root}.`
              : `This document was never saved: give a path in ${root}.`
          );
        }
        const saved = parseInfo(await ctx.ps.request('save', payload, { timeoutMs: OPEN_TIMEOUT_MS }));
        return textResult(infoText(saved, `Saved${saved.document.path ? ` to ${saved.document.path}` : ''}.`), structuredInfo(saved));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_close',
    {
      title: 'Close in Photoshop',
      description:
        'Closes a document Claude works on. A document with unsaved changes is only closed with discard: true (its changes are lost); ' +
        'call ps_save first to keep them.',
      inputSchema: z.strictObject({
        doc: z.number().int().positive().describe('Photoshop document id.'),
        discard: z.boolean().default(false).describe('Close even with unsaved changes, losing them.')
      }),
      annotations: { title: 'Close in Photoshop', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const info = await docInfo(ctx, args.doc);
        assertClaudes(info, bridgeRoot(), 'close', ctx.config.home);
        if (info.document.saved === false && !args.discard) {
          throw new LrError('NOT_ALLOWED', `Document ${args.doc} has unsaved changes: call ps_save first, or ps_close with discard: true to lose them.`);
        }
        await ctx.ps.request('close', { documentID: args.doc }, { timeoutMs: OPEN_TIMEOUT_MS });
        return textResult(`Closed ${documentLine(info.document)}${info.document.saved === false ? ' (unsaved changes discarded)' : ''}.`, { closed: info.document });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_set_layer',
    {
      title: 'Change a Claude layer',
      description:
        "Changes one of Claude's layers in Photoshop (or the whole \"Claude\" group): opacity (the strength of an effect), blend mode, " +
        'visibility, name. The user\'s layers cannot be changed. One step in the Photoshop history ("Claude – layer …"), undoable with Ctrl+Z.',
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        layer: z.number().int().positive().describe('Layer id from ps_list_layers.'),
        opacity: z.number().min(0).max(100).optional().describe('Opacity in percent.'),
        blend: z.enum(BLEND_MODES).optional().describe('Blend mode.'),
        visible: z.boolean().optional(),
        name: z.string().trim().min(1).max(80).optional().describe('New name; "Claude – " is added in front when missing.')
      }),
      annotations: { title: 'Change a Claude layer', ...WRITE }
    },
    async (args) => {
      try {
        const info = await docInfo(ctx, args.doc);
        assertClaudes(info, bridgeRoot(), 'change', ctx.config.home);
        const layer = assertClaudeLayer(info, args.layer);
        if (args.opacity === undefined && args.blend === undefined && args.visible === undefined && args.name === undefined) {
          throw new LrError('INVALID_PARAMS', 'Nothing to change: give opacity, blend, visible or name.');
        }
        const payload: Record<string, unknown> = { documentID: info.document.id, layerID: layer.id };
        if (args.opacity !== undefined) payload.opacity = args.opacity;
        if (args.blend !== undefined) payload.blendMode = args.blend;
        if (args.visible !== undefined) payload.visible = args.visible;
        if (args.name !== undefined) {
          if (layer.depth === 0 && layer.kind === 'group' && layer.name === 'Claude') throw new LrError('INVALID_PARAMS', 'The "Claude" group keeps its name.');
          payload.name = args.name.startsWith('Claude – ') ? args.name : `Claude – ${args.name}`;
        }
        const after = parseInfo(await ctx.ps.request('set_layer', payload));
        const changed = after.layers.find((l) => l.id === layer.id);
        return textResult(infoText(after, `Changed layer ${layer.id}${changed ? ` "${changed.name}"` : ''}.`), structuredInfo(after));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'ps_delete_layer',
    {
      title: 'Delete a Claude layer',
      description:
        "Deletes one of Claude's layers (or the whole \"Claude\" group with everything Claude added) from a Photoshop document. " +
        "The user's layers cannot be deleted. One step in the Photoshop history, undoable with Ctrl+Z until the file is closed.",
      inputSchema: z.strictObject({
        doc: DocIdSchema.optional(),
        layer: z.number().int().positive().describe('Layer id from ps_list_layers.')
      }),
      annotations: { title: 'Delete a Claude layer', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        const info = await docInfo(ctx, args.doc);
        assertClaudes(info, bridgeRoot(), 'change', ctx.config.home);
        const layer = assertClaudeLayer(info, args.layer);
        const after = parseInfo(await ctx.ps.request('delete_layer', { documentID: info.document.id, layerID: layer.id }));
        return textResult(infoText(after, `Deleted layer ${layer.id} "${layer.name}".`), structuredInfo(after));
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
