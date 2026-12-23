import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { STYLE_LABELS, STYLES } from '../style/levels.js';
import { parsePluginResult, PhotoIdSchema } from './catalog.js';
import { asRecord } from './develop.js';
import { errorResult, HANDS_OFF, textResult, WRITE, type ToolContext } from './context.js';

const TIMEOUT_MS = 30_000;
export const MAX_COLLECTION_PHOTOS = 500;
const LISTED_IDS = 30;

/** The plugin's identifier (Info.lua, LrToolkitIdentifier): smart rules name its metadata fields with it. */
const PLUGIN_ID = 'com.claude-lightroom-bridge.plugin';

// ---------------------------------------------------------------------------------------------------------------------
// Smart collection rules → Lightroom's search descriptor (catalog:findPhotos, catalog:createSmartCollection)

/** Text fields of a rule → `criteria` of the search descriptor. */
const TEXT_FIELDS = {
  keyword: 'keywords',
  title: 'title',
  caption: 'caption',
  file_name: 'filename',
  copy_name: 'copyname',
  collection: 'collection',
  folder: 'folder',
  text: 'all'
} as const;
type TextField = keyof typeof TEXT_FIELDS;

/** Text comparisons → `operation`. Lightroom's own "contains" matches any of the words: here it is `contains_any`. */
const TEXT_OPS = {
  contains: 'all',
  contains_any: 'any',
  contains_words: 'words',
  not_contains: 'noneOf',
  starts_with: 'beginsWith',
  ends_with: 'endsWith',
  is_empty: 'empty',
  not_empty: 'notEmpty'
} as const;
type TextOp = keyof typeof TEXT_OPS;

const TEXT_OP_LABELS: Record<TextOp, string> = {
  contains: 'contains',
  contains_any: 'contains any of',
  contains_words: 'contains the words',
  not_contains: 'does not contain',
  starts_with: 'starts with',
  ends_with: 'ends with',
  is_empty: 'is empty',
  not_empty: 'is not empty'
};

/** Fields Lightroom lets be empty: the only ones `is_empty` / `not_empty` apply to. */
const CAN_BE_EMPTY = new Set<TextField>(['keyword', 'title', 'caption', 'copy_name']);

const FLAGS = { pick: 1, none: 0, reject: -1 } as const;
const LABELS = { red: 1, yellow: 2, green: 3, blue: 4, purple: 5, none: 'none' } as const;
const DATE_OPS = { on: '==', after: '>', before: '<', between: 'in' } as const;
const IS_OPS = { is: '==', is_not: '!=' } as const;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a day as YYYY-MM-DD');
const isOp = z.enum(['is', 'is_not']).default('is');

const TextRule = z.strictObject({
  field: z.enum(Object.keys(TEXT_FIELDS) as [TextField, ...TextField[]]),
  op: z.enum(Object.keys(TEXT_OPS) as [TextOp, ...TextOp[]]).default('contains'),
  value: z.string().trim().min(1).max(200).optional().describe('The text to look for (not for is_empty / not_empty).')
});
const RatingRule = z.strictObject({
  field: z.literal('rating'),
  op: z.enum(['>=', '<=', '==', '!=', '>', '<']).default('>='),
  value: z.number().int().min(0).max(5).describe('Stars, 0 to 5.')
});
const FlagRule = z.strictObject({ field: z.literal('flag'), op: isOp, value: z.enum(['pick', 'reject', 'none']) });
const LabelRule = z.strictObject({
  field: z.literal('label'),
  op: isOp,
  value: z.enum(['red', 'yellow', 'green', 'blue', 'purple', 'none'])
});
const EditedRule = z.strictObject({
  field: z.literal('edited'),
  value: z.boolean().describe('true = photos with Develop adjustments, false = untouched photos.')
});
const CapturedRule = z.strictObject({
  field: z.literal('captured'),
  op: z.enum(['on', 'after', 'before', 'between']).default('on'),
  value: day.describe('Capture day, YYYY-MM-DD (the first day for "between").'),
  to: day.optional().describe('Last day, for "between".')
});
const StyleRule = z.strictObject({
  field: z.literal('style'),
  op: isOp,
  value: z.enum(STYLES).describe('The "Claude style" field of the Metadata panel.')
});

