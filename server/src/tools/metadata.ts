import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema, type PhotoRow } from './catalog.js';
import { STYLE_LABELS, STYLES, styleLabel, type Style } from '../style/levels.js';
import { asRecord } from './develop.js';
import { errorResult, textResult, WRITE, type ToolContext } from './context.js';

const TIMEOUT_MS = 30_000;
export const MAX_METADATA_PHOTOS = 200;
const DETAILED_PHOTOS = 20;

const MetaRowSchema = PhotoRowSchema.extend({ keywords: z.array(z.string()) });
const MetaResultSchema = z.looseObject({
  photos: z.array(MetaRowSchema.extend({ before: MetaRowSchema.optional() })),
  created: z.array(z.string()),
  notFound: z.array(z.string()),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});
type MetaRow = z.infer<typeof MetaRowSchema>;

export interface MetadataChange {
  rating?: number;
  flag?: 'pick' | 'reject' | 'none';
  label?: 'red' | 'yellow' | 'green' | 'blue' | 'purple' | 'none';
  add?: string[];
  remove?: string[];
  /** Claude fields: "" empties a field; style "none" too. */
  style?: Style | 'none';
  look?: string;
  notes?: string;
}

const idsSchema = z.array(PhotoIdSchema).min(1).max(MAX_METADATA_PHOTOS).describe('Photo ids (the #numbers from list_photos).');
const dryRunSchema = z.boolean().default(false).describe('Only report what would change; nothing is written.');

function fixRow(value: unknown): Record<string, unknown> {
  const row = asRecord(value);
  if (!Array.isArray(row.keywords)) row.keywords = [];
  if (row.before !== undefined) row.before = fixRow(row.before);
  return row;
}

function describeRow(row: PhotoRow & { keywords: string[] }): string {
  const keywords = row.keywords.length > 0 ? `  — keywords: ${row.keywords.join(', ')}` : '';
  return `${photoLine(row)}${keywords}${row.notes ? `  — notes: ${row.notes}` : ''}`;
}

function sameMeta(a: MetaRow | undefined, b: MetaRow): boolean {
  return (
    a !== undefined &&
    (a.rating ?? 0) === (b.rating ?? 0) &&
    a.flag === b.flag &&
    a.label === b.label &&
    a.keywords.join('\u0000') === b.keywords.join('\u0000') &&
    (a.style ?? '') === (b.style ?? '') &&
    (a.look ?? '') === (b.look ?? '') &&
    (a.notes ?? '') === (b.notes ?? '')
  );
}