const RuleSchema = z.discriminatedUnion('field', [TextRule, RatingRule, FlagRule, LabelRule, EditedRule, CapturedRule, StyleRule]);
export type SmartRule = z.infer<typeof RuleSchema>;

const SmartSchema = z.strictObject({
  match: z
    .enum(['all', 'any', 'none'])
    .default('all')
    .describe('Photos must match all the rules (default), any of them, or none of them.'),
  rules: z.array(RuleSchema).min(1).max(10)
});
export type SmartRules = z.infer<typeof SmartSchema>;

export interface SearchRule {
  criteria: string;
  operation: string;
  value: string | number | boolean;
  value2?: string;
}
export interface SmartSearch {
  combine: 'intersect' | 'union' | 'exclude';
  rules: SearchRule[];
}

const COMBINE = { all: 'intersect', any: 'union', none: 'exclude' } as const;

function searchRule(rule: SmartRule): SearchRule {
  switch (rule.field) {
    case 'rating':
      return { criteria: 'rating', operation: rule.op, value: rule.value };
    case 'flag':
      return { criteria: 'pick', operation: IS_OPS[rule.op], value: FLAGS[rule.value] };
    case 'label':
      return { criteria: 'labelColor', operation: IS_OPS[rule.op], value: LABELS[rule.value] };
    case 'edited':
      return { criteria: 'hasAdjustments', operation: rule.value ? 'isTrue' : 'isFalse', value: true };
    case 'captured': {
      if (rule.op === 'between') {
        if (!rule.to) throw new LrError('INVALID_PARAMS', 'A "captured between" rule needs "to" (the last day).');
        if (rule.to < rule.value) throw new LrError('INVALID_PARAMS', 'In a "captured between" rule, "to" comes after "value".');
        return { criteria: 'captureTime', operation: 'in', value: rule.value, value2: rule.to };
      }
      if (rule.to) throw new LrError('INVALID_PARAMS', '"to" only goes with op "between".');
      return { criteria: 'captureTime', operation: DATE_OPS[rule.op], value: rule.value };
    }
    case 'style':
      // A plugin field is searched as text: "==" and "!=" both behave as "contains" there (Lightroom 15.6), so
      // "is not" has to be "noneOf".
      return { criteria: `sdktext:${PLUGIN_ID}.style`, operation: rule.op === 'is' ? 'any' : 'noneOf', value: rule.value };
    default: {
      const empty = rule.op === 'is_empty' || rule.op === 'not_empty';
      if (empty && !CAN_BE_EMPTY.has(rule.field)) {
        throw new LrError('INVALID_PARAMS', `"${rule.op}" only applies to ${[...CAN_BE_EMPTY].join(', ')}, not to ${rule.field}.`);
      }
      if (empty && rule.value !== undefined) throw new LrError('INVALID_PARAMS', `"${rule.op}" takes no value.`);
      if (!empty && rule.value === undefined) throw new LrError('INVALID_PARAMS', `The ${rule.field} rule needs a "value".`);
      return { criteria: TEXT_FIELDS[rule.field], operation: TEXT_OPS[rule.op], value: rule.value ?? '' };
    }
  }
}

/** The rules as the plugin sends them to Lightroom. */
export function buildSearch(smart: SmartRules): SmartSearch {
  return { combine: COMBINE[smart.match], rules: smart.rules.map(searchRule) };
}

function describeRule(rule: SmartRule): string {
  switch (rule.field) {
    case 'rating':
      return `rating ${rule.op} ${rule.value}`;
    case 'flag':
    case 'label':
      return `${rule.field} ${rule.op === 'is' ? 'is' : 'is not'} ${rule.value}`;
    case 'edited':
      return rule.value ? 'has Develop adjustments' : 'has no Develop adjustments';
    case 'captured':
      return rule.op === 'between' ? `captured from ${rule.value} to ${rule.to ?? '?'}` : `captured ${rule.op} ${rule.value}`;
    case 'style':
      return `Claude style ${rule.op === 'is' ? 'is' : 'is not'} ${STYLE_LABELS[rule.value]}`;
    default: {
      const field = rule.field.replace('_', ' ');
      return rule.value === undefined ? `${field} ${TEXT_OP_LABELS[rule.op]}` : `${field} ${TEXT_OP_LABELS[rule.op]} “${rule.value}”`;
    }
  }
}

/** "keyword contains “Travel album” and rating >= 3". */
export function describeSmart(smart: SmartRules): string {
  const rules = smart.rules.map(describeRule);
  if (smart.match === 'none') return `none of: ${rules.join('; ')}`;
  return rules.join(smart.match === 'all' ? ' and ' : ' or ');
}

// ---------------------------------------------------------------------------------------------------------------------
// Plugin results

const CollectionSchema = z.looseObject({
  id: z.number().optional(),
  name: z.string(),
  kind: z.string(),
  path: z.string(),
  count: z.number().optional()
});
const CreateResultSchema = z.looseObject({
  collection: CollectionSchema,
  existed: z.boolean(),
  createdSets: z.array(z.string()),
  added: z.number(),
  alreadyIn: z.number(),
  matches: z.number().optional(),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});
const EditResultSchema = z.looseObject({
  collection: CollectionSchema,
  action: z.string(),
  countBefore: z.number(),
  changed: z.array(z.number()),
  unchanged: z.array(z.number()),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

/** An empty Lua table arrives as {}: the lists of a result are put back as arrays. */
function withLists(raw: unknown, keys: string[]): Record<string, unknown> {
  const record = asRecord(raw);
  for (const key of keys) {
    if (!Array.isArray(record[key])) record[key] = [];
  }
  return record;
}

/** A name inside an Undo label: Lightroom's SQL dislikes double quotes, so the label uses curly ones. */
function quoted(name: string): string {
  return `“${name.replace(/"/g, "'")}”`;
}

const idText = (id: number | undefined): string => (id === undefined ? '' : `id ${id}`);
const photos = (count: number): string => `${count} photo${count === 1 ? '' : 's'}`;

function idList(ids: number[]): string {
  const shown = ids.slice(0, LISTED_IDS).map((id) => `#${id}`).join(', ');
  return ids.length > LISTED_IDS ? `${shown}, … (${ids.length - LISTED_IDS} more in the structured result)` : shown;
}

const UNDO = 'Undo in Lightroom: Edit > Undo (Ctrl+Z).';

const collectionRef = z
  .union([z.number().int().positive(), z.string().trim().min(1).max(300)])
  .describe('The collection: its id (from list_collections), its name, or its path ("Travel 2026/Album") when the name is not unique.');
const idsSchema = z.array(PhotoIdSchema).min(1).max(MAX_COLLECTION_PHOTOS);
const dryRunSchema = z.boolean().default(false).describe('Only report what would change; nothing is written.');

async function editCollection(
  ctx: ToolContext,
  action: 'add' | 'remove',
  args: { collection: number | string; ids: Array<number | string>; dry_run: boolean }
): Promise<ReturnType<typeof textResult>> {
  const label = typeof args.collection === 'string' ? ` ${quoted(args.collection)}` : '';
  const actionName = `Claude – collection${label}: ${action === 'add' ? '+' : '−'}${photos(args.ids.length)}`.slice(0, 120);
  const raw = await ctx.client.request(
    'edit_collection',
    { collection: args.collection, ids: args.ids, action, actionName, dryRun: args.dry_run },
    { timeoutMs: TIMEOUT_MS }
  );
  const data = parsePluginResult(EditResultSchema, withLists(raw, ['changed', 'unchanged']), 'edit_collection');
  const where = `collection "${data.collection.path}"${data.collection.id === undefined ? '' : ` (${idText(data.collection.id)})`}`;
  const lines: string[] = [];
  const n = data.changed.length;
  const rest = data.unchanged.length;
  if (action === 'add') {
    if (data.dryRun) {
      lines.push(`Dry run: nothing was written. ${photos(n)} would be added to ${where}, which holds ${data.countBefore} now.`);
    } else if (n === 0) {
      lines.push(`Nothing to add: ${where} already holds ${rest === 1 ? 'this photo' : `these ${rest} photos`} (${photos(data.countBefore)} in it).`);
    } else {
      lines.push(`${photos(n)} added to ${where}: it now holds ${data.collection.count ?? data.countBefore + n}.`);
    }
    if (rest > 0 && (n > 0 || data.dryRun)) lines.push(`Already in it: ${idList(data.unchanged)}.`);
  } else {
    if (data.dryRun) {
      lines.push(`Dry run: nothing was written. ${photos(n)} would be taken out of ${where}, which holds ${data.countBefore} now.`);
    } else if (n === 0) {
      lines.push(`Nothing to take out: ${rest === 1 ? 'this photo is' : `these ${rest} photos are`} not in ${where} (${photos(data.countBefore)} in it).`);
    } else {
      lines.push(`${photos(n)} taken out of ${where}: it now holds ${data.collection.count ?? data.countBefore - n}.`);
      lines.push('The photos themselves are untouched: still in the catalog, in their folders and in their other collections.');
    }
    if (rest > 0 && (n > 0 || data.dryRun)) lines.push(`Not in it: ${idList(data.unchanged)}.`);
  }
  if (n > 0) lines.push(`${action === 'add' ? 'Added' : 'Taken out'}${data.dryRun ? ' (dry run)' : ''}: ${idList(data.changed)}.`);
  if (data.actionName) lines.push(UNDO);
  return textResult(lines.join('\n'), data as Record<string, unknown>);
}

// ---------------------------------------------------------------------------------------------------------------------
// Rename, move, new rules; show in Lightroom

const StoredRulesSchema = z.looseObject({
  combine: z.string().optional(),
  rules: z.array(z.looseObject({ criteria: z.string().optional(), operation: z.string().optional(), value: z.unknown().optional(), value2: z.unknown().optional() }))
});
type StoredRules = z.infer<typeof StoredRulesSchema>;

const UpdateResultSchema = z.looseObject({
  collection: CollectionSchema,
  before: z.looseObject({
    name: z.string(),
    path: z.string(),
    parent: z.string().optional(),
    count: z.number().optional(),
    rules: StoredRulesSchema.optional()
  }),
  renamed: z.boolean(),
  moved: z.boolean(),
  rulesChanged: z.boolean(),
  createdSets: z.array(z.string()),
  matches: z.number().optional(),
  rules: StoredRulesSchema.optional(),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

/** Rules as Lightroom stores them ("keywords all Travel album"), for the report of what a collection had. */
export function describeStored(stored: StoredRules | undefined): string {
  if (!stored || stored.rules.length === 0) return 'no rule';
  const rules = stored.rules.map((rule) => {
    const parts = [rule.criteria ?? '?', rule.operation ?? '?'];
    if (rule.value !== undefined) parts.push(typeof rule.value === 'string' ? `“${rule.value}”` : String(rule.value));
    if (rule.value2 !== undefined) parts.push(`to ${String(rule.value2)}`);
    return parts.join(' ');
  });
  const combine = stored.combine === 'union' ? ' or ' : ' and ';
  return stored.combine === 'exclude' ? `none of: ${rules.join('; ')}` : rules.join(combine);
}

function fixStored(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value);
  if (!Array.isArray(record.rules)) record.rules = [];
  return record;
}

export const VIEWS = ['grid', 'loupe', 'compare', 'survey', 'develop', 'before_after', 'before_after_vertical', 'before'] as const;
const VIEW_LABELS: Record<(typeof VIEWS)[number], string> = {
  grid: 'the Library grid',
  loupe: 'the Library loupe',
  compare: 'Compare',
  survey: 'Survey',
  develop: 'the Develop module',
  before_after: 'Develop, before / after side by side',
  before_after_vertical: 'Develop, before / after top and bottom',
  before: 'Develop, the before state'
};

const FilterSchema = z.looseObject({
  active: z.boolean(),
  name: z.string().optional(),
  attribute: z.boolean().optional(),
  metadata: z.boolean().optional(),
  text: z.boolean().optional(),
  searchString: z.string().optional(),
  minRating: z.number().optional(),
  ratingOp: z.string().optional(),
  pick: z.string().optional(),
  labels: z.array(z.string()).optional()
});
export type LibraryFilter = z.infer<typeof FilterSchema>;

/** "attribute filter (rating >= 5), text filter “lisbon”". */
export function describeFilter(filter: LibraryFilter | undefined): string {
  if (!filter || !filter.active) return 'no filter';
  const parts: string[] = [];
  if (filter.attribute) {
    const details: string[] = [];
    if (filter.minRating !== undefined) details.push(`rating ${filter.ratingOp ?? '>='} ${filter.minRating}`);
    if (filter.labels && filter.labels.length > 0) details.push(`label ${filter.labels.join(' / ')}`);
    parts.push(`attribute filter${details.length > 0 ? ` (${details.join(', ')})` : ''}`);
  }
  if (filter.metadata) parts.push('metadata filter');
  if (filter.text) parts.push(`text filter${filter.searchString ? ` “${filter.searchString}”` : ''}`);
  return parts.join(', ');
}

const ShowResultSchema = z.looseObject({
  source: z.looseObject({ kind: z.string(), name: z.string().optional(), path: z.string().optional(), id: z.number().optional() }).optional(),
  filter: FilterSchema.optional(),
  filterBefore: FilterSchema.optional(),
  filterCleared: z.boolean().optional(),
  filterStillOn: z.boolean().optional(),
  selected: z.number().optional(),
  requested: z.number().optional(),
  sourceChanged: z.boolean().optional(),
  view: z.string().optional(),
  module: z.string().optional()
});

export function registerCollectionTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    'create_collection',
    {
      title: 'Create a collection',
      description:
        'Creates a collection in the Collections panel of Lightroom: a regular one (give "ids" to put photos in at once, ' +
        `up to ${MAX_COLLECTION_PHOTOS}; a virtual copy goes in as itself, without its master) or a smart one ("smart": rules such as ` +
        'keyword contains a text, rating, flag, label, capture dates, Claude style; Lightroom keeps it up to date by itself). ' +
        '"parent" puts it in a collection set, given by id, name or path; a set given by a name that does not exist is created (tell the user). ' +
        'A regular collection that already exists under that name in that place is reused and the photos are added to it; ' +
        'an existing smart collection keeps its rules. Nothing is ever deleted, renamed or replaced. ' +
        'Use it to deliver a finished set (an album, the selects of a series) where the user looks for it, rather than as keywords only. ' +
        'Undoable with Edit > Undo.',
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(100).describe('Name of the collection, as it will show in the Collections panel.'),
        parent: z
          .union([z.number().int().positive(), z.string().trim().min(1).max(300)])
          .optional()
          .describe('Collection set to create it in: id (from list_collections), name, or path ("Trips/Travel 2026"). Omit for the top level.'),
        smart: SmartSchema.optional().describe(
          'Makes it a smart collection with these rules. Text rules (keyword, title, caption, file_name, copy_name, collection, folder, text): ' +
            '"contains" = all the words given, "contains_any" = any of them. Not with "ids".'
        ),
        ids: idsSchema.optional().describe('Photos to put in the collection (the #numbers from list_photos). Not with "smart".'),
        dry_run: z
          .boolean()
          .default(false)
          .describe('Only report what would be created; for a smart collection, also how many photos the rules match now. Nothing is written.')
      }),
      annotations: { title: 'Create a collection', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        if (args.smart && args.ids) {
          throw new LrError('INVALID_PARAMS', 'A smart collection is filled by its rules: give "smart" or "ids", not both.');
        }
        const smart = args.smart ? buildSearch(args.smart) : undefined;
        const actionName = `Claude – new ${smart ? 'smart collection' : 'collection'} ${quoted(args.name)}`.slice(0, 120);
        const raw = await ctx.client.request(
          'create_collection',
          { name: args.name, parent: args.parent, smart, ids: args.ids, actionName, dryRun: args.dry_run },
          { timeoutMs: TIMEOUT_MS }
        );
        const data = parsePluginResult(CreateResultSchema, withLists(raw, ['createdSets']), 'create_collection');
        const c = data.collection;
        const isSmart = c.kind === 'smart';
        const what = `${isSmart ? 'Smart collection' : 'Collection'} "${c.path}"`;
        const lines: string[] = [];
        if (data.dryRun) lines.push('Dry run: nothing was written.');
        if (data.existed) {
          const state = `already exists (${[idText(c.id), photos(c.count ?? 0)].filter(Boolean).join(', ')})`;
          if (isSmart) {
            lines.push(`${what} ${state}: its rules are left as they are.`);
          } else if (data.dryRun) {
            lines.push(`${what} ${state}: ${photos(data.added)} would be added.`);
          } else if (data.added > 0) {
            lines.push(`${what} already existed${c.id === undefined ? '' : ` (${idText(c.id)})`}: ${photos(data.added)} added, it now holds ${c.count ?? '?'}.`);
          } else {
            lines.push(`${what} ${state}: nothing to add.`);
          }
          if (data.alreadyIn > 0) lines.push(`${photos(data.alreadyIn)} of the ones given ${data.alreadyIn === 1 ? 'was' : 'were'} already in it.`);
        } else if (isSmart) {
          const rules = args.smart ? describeSmart(args.smart) : '';
          lines.push(
            data.dryRun
              ? `${what} would be created. Rules: ${rules}. They match ${photos(data.matches ?? 0)} now.`
              : `${what} created${c.id === undefined ? '' : ` (${idText(c.id)})`}. Rules: ${rules}. They match ${photos(data.matches ?? c.count ?? 0)} now; Lightroom keeps it up to date.`
          );
        } else {
          lines.push(
            data.dryRun
              ? `${what} would be created${data.added > 0 ? ` with ${photos(data.added)}` : ', empty'}.`
              : `${what} created${c.id === undefined ? '' : ` (${idText(c.id)})`}${data.added > 0 ? ` with ${photos(c.count ?? data.added)}` : ', empty'}.`
          );
        }
        if (data.createdSets.length > 0) {
          lines.push(`${data.dryRun ? 'Collection sets that would be created' : 'New collection sets created'}: ${data.createdSets.join(', ')}.`);
        }
        if (!data.dryRun && c.id !== undefined) {
          lines.push(`It is in the Collections panel; list_photos reads it with source "collection" and collectionId ${c.id}.`);
        }
        if (data.actionName) lines.push(UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'add_to_collection',
    {
      title: 'Add photos to a collection',
      description:
        `Adds 1 to ${MAX_COLLECTION_PHOTOS} photos to a regular collection (by id, name or path). Photos already in it are left alone and reported. ` +
        'A virtual copy goes in as itself, without its master. A smart collection is refused: its rules decide what it holds. ' +
        'Undoable with Edit > Undo.',
      inputSchema: z.strictObject({
        collection: collectionRef,
        ids: idsSchema.describe('Photo ids (the #numbers from list_photos).'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Add photos to a collection', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        return await editCollection(ctx, 'add', args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'remove_from_collection',
    {
      title: 'Take photos out of a collection',
      description:
        `Takes 1 to ${MAX_COLLECTION_PHOTOS} photos out of a regular collection (by id, name or path). Only the collection changes: ` +
        'the photos stay in the catalog, in their folders, on disk and in their other collections, with their edits. ' +
        'The collection itself is never deleted, even when it ends up empty. A smart collection is refused. Undoable with Edit > Undo.',
      inputSchema: z.strictObject({
        collection: collectionRef,
        ids: idsSchema.describe('Photo ids (the #numbers from list_photos).'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Take photos out of a collection', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        return await editCollection(ctx, 'remove', args);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'update_collection',
    {
      title: 'Rename or move a collection, change smart rules',
      description:
        'Changes one existing collection or collection set, only when the user asks for that collection by name: "new_name" renames it, ' +
        '"new_parent" moves it into a collection set (id, name or path; a set that does not exist is created and reported) and ' +
        '"to_top" moves it out of its set; "smart" gives a smart collection new rules (as for create_collection: they replace ' +
        'all its rules). Give "collection" (a collection or a smart collection) or "set" (a collection set). Run dry_run first: ' +
        'it reports the old name, place and rules, and how many photos the new rules match; tell the user the old values. ' +
        'Nothing is deleted: the photos, the collection and its set all stay. A name already taken at the new place is ' +
        'refused. Published collections are not handled. One entry in Edit > Undo.',
      inputSchema: z.strictObject({
        collection: collectionRef.optional(),
        set: z
          .union([z.number().int().positive(), z.string().trim().min(1).max(300)])
          .optional()
          .describe('A collection set instead of a collection: its id, name or path.'),
        new_name: z.string().trim().min(1).max(200).optional(),
        new_parent: z
          .union([z.number().int().positive(), z.string().trim().min(1).max(300)])
          .optional()
          .describe('Collection set to move it into: id, name or path ("Travel 2026/Albums").'),
        to_top: z.boolean().default(false).describe('Move it to the top level of the Collections panel.'),
        smart: SmartSchema.optional().describe('New rules of a smart collection (all of them).'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Rename or move a collection, change smart rules', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        if ((args.collection === undefined) === (args.set === undefined)) throw new LrError('INVALID_PARAMS', 'Give "collection" or "set" (one of them).');
        if (args.new_parent !== undefined && args.to_top) throw new LrError('INVALID_PARAMS', 'Give "new_parent" or "to_top", not both.');
        if (args.new_name === undefined && args.new_parent === undefined && !args.to_top && args.smart === undefined) {
          throw new LrError('INVALID_PARAMS', 'Nothing to change: give "new_name", "new_parent", "to_top" or "smart".');
        }
        const target = args.collection ?? args.set;
        const label = typeof target === 'string' ? ` ${quoted(target)}` : '';
        const what = [args.new_name !== undefined ? 'rename' : '', args.new_parent !== undefined || args.to_top ? 'move' : '', args.smart ? 'rules' : '']
          .filter(Boolean)
          .join(', ');
        const actionName = `Claude – collection${label}: ${what}`.slice(0, 120);
        const payload: Record<string, unknown> = { actionName, dryRun: args.dry_run };
        if (args.collection !== undefined) payload.collection = args.collection;
        if (args.set !== undefined) payload.set = args.set;
        if (args.new_name !== undefined) payload.newName = args.new_name;
        if (args.new_parent !== undefined) payload.newParent = args.new_parent;
        if (args.to_top) payload.toTop = true;
        if (args.smart) payload.smart = buildSearch(args.smart);
        const raw = withLists(await ctx.client.request('update_collection', payload, { timeoutMs: TIMEOUT_MS }), ['createdSets']);
        raw.rules = fixStored(raw.rules);
        const before = asRecord(raw.before);
        before.rules = fixStored(before.rules);
        raw.before = before;
        const data = parsePluginResult(UpdateResultSchema, raw, 'update_collection');

        const kind = data.collection.kind === 'set' ? 'Collection set' : data.collection.kind === 'smart' ? 'Smart collection' : 'Collection';
        const lines = [
          data.dryRun
            ? `Dry run: nothing was written. ${kind} "${data.before.path}" would change:`
            : `${kind} "${data.before.path}" changed — "${data.actionName ?? actionName}":`
        ];
        if (data.renamed) lines.push(`  Name: ${quoted(data.before.name)} → ${quoted(data.collection.name)}`);
        if (data.moved) {
          const to = data.collection.path.includes('/') ? data.collection.path.slice(0, data.collection.path.lastIndexOf('/')) : 'the top level';
          lines.push(`  Place: ${data.before.parent ?? 'the top level'} → ${to}`);
        }
        if (data.rulesChanged && args.smart) {
          lines.push(`  Rules: ${describeStored(data.before.rules)} → ${describeSmart(args.smart)}`);
          const count = data.dryRun ? data.matches : (data.collection.count ?? data.matches);
          if (count !== undefined) lines.push(`  Photos: ${data.before.count ?? '?'} → ${count}${data.dryRun ? ' (matching the new rules now)' : ''}`);
        }
        if (!data.renamed && !data.moved && !data.rulesChanged) lines.push('  (nothing differs from what it has now)');
        if (data.createdSets.length > 0) {
          lines.push(`${data.dryRun ? 'Collection sets that would be created' : 'New collection sets created'}: ${data.createdSets.join(', ')}.`);
        }
        if (!data.dryRun) lines.push(`It is now "${data.collection.path}"${data.collection.id === undefined ? '' : ` (${idText(data.collection.id)})`}.`, UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'show_in_lightroom',
    {
      title: 'Show a collection, photos or a view in Lightroom',
      description:
        "Puts something on the user's screen in Lightroom, when they ask to see it: a source (\"collection\": a collection, smart " +
        'collection or set by id, name or path; "folder": a folder path from list_folders; "source": all_photos, previous_import or ' +
        'quick_collection), photos to select in it ("ids", the first becomes the active photo; a photo that is not in the source ' +
        "shown makes Lightroom show its folder instead), and a view: grid, loupe, compare (2 photos), survey, develop, before_after, " +
        'before_after_vertical or before (Develop\'s before / after views). "clear_filter" turns off the Library filter bar when it ' +
        'hides photos (its values stay: Library > Enable Filters brings it back); without it the filter is only reported. ' +
        'Changes nothing in the catalog. ' +
        HANDS_OFF,
      inputSchema: z.strictObject({
        collection: z.union([z.number().int().positive(), z.string().trim().min(1).max(300)]).optional().describe('Collection, smart collection or set to show.'),
        folder: z.string().trim().min(1).max(500).optional().describe('Folder path, as list_folders gives it.'),
        source: z.enum(['all_photos', 'previous_import', 'quick_collection']).optional(),
        ids: z.array(PhotoIdSchema).min(1).max(200).optional().describe('Photos to select; the first one becomes the active photo.'),
        view: z.enum(VIEWS).optional(),
        clear_filter: z.boolean().default(false).describe('Turn off the Library filter bar.')
      }),
      annotations: { title: 'Show a collection, photos or a view in Lightroom', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => {
      try {
        const given = [args.collection, args.folder, args.source].filter((v) => v !== undefined).length;
        if (given > 1) throw new LrError('INVALID_PARAMS', 'Give one of "collection", "folder" or "source".');
        if (given === 0 && !args.ids && !args.view && !args.clear_filter) {
          throw new LrError('INVALID_PARAMS', 'Nothing to show: give a collection, a folder, a source, photo ids, a view or "clear_filter".');
        }
        if (args.view === 'compare' && (args.ids?.length ?? 2) < 2) throw new LrError('INVALID_PARAMS', 'Compare needs two photos in "ids".');
        const payload: Record<string, unknown> = {};
        if (args.collection !== undefined) payload.collection = args.collection;
        if (args.folder !== undefined) payload.folder = args.folder;
        if (args.source !== undefined) payload.source = args.source;
        if (args.ids) payload.ids = args.ids;
        if (args.view) payload.view = args.view;
        if (args.clear_filter) payload.clearFilter = true;
        const raw = await ctx.client.request('show_in_lightroom', payload, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(ShowResultSchema, asRecord(raw), 'show_in_lightroom');
        const lines: string[] = [];
        if (data.source) {
          const s = data.source;
          const name = s.kind === 'folder' ? `folder ${s.path ?? ''}` : s.path ? `${s.kind === 'set' ? 'collection set' : s.kind === 'smart' ? 'smart collection' : 'collection'} "${s.path}"` : s.kind.replace('_', ' ');
          lines.push(`Lightroom now shows ${name.trim()}.`);
        }
        if (data.selected !== undefined) {
          lines.push(`${photos(data.selected)} selected${data.requested !== undefined && data.selected < data.requested ? ` of ${data.requested} asked` : ''}.`);
          if (data.sourceChanged) lines.push("A photo was not in the source shown: Lightroom switched to the photo's folder.");
        }
        if (args.view) lines.push(`View: ${VIEW_LABELS[args.view]}.`);
        if (data.filterCleared) lines.push(`The Library filter bar was on (${describeFilter(data.filterBefore)}) and was turned off; Library > Enable Filters (Ctrl+L) brings it back.`);
        else if (data.filterStillOn) lines.push(`The Library filter bar (${describeFilter(data.filterBefore)}) could not be turned off.`);
        else if (data.filter?.active) lines.push(`The Library filter bar is on (${describeFilter(data.filter)}): it can hide photos. "clear_filter": true turns it off.`);
        if (lines.length === 0) lines.push('Nothing changed in Lightroom.');
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