/** Sends one set_metadata command and turns the result into a tool answer. */
export async function runSetMetadata(
  ctx: ToolContext,
  ids: Array<number | string>,
  change: MetadataChange,
  actionName: string,
  dryRun: boolean
): Promise<CallToolResult> {
  const raw = asRecord(
    await ctx.client.request('set_metadata', { ids, ...change, actionName, dryRun }, { timeoutMs: TIMEOUT_MS })
  );
  if (Array.isArray(raw.photos)) raw.photos = raw.photos.map(fixRow);
  if (!Array.isArray(raw.created)) raw.created = [];
  if (!Array.isArray(raw.notFound)) raw.notFound = [];
  const data = parsePluginResult(MetaResultSchema, raw, 'set_metadata');

  const lines: string[] = [];
  if (data.dryRun) {
    lines.push(`Dry run: nothing was written. ${data.photos.length} photo(s) would get "${actionName.replace(/^Claude – /, '')}". Current state:`);
    lines.push(...data.photos.slice(0, DETAILED_PHOTOS).map(describeRow));
  } else {
    const changed = data.photos.filter((row) => !sameMeta(row.before, row));
    lines.push(`${changed.length} of ${data.photos.length} photo(s) changed — "${data.actionName ?? actionName}".`);
    lines.push(...data.photos.slice(0, DETAILED_PHOTOS).map(describeRow));
  }
  if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
  if (data.created.length > 0) lines.push(`${data.dryRun ? 'Keywords that would be created' : 'New keywords created'}: ${data.created.join(', ')}.`);
  if (data.notFound.length > 0) lines.push(`Not in the keyword list, nothing to remove: ${data.notFound.join(', ')}.`);
  if (!data.dryRun) lines.push('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
  return textResult(lines.join('\n'), data as Record<string, unknown>);
}

const STARS = ['no stars', '★', '★★', '★★★', '★★★★', '★★★★★'];

export function registerMetadataTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'set_rating',
    {
      title: 'Set star rating',
      description: `Sets the star rating (0 to 5, 0 = no stars) of 1 to ${MAX_METADATA_PHOTOS} photos. Undoable with Edit > Undo.`,
      inputSchema: z.strictObject({
        ids: idsSchema,
        rating: z.number().int().min(0).max(5).describe('Stars, 0 to 5.'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Set star rating', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        return await runSetMetadata(ctx, args.ids, { rating: args.rating }, `Claude – rating ${STARS[args.rating]}`, args.dry_run);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'set_flag',
    {
      title: 'Set flag',
      description: `Flags 1 to ${MAX_METADATA_PHOTOS} photos as pick or reject, or removes the flag (none). A reject flag never deletes anything. Undoable with Edit > Undo.`,
      inputSchema: z.strictObject({
        ids: idsSchema,
        flag: z.enum(['pick', 'reject', 'none']),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Set flag', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        return await runSetMetadata(ctx, args.ids, { flag: args.flag }, `Claude – flag ${args.flag}`, args.dry_run);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'set_color_label',
    {
      title: 'Set color label',
      description: `Sets the color label of 1 to ${MAX_METADATA_PHOTOS} photos (red, yellow, green, blue, purple), or removes it (none). Undoable with Edit > Undo.`,
      inputSchema: z.strictObject({
        ids: idsSchema,
        label: z.enum(['red', 'yellow', 'green', 'blue', 'purple', 'none']),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Set color label', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        return await runSetMetadata(ctx, args.ids, { label: args.label }, `Claude – label ${args.label}`, args.dry_run);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'set_photo_style',
    {
      title: 'Set Claude style',
      description:
        `Sets the Claude fields of 1 to ${MAX_METADATA_PHOTOS} photos, the fields the user also sets in Lightroom's Metadata panel ` +
        '(tagset "Claude Bridge"): "style" = how far the edit may go (natural, polished, editorial, bold, artistic; "none" ' +
        'empties the field, which counts as polished), "look" = the name of the preset to start from (as in the Presets ' +
        'panel), "notes" = free text for the edit. An empty string empties look or notes. Use it to record what the user ' +
        'decided ("these 12 are Bold"), not to override a level the user set. Library metadata only: no Develop history ' +
        'step, undoable with Edit > Undo. The fields live in the catalog only (not in XMP).',
      inputSchema: z.strictObject({
        ids: idsSchema,
        style: z.enum([...STYLES, 'none']).optional().describe('Creative level, or "none" to empty the field.'),
        look: z.string().trim().max(500).optional().describe('Preset name to start from; "" empties the field.'),
        notes: z.string().trim().max(2000).optional().describe('Notes for the edit; "" empties the field.'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Set Claude style', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        if (args.style === undefined && args.look === undefined && args.notes === undefined) {
          throw new LrError('INVALID_PARAMS', 'Give "style", "look" or "notes".');
        }
        const parts: string[] = [];
        const change: MetadataChange = {};
        if (args.style !== undefined) {
          change.style = args.style;
          parts.push(args.style === 'none' ? 'style cleared' : `style ${STYLE_LABELS[args.style]}`);
        }
        if (args.look !== undefined) {
          change.look = args.look;
          parts.push(args.look === '' ? 'look cleared' : `look “${args.look.replace(/"/g, "'")}”`);
        }
        if (args.notes !== undefined) {
          change.notes = args.notes;
          parts.push(args.notes === '' ? 'notes cleared' : 'notes');
        }
        const result = await runSetMetadata(ctx, args.ids, change, `Claude – ${parts.join(', ')}`.slice(0, 120), args.dry_run);
        const first = result.content[0];
        if (!result.isError && !args.dry_run && args.style !== undefined && first?.type === 'text') {
          first.text += `\nLevel ${styleLabel(args.style)} recorded: get_photo_info and list_photos show it.`;
        }
        return result;
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  const keywordList = z.array(z.string().trim().min(1).max(200)).max(50);
  server.registerTool(
    'set_keywords',
    {
      title: 'Add or remove keywords',
      description:
        `Adds and/or removes keywords on 1 to ${MAX_METADATA_PHOTOS} photos. A keyword is a name ("kitesurf") or a path in the keyword list ("Places > Portugal > Lisbon"). ` +
        'A name that already exists once in the keyword list is reused; missing keywords are created (tell the user which). ' +
        'Removing a keyword only takes it off these photos: the keyword list is never cleaned up. Undoable with Edit > Undo.',
      inputSchema: z.strictObject({
        ids: idsSchema,
        add: keywordList.optional().describe('Keywords to add.'),
        remove: keywordList.optional().describe('Keywords to take off these photos.'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Add or remove keywords', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        const add = args.add ?? [];
        const remove = args.remove ?? [];
        if (add.length === 0 && remove.length === 0) throw new LrError('INVALID_PARAMS', 'Give keywords to add or to remove.');
        const name = [add.length > 0 ? `+${add.join(', +')}` : '', remove.length > 0 ? `-${remove.join(', -')}` : '']
          .filter(Boolean)
          .join(' ');
        return await runSetMetadata(ctx, args.ids, { add, remove }, `Claude – keywords ${name}`.slice(0, 120), args.dry_run);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
