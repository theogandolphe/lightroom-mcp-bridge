/**
 * Library writes, second half: photo text and map position, rotation, metadata presets, the
 * keyword list, Lightroom's Paste Settings, smart previews, the catalog backup request, old automatic snapshots.
 *
 * Plugin side: commands/library.lua, commands/metadata.lua (keywords), commands/snapshots.lua (clean_snapshots).
 */
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { LrError } from '../lr/errors.js';
import { PARAMS } from '../params/definitions.js';
import { EditSession } from '../session.js';
import { beyondLevel, levelReport } from '../style/levels.js';
import { parsePluginResult, photoLine, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { asRecord, changeLines } from './develop.js';
import { refuseGradeOnRendered } from './rendered.js';
import { errorResult, HANDS_OFF, READ_ONLY, requestLong, snapshotLine, textResult, UNDO_HINT, WRITE, type ToolContext } from './context.js';

const TIMEOUT_MS = 30_000;
export const MAX_TEXT_PHOTOS = 200;
export const MAX_PASTE_PHOTOS = 50;
export const MAX_SMART_PREVIEW_PHOTOS = 100;
export const MAX_CLEAN_PHOTOS = 50;
export const MIN_SNAPSHOT_AGE_DAYS = 30;
const DETAILED_PHOTOS = 20;
const UNDO = 'Undo in Lightroom: Edit > Undo (Ctrl+Z).';

const dryRunSchema = z.boolean().default(false).describe('Only report what would change; nothing is written.');
const idsSchema = (max: number) => z.array(PhotoIdSchema).min(1).max(max).describe('Photo ids (the #numbers from list_photos).');

function quoted(text: string): string {
  return `“${text.replace(/"/g, "'")}”`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** The photo rows of a plugin answer, with their nested tables put back as objects (an empty Lua table is `[]`). */
function fixRows(raw: unknown, nested: readonly string[], lists: readonly string[] = []): Record<string, unknown> {
  const record = asRecord(raw);
  record.photos = (Array.isArray(record.photos) ? record.photos : []).map((item) => {
    const row = asRecord(item);
    for (const key of nested) {
      if (row[key] !== undefined) row[key] = asRecord(row[key]);
    }
    for (const key of lists) {
      if (!Array.isArray(row[key])) row[key] = [];
    }
    return row;
  });
  return record;
}

// ---------------------------------------------------------------------------------------------------------------------
// Photo text and position

/** Tool argument → name in the plugin payload, and the label shown in reports. */
export const TEXT_FIELDS = [
  { arg: 'title', name: 'title', label: 'Title', max: 500 },
  { arg: 'caption', name: 'caption', label: 'Caption', max: 5000 },
  { arg: 'headline', name: 'headline', label: 'Headline', max: 500 },
  { arg: 'copy_name', name: 'copyName', label: 'Copy name', max: 100 },
  { arg: 'copyright', name: 'copyright', label: 'Copyright', max: 500 },
  { arg: 'copyright_status', name: 'copyrightState', label: 'Copyright status', max: 20 },
  { arg: 'creator', name: 'creator', label: 'Creator', max: 200 },
  { arg: 'sublocation', name: 'location', label: 'Sublocation', max: 200 },
  { arg: 'city', name: 'city', label: 'City', max: 200 },
  { arg: 'state', name: 'stateProvince', label: 'State / province', max: 200 },
  { arg: 'country', name: 'country', label: 'Country', max: 200 },
  { arg: 'country_code', name: 'isoCountryCode', label: 'ISO country code', max: 3 },
  { arg: 'event', name: 'event', label: 'Event', max: 500 },
  { arg: 'alt_text', name: 'altText', label: 'Alt text', max: 1000 },
  { arg: 'extended_description', name: 'extendedDescription', label: 'Extended description', max: 5000 }
] as const;
type TextArg = (typeof TEXT_FIELDS)[number]['arg'];

const COPYRIGHT_STATUS = { unknown: 'unknown', copyrighted: 'copyrighted', public_domain: 'public domain' } as const;

const GpsSchema = z.looseObject({
  latitude: z.number(),
  longitude: z.number(),
  altitude: z.number().optional(),
  direction: z.number().optional()
});
type Gps = z.infer<typeof GpsSchema>;

const TextRowSchema = PhotoRowSchema.extend({
  before: z.record(z.string(), z.string()).optional(),
  text: z.record(z.string(), z.string()).optional(),
  gpsBefore: GpsSchema.optional(),
  gps: GpsSchema.optional(),
  gpsKept: z.boolean().optional()
});
const TextResultSchema = z.looseObject({
  photos: z.array(TextRowSchema),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

function gpsText(gps: Gps | undefined): string {
  if (!gps) return 'none';
  const parts = [`${gps.latitude}, ${gps.longitude}`];
  if (gps.altitude !== undefined) parts.push(`${gps.altitude} m`);
  if (gps.direction !== undefined) parts.push(`facing ${gps.direction}°`);
  return parts.join(', ');
}

function shortText(value: string | undefined): string {
  if (value === undefined || value === '') return 'empty';
  return quoted(value.length > 80 ? `${value.slice(0, 77)}…` : value);
}

const textArgs = Object.fromEntries(
  TEXT_FIELDS.filter((f) => f.arg !== 'copyright_status').map((f) => [
    f.arg,
    z.string().trim().max(f.max).optional().describe(`${f.label}; "" empties the field.`)
  ])
) as Record<Exclude<TextArg, 'copyright_status'>, z.ZodOptional<z.ZodString>>;

// ---------------------------------------------------------------------------------------------------------------------
// Rotation, metadata presets

const SizeSchema = z.looseObject({ width: z.number(), height: z.number() });
const RotateResultSchema = z.looseObject({
  photos: z.array(PhotoRowSchema.extend({ sizeBefore: SizeSchema.optional(), size: SizeSchema.optional() })),
  direction: z.string(),
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

const PresetSchema = z.looseObject({ name: z.string(), id: z.string() });
const PresetListSchema = z.looseObject({ presets: z.array(PresetSchema) });
const PresetApplySchema = z.looseObject({
  photos: z.array(PhotoRowSchema.extend({ before: z.record(z.string(), z.string()).optional(), text: z.record(z.string(), z.string()).optional() })),
  preset: PresetSchema,
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

const labelOfText = new Map<string, string>(TEXT_FIELDS.map((f) => [f.name, f.label]));

/** "Title: empty → “Lisbon lane”" for every text field that differs. */
function textChanges(before: Record<string, string> | undefined, after: Record<string, string> | undefined): string[] {
  const lines: string[] = [];
  for (const field of TEXT_FIELDS) {
    const a = before?.[field.name];
    const b = after?.[field.name];
    if ((a ?? '') !== (b ?? '')) lines.push(`  ${field.label}: ${shortText(a)} → ${shortText(b)}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------------
// Keywords

const KeywordSchema = z.looseObject({
  id: z.number().optional(),
  name: z.string(),
  path: z.string(),
  synonyms: z.array(z.string()),
  includeOnExport: z.boolean(),
  person: z.boolean().optional(),
  photos: z.number().optional()
});
type Keyword = z.infer<typeof KeywordSchema>;
const KeywordListSchema = z.looseObject({ keywords: z.array(KeywordSchema), total: z.number() });
const KeywordUpdateSchema = z.looseObject({
  keyword: KeywordSchema,
  before: KeywordSchema,
  dryRun: z.boolean().optional(),
  actionName: z.string().optional()
});

function fixKeyword(value: unknown): Record<string, unknown> {
  const row = asRecord(value);
  if (!Array.isArray(row.synonyms)) row.synonyms = [];
  return row;
}

function keywordLine(keyword: Keyword): string {
  const parts = [keyword.path];
  if (keyword.photos !== undefined) parts.push(`(${plural(keyword.photos, 'photo')})`);
  if (keyword.synonyms.length > 0) parts.push(`— synonyms: ${keyword.synonyms.join(', ')}`);
  if (!keyword.includeOnExport) parts.push('— not exported');
  if (keyword.person) parts.push('— person');
  return parts.join(' ');
}

// ---------------------------------------------------------------------------------------------------------------------
// Paste settings

/** Group names of LrDevelopSettingsGroups (Lightroom Classic 16) a copy may ask for. */
/** The paste groups a PSD or TIFF may receive: the output crop, the vignette and the grain. */
const OUTPUT_COPY_GROUPS: ReadonlySet<string> = new Set(['crop', 'effects', 'grain', 'postCropVignette']);

export const COPY_GROUPS = [
  'look',
  'basic',
  'whiteBalance',
  'exposure',
  'contrast',
  'highlights',
  'shadows',
  'whites',
  'blacks',
  'texture',
  'clarity',
  'dehaze',
  'vibrance',
  'saturation',
  'curve',
  'parametricCurve',
  'pointCurve',
  'color',
  'colorMixer',
  'colorAdjustments',
  'pointColor',
  'grayMixer',
  'colorGrading',
  'detail',
  'sharpness',
  'luminanceNR',
  'chrominanceNR',
  'enhance',
  'lensCorrections',
  'lensProfile',
  'chromaticAberration',
  'lensDistort',
  'lensVignette',
  'transform',
  'manualTransform',
  'upright',
  'uprightTransform',
  'effects',
  'grain',
  'postCropVignette',
  'calibration',
  'processVersion',
  'cropTool',
  'crop',
  'cropAngle',
  'cropAspectRatio',
  'removeTool',
  'manualRemove',
  'distractionRemovalReflections',
  'distractionRemovalPeople',
  'distractionRemovalBlemish',
  'distractionRemovalSensorDust',
  'masking',
  'lensBlur',
  'lensBlurSubjectFocus'
] as const;

const REPORT_KEYS = [...new Set([...PARAMS.map((def) => def.key), 'CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle'])];

const PasteResultSchema = z.looseObject({
  photos: z.array(
    PhotoRowSchema.extend({
      before: z.record(z.string(), z.unknown()),
      applied: z.record(z.string(), z.unknown()),
      masksBefore: z.number().optional(),
      masksAfter: z.number().optional(),
      needsAI: z.boolean().optional()
    })
  ),
  pasted: z.boolean().optional(),
  changed: z.number(),
  copied: z.looseObject({ id: z.number(), preset: z.string().optional(), groups: z.array(z.string()).optional() }).optional(),
  replaceMasks: z.boolean().optional(),
  snapshots: z.number().optional(),
  actionName: z.string().optional()
});

// ---------------------------------------------------------------------------------------------------------------------
// Smart previews, backup, snapshots

const SmartRowSchema = PhotoRowSchema.extend({
  smartPreview: z.looseObject({ bytes: z.number(), path: z.string().optional() }).optional(),
  online: z.boolean().optional(),
  outcome: z.string().optional()
});
const SmartResultSchema = z.looseObject({
  photos: z.array(SmartRowSchema),
  toBuild: z.number(),
  dryRun: z.boolean().optional(),
  ms: z.number().optional()
});

const BackupSchema = z.looseObject({ requested: z.boolean(), catalog: z.string().optional() });

const OldSnapshotSchema = z.looseObject({ id: z.string(), name: z.string(), ageDays: z.number(), deleted: z.boolean().optional() });
const CleanResultSchema = z.looseObject({
  photos: z.array(PhotoRowSchema.extend({ snapshotCount: z.number().optional(), old: z.array(OldSnapshotSchema) })),
  olderThanDays: z.number(),
  automatic: z.number(),
  kept: z.number(),
  found: z.number(),
  deleted: z.number(),
  dryRun: z.boolean().optional()
});

function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export function registerLibraryTools(server: McpServer, ctx: ToolContext): void {
  const session = ctx.session ?? new EditSession();

  server.registerTool(
    'set_photo_text',
    {
      title: 'Set title, caption, place and other text',
      description:
        `Writes the text fields of the Metadata panel on 1 to ${MAX_TEXT_PHOTOS} photos: title, caption, headline, copy name ` +
        '(the name of a virtual copy), copyright and its status, creator, sublocation, city, state, country, ISO country code, event, ' +
        'alt text and extended description (accessibility). Only the fields given change; "" empties one. ' +
        '"gps" writes the position on the map (decimal degrees, optional altitude in meters and direction in degrees): only when ' +
        'the user asks for it, with coordinates they gave or a place they confirmed, never a guess. A photo that already ' +
        'has a position keeps it (reported) unless "replace_gps" is true; "clear_gps" removes the position. ' +
        'A virtual copy has its own text and position: its master is not changed. Library metadata only: no Develop ' +
        'history step, one entry in Edit > Undo. Use dry_run to read the current values.',
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_TEXT_PHOTOS),
        ...textArgs,
        copyright_status: z.enum(['unknown', 'copyrighted', 'public_domain']).optional().describe('Copyright status.'),
        gps: z
          .strictObject({
            latitude: z.number().min(-90).max(90),
            longitude: z.number().min(-180).max(180),
            altitude: z.number().min(-1000).max(20000).optional().describe('Meters.'),
            direction: z.number().min(0).lt(360).optional().describe('Where the camera faced, degrees from north.')
          })
          .optional()
          .describe('Position on the map, as the user gave or confirmed it.'),
        replace_gps: z.boolean().default(false).describe('Replace a position the photo already has (only when the user says so).'),
        clear_gps: z.boolean().default(false).describe('Remove the position (latitude, longitude, altitude, direction).'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Set title, caption, place and other text', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        const text: Record<string, string> = {};
        const named: string[] = [];
        for (const field of TEXT_FIELDS) {
          const value = field.arg === 'copyright_status' ? (args.copyright_status ? COPYRIGHT_STATUS[args.copyright_status] : undefined) : args[field.arg];
          if (value === undefined) continue;
          text[field.name] = value;
          named.push(field.label.toLowerCase());
        }
        if (args.gps && args.clear_gps) throw new LrError('INVALID_PARAMS', 'Give "gps" or "clear_gps", not both.');
        if (named.length === 0 && !args.gps && !args.clear_gps) {
          throw new LrError('INVALID_PARAMS', 'Nothing to write: give at least one text field, "gps" or "clear_gps".');
        }
        if (args.gps) named.push('position');
        if (args.clear_gps) named.push('position removed');
        const actionName = `Claude – ${named.join(', ')}`.slice(0, 120);
        const payload: Record<string, unknown> = { ids: args.ids, actionName, dryRun: args.dry_run };
        if (Object.keys(text).length > 0) payload.text = text;
        if (args.gps) Object.assign(payload, { gps: args.gps, replaceGps: args.replace_gps });
        if (args.clear_gps) payload.clearGps = true;
        const raw = await ctx.client.request('set_photo_text', payload, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(TextResultSchema, fixRows(raw, ['before', 'text']), 'set_photo_text');

        const lines: string[] = [];
        const kept = data.photos.filter((row) => row.gpsKept).length;
        if (data.dryRun) {
          lines.push(`Dry run: nothing was written. ${plural(data.photos.length, 'photo')} would get: ${named.join(', ')}. Current values:`);
        } else {
          lines.push(`${plural(data.photos.length, 'photo')} written — "${data.actionName ?? actionName}".`);
        }
        for (const row of data.photos.slice(0, DETAILED_PHOTOS)) {
          lines.push(photoLine(row));
          if (data.dryRun) {
            for (const field of TEXT_FIELDS) {
              if (text[field.name] !== undefined) lines.push(`  ${field.label}: ${shortText(row.before?.[field.name])}`);
            }
            if (args.gps || args.clear_gps) lines.push(`  Position: ${gpsText(row.gpsBefore)}`);
          } else {
            lines.push(...textChanges(row.before, row.text));
            if (row.gpsKept) lines.push(`  Position kept: the photo already has ${gpsText(row.gpsBefore)}.`);
            else if (args.gps || args.clear_gps) lines.push(`  Position: ${gpsText(row.gpsBefore)} → ${gpsText(row.gps)}`);
          }
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (kept > 0) {
          lines.push(
            `${plural(kept, 'photo')} already ${kept === 1 ? 'has' : 'have'} a position${data.dryRun ? ' and would keep it' : ', kept as it is'}: ` +
              'replace it only if the user says so ("replace_gps": true).'
          );
        }
        if (!data.dryRun) lines.push(UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'rotate_photos',
    {
      title: 'Rotate photos a quarter turn',
      description:
        `Rotates 1 to ${MAX_TEXT_PHOTOS} photos by a quarter turn, left (counter-clockwise) or right (clockwise), as Photo > Rotate does: ` +
        'for a photo the camera recorded on its side. Not a straighten (use set_crop "angle") and not a flip. A virtual copy ' +
        'turns alone; a crop turns with the photo. One entry in Edit > Undo.',
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_TEXT_PHOTOS),
        direction: z.enum(['left', 'right']).describe('left = counter-clockwise, right = clockwise.'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Rotate photos a quarter turn', ...WRITE }
    },
    async (args) => {
      try {
        const actionName = `Claude – rotate ${args.direction}`;
        const raw = await ctx.client.request(
          'rotate_photos',
          { ids: args.ids, direction: args.direction, actionName, dryRun: args.dry_run },
          { timeoutMs: TIMEOUT_MS }
        );
        const data = parsePluginResult(RotateResultSchema, fixRows(raw, []), 'rotate_photos');
        const size = (s: { width: number; height: number } | undefined): string => (s ? `${s.width} × ${s.height}` : '?');
        const lines = [
          data.dryRun
            ? `Dry run: nothing was written. ${plural(data.photos.length, 'photo')} would turn a quarter turn ${args.direction}.`
            : `${plural(data.photos.length, 'photo')} turned a quarter turn ${args.direction} — "${data.actionName ?? actionName}".`
        ];
        let unturned = 0;
        for (const [index, row] of data.photos.entries()) {
          const a = row.sizeBefore;
          const b = row.size;
          const turned = !a || !b || a.width === a.height || (a.width === b.height && a.height === b.width);
          if (!data.dryRun && !turned) unturned += 1;
          if (index < DETAILED_PHOTOS) lines.push(`${photoLine(row)}  ${data.dryRun ? size(a) : `${size(a)} → ${size(b)}`}`);
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (unturned > 0) lines.push(`${plural(unturned, 'photo')} still show their old size: check them in Lightroom.`);
        if (!data.dryRun) lines.push(UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'list_metadata_presets',
    {
      title: 'List metadata presets',
      description:
        "Lists Lightroom's metadata presets (the Preset menu of the Metadata panel and of the Import dialog): sets of text " +
        'fields such as copyright and creator that apply_metadata_preset writes on photos.',
      inputSchema: z.strictObject({}),
      annotations: { title: 'List metadata presets', ...READ_ONLY }
    },
    async () => {
      try {
        const raw = asRecord(await ctx.client.request('list_metadata_presets', {}, { timeoutMs: TIMEOUT_MS }));
        if (!Array.isArray(raw.presets)) raw.presets = [];
        const data = parsePluginResult(PresetListSchema, raw, 'list_metadata_presets');
        if (data.presets.length === 0) {
          return textResult(
            'Lightroom has no metadata preset. The user makes one in the Metadata panel: Preset > Edit Presets… ' +
              '(for one photo or a few, set_photo_text writes the same fields directly).',
            data as Record<string, unknown>
          );
        }
        return textResult(
          [`${plural(data.presets.length, 'metadata preset')}:`, ...data.presets.map((p) => `  ${p.name}`)].join('\n'),
          data as Record<string, unknown>
        );
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'apply_metadata_preset',
    {
      title: 'Apply a metadata preset',
      description:
        `Applies one of Lightroom's metadata presets (by name, from list_metadata_presets) to 1 to ${MAX_TEXT_PHOTOS} photos: the fields ` +
        'the preset has checked replace those of the photos (typically copyright, creator, contact). The text fields that ' +
        'changed are reported. Library metadata only; one entry in Edit > Undo. Use dry_run to read the current values first.',
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_TEXT_PHOTOS),
        preset: z.string().trim().min(1).max(200).describe('Preset name, as list_metadata_presets gives it.'),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Apply a metadata preset', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        const actionName = `Claude – metadata preset ${quoted(args.preset)}`.slice(0, 120);
        const raw = await ctx.client.request(
          'apply_metadata_preset',
          { ids: args.ids, preset: args.preset, actionName, dryRun: args.dry_run },
          { timeoutMs: TIMEOUT_MS }
        );
        const data = parsePluginResult(PresetApplySchema, fixRows(raw, ['before', 'text']), 'apply_metadata_preset');
        const lines = [
          data.dryRun
            ? `Dry run: nothing was written. Preset "${data.preset.name}" would be applied to ${plural(data.photos.length, 'photo')}. Current text fields:`
            : `Preset "${data.preset.name}" applied to ${plural(data.photos.length, 'photo')} — "${data.actionName ?? actionName}".`
        ];
        for (const row of data.photos.slice(0, DETAILED_PHOTOS)) {
          lines.push(photoLine(row));
          if (data.dryRun) {
            const filled = Object.entries(row.before ?? {}).map(([name, value]) => `  ${labelOfText.get(name) ?? name}: ${shortText(value)}`);
            lines.push(...(filled.length > 0 ? filled : ['  (no text field filled in)']));
          } else {
            const changes = textChanges(row.before, row.text);
            lines.push(...(changes.length > 0 ? changes : ['  (none of the text fields read here changed)']));
          }
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (!data.dryRun) lines.push(UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'list_keywords',
    {
      title: 'List the keyword list',
      description:
        "Lists the catalog's keyword list (the Keyword List panel): each keyword with its path (\"Places > Portugal > Lisbon\"), " +
        'synonyms, whether it is included on export, and with "counts" the number of photos that carry it. "filter" keeps ' +
        'the keywords whose path contains a text. Use it before set_keywords (to reuse an existing keyword instead of ' +
        'creating a near-duplicate) and before update_keyword.',
      inputSchema: z.strictObject({
        filter: z.string().trim().min(1).max(200).optional().describe('Text the keyword path must contain (case ignored).'),
        counts: z.boolean().default(false).describe('Count the photos of each keyword (slower on a long list).'),
        limit: z.number().int().min(1).max(2000).default(200)
      }),
      annotations: { title: 'List the keyword list', ...READ_ONLY }
    },
    async (args) => {
      try {
        const raw = asRecord(await ctx.client.request('list_keywords', args, { timeoutMs: TIMEOUT_MS }));
        raw.keywords = (Array.isArray(raw.keywords) ? raw.keywords : []).map(fixKeyword);
        const data = parsePluginResult(KeywordListSchema, raw, 'list_keywords');
        if (data.total === 0) {
          return textResult(args.filter ? `No keyword contains "${args.filter}".` : 'The keyword list is empty.', data as Record<string, unknown>);
        }
        const lines = [`${plural(data.total, 'keyword')}${args.filter ? ` containing "${args.filter}"` : ''}:`];
        lines.push(...data.keywords.map((k) => `  ${keywordLine(k)}`));
        if (data.total > data.keywords.length) lines.push(`… ${data.total - data.keywords.length} more: narrow with "filter" or raise "limit".`);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'update_keyword',
    {
      title: 'Rename a keyword, set its synonyms',
      description:
        'Changes one keyword of the keyword list (by name, or by path such as "Places > Lisbon" when the name is not unique): ' +
        '"new_name" renames it, "synonyms" replaces its whole synonym list ([] empties it), "include_on_export" says whether ' +
        'exported files carry it. Every photo that has the keyword follows. Never deletes or merges keywords: a name already ' +
        'taken at the same place is refused. Person keywords are left to the People view. Run dry_run first and tell the user ' +
        'the old values. One entry in Edit > Undo.',
      inputSchema: z.strictObject({
        keyword: z.string().trim().min(1).max(500).describe('Keyword name, or path with " > " between levels.'),
        new_name: z.string().trim().min(1).max(200).optional(),
        synonyms: z.array(z.string().trim().min(1).max(200)).max(50).optional().describe('The whole new list of synonyms.'),
        include_on_export: z.boolean().optional(),
        dry_run: dryRunSchema
      }),
      annotations: { title: 'Rename a keyword, set its synonyms', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        if (args.new_name === undefined && args.synonyms === undefined && args.include_on_export === undefined) {
          throw new LrError('INVALID_PARAMS', 'Give "new_name", "synonyms" or "include_on_export".');
        }
        const actionName = `Claude – keyword ${quoted(args.new_name ?? args.keyword)}`.slice(0, 120);
        const payload: Record<string, unknown> = { keyword: args.keyword, actionName, dryRun: args.dry_run };
        if (args.new_name !== undefined) payload.newName = args.new_name;
        if (args.synonyms !== undefined) payload.synonyms = args.synonyms;
        if (args.include_on_export !== undefined) payload.includeOnExport = args.include_on_export;
        const raw = asRecord(await ctx.client.request('update_keyword', payload, { timeoutMs: TIMEOUT_MS }));
        raw.keyword = fixKeyword(raw.keyword);
        raw.before = fixKeyword(raw.before);
        const data = parsePluginResult(KeywordUpdateSchema, raw, 'update_keyword');
        const before = data.before;
        // A dry run answers the keyword as it is: what would change comes from the arguments.
        const after = data.dryRun
          ? {
              name: args.new_name ?? before.name,
              synonyms: args.synonyms ?? before.synonyms,
              includeOnExport: args.include_on_export ?? before.includeOnExport
            }
          : data.keyword;
        const changes: string[] = [];
        if (after.name !== before.name) changes.push(`  Name: ${quoted(before.name)} → ${quoted(after.name)}`);
        const list = (items: string[]): string => (items.length > 0 ? items.join(', ') : 'none');
        if ([...after.synonyms].sort().join('\u0000') !== [...before.synonyms].sort().join('\u0000')) {
          changes.push(`  Synonyms: ${list(before.synonyms)} → ${list(after.synonyms)}`);
        }
        if (after.includeOnExport !== before.includeOnExport) {
          changes.push(`  Include on export: ${before.includeOnExport ? 'yes' : 'no'} → ${after.includeOnExport ? 'yes' : 'no'}`);
        }
        const used = before.photos === undefined ? '' : ` (on ${plural(before.photos, 'photo')})`;
        const lines = [
          data.dryRun
            ? `Dry run: nothing was written. Keyword "${before.path}"${used} would change:`
            : `Keyword "${before.path}"${used} changed — "${data.actionName ?? actionName}":`
        ];
        lines.push(...(changes.length > 0 ? changes : ['  (nothing differs from what it has now)']));
        if (!data.dryRun) lines.push(`It is now "${data.keyword.path}".`, UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'paste_settings',
    {
      title: 'Paste Develop settings',
      description:
        `Lightroom's own Copy and Paste Settings, onto 1 to ${MAX_PASTE_PHOTOS} photos. With "from": copies that photo's settings first ` +
        '(Lightroom Classic 16) — the "groups" given (as in the Copy Settings dialog: basic, whiteBalance, exposure, curve, ' +
        'colorMixer, colorGrading, detail, lensCorrections, transform, upright, effects, grain, postCropVignette, calibration, ' +
        'cropTool, masking, removeTool, lensBlur…), or with "preset" everything ("all"), what differs from the defaults ' +
        '("modified", the default) or the default settings ("default"). Without "from": pastes what the user copied in ' +
        'Lightroom (Ctrl+Shift+C). Unlike sync_settings it can carry masks ("masking"; AI masks are computed again on each ' +
        'photo), crops, spot removals and Lens Blur. Pasted masks are added to those of the photo unless "replace_masks" is ' +
        'true. Things to know: the "effects" group is grain and vignette only, Glow travels with "preset" (or sync_settings); ' +
        'tone, curve, color mixer, masking and look groups bring the process version along; "transform" and "uprightTransform" ' +
        'bring the crop. The source becomes the selected photo for a moment. ' +
        `A snapshot is taken before the first change to a photo in a session. ${UNDO_HINT} ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_PASTE_PHOTOS).describe('Photos that receive the settings.'),
        from: PhotoIdSchema.optional().describe('Photo to copy from. Omit to paste what the user copied in Lightroom.'),
        groups: z.array(z.enum(COPY_GROUPS)).min(1).max(COPY_GROUPS.length).optional().describe('Groups to copy from "from".'),
        preset: z.enum(['all', 'modified', 'default']).optional().describe('What to copy from "from" when no groups are given (default: modified).'),
        replace_masks: z.boolean().default(false).describe('Replace the masks of the target photos instead of adding to them.'),
        update_ai: z.boolean().default(true).describe('Let Lightroom recompute pasted AI masks and AI removals on each photo.')
      }),
      annotations: { title: 'Paste Develop settings', ...WRITE }
    },
    async (args) => {
      try {
        if (args.from === undefined && (args.groups !== undefined || args.preset !== undefined)) {
          throw new LrError('INVALID_PARAMS', '"groups" and "preset" go with "from" (the photo to copy from).');
        }
        if (args.groups !== undefined && args.preset !== undefined) throw new LrError('INVALID_PARAMS', 'Give "groups" or "preset", not both.');
        const targets = args.ids.filter((id) => String(id) !== String(args.from));
        if (targets.length === 0) throw new LrError('INVALID_PARAMS', 'Give at least one target photo other than the source.');
        const what = args.from === undefined ? 'copied settings' : `${args.groups ? args.groups.join(', ') : (args.preset ?? 'modified')} from #${args.from}`;
        const actionName = `Claude – paste ${what}`.slice(0, 120);
        // On a PSD or TIFF only the output groups may be pasted.
        const pasted = args.groups ?? [args.preset ?? 'the copied settings'];
        await refuseGradeOnRendered(ctx, targets, `Pasting ${what}`, pasted.filter((group) => !OUTPUT_COPY_GROUPS.has(group)));
        const snapshotIds = session.pending(targets);
        const snapshotName = session.snapshotName();
        const payload: Record<string, unknown> = {
          ids: targets,
          replaceMasks: args.replace_masks,
          updateAI: args.update_ai,
          reportKeys: REPORT_KEYS,
          actionName
        };
        if (args.from !== undefined) payload.from = args.from;
        if (args.groups !== undefined) payload.groups = args.groups;
        if (args.preset !== undefined) payload.preset = args.preset;
        if (snapshotIds.length > 0) Object.assign(payload, { snapshotIds, snapshotName });
        const raw = await ctx.client.request('paste_settings', payload, { timeoutMs: 60_000 });
        const data = parsePluginResult(PasteResultSchema, fixRows(raw, ['before', 'applied']), 'paste_settings');
        session.mark(targets);

        const lines = [
          args.from === undefined
            ? `Pasted the settings copied in Lightroom onto ${plural(data.photos.length, 'photo')}: ${data.changed} changed — "${data.actionName ?? actionName}".`
            : `Pasted ${what} onto ${plural(data.photos.length, 'photo')}: ${data.changed} changed — "${data.actionName ?? actionName}".`
        ];
        let needsAI = 0;
        for (const [index, row] of data.photos.entries()) {
          if (row.needsAI) needsAI += 1;
          if (index >= DETAILED_PHOTOS) continue;
          lines.push(photoLine(row));
          const keys = [...new Set([...Object.keys(row.before), ...Object.keys(row.applied)])];
          lines.push(...changeLines(keys, row.before, row.applied).slice(0, 40));
          if (row.masksBefore !== undefined && row.masksAfter !== undefined && row.masksBefore !== row.masksAfter) {
            lines.push(`  Masks: ${row.masksBefore} → ${row.masksAfter}`);
          }
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (data.changed === 0) {
          lines.push(
            args.from === undefined
              ? 'Nothing changed: either nothing is on the settings clipboard of Lightroom, or the photos already had those values (crops, spots and Lens Blur are not compared here).'
              : 'Nothing changed in the settings compared here (crops, spots and Lens Blur are not compared): the photos may already have had those values.'
          );
        }
        if (needsAI > 0) lines.push(`${plural(needsAI, 'photo')} now need an AI update (pasted AI masks or removals): run update_ai_masks before previewing them.`);
        lines.push(...levelReport(data.photos.map((row) => ({ id: row.id, style: row.style, beyond: beyondLevel(row.style, row.applied) }))));
        if (data.snapshots) lines.push(snapshotLine(snapshotName, data.snapshots, 'change'));
        if (data.changed > 0) lines.push(UNDO);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'build_smart_previews',
    {
      title: 'Build smart previews',
      description:
        `Builds smart previews for 1 to ${MAX_SMART_PREVIEW_PHOTOS} photos (about a second and one megabyte each, stored beside the catalog): ` +
        'with one, a photo can still be edited and previewed while the drive that holds the original is unplugged. Photos that ' +
        'have one already are left alone; a virtual copy shares the smart preview of its master. Nothing in the photos ' +
        'changes. Smart previews are removed in Lightroom (Library > Previews > Discard Smart Previews), not here.',
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_SMART_PREVIEW_PHOTOS),
        dry_run: z.boolean().default(false).describe('Only report which photos have a smart preview.')
      }),
      annotations: { title: 'Build smart previews', ...WRITE, idempotentHint: true }
    },
    async (args) => {
      try {
        const payload = { ids: args.ids, dryRun: args.dry_run };
        const raw = args.dry_run
          ? await ctx.client.request('build_smart_previews', payload, { timeoutMs: TIMEOUT_MS })
          : await requestLong(ctx, 'build_smart_previews', payload, {
              what: `smart previews of ${plural(args.ids.length, 'photo')}`,
              stillRunning:
                `Lightroom is still building the smart previews after ${Math.round(ctx.config.longWaitMs / 1000)} s (about a second per photo). ` +
                'It goes on: do not repeat the call. Check later with build_smart_previews and dry_run: true.'
            });
        const data = parsePluginResult(SmartResultSchema, fixRows(raw, ['smartPreview']), 'build_smart_previews');
        const count = (outcome: string): number => data.photos.filter((row) => row.outcome === outcome).length;
        const existed = count('existed');
        const offline = count('offline');
        const created = count('created');
        const failed = count('failed');
        const lines: string[] = [];
        if (data.dryRun) {
          lines.push(
            `Dry run: nothing was built. Of ${plural(data.photos.length, 'photo')}, ${existed} ${existed === 1 ? 'has' : 'have'} a smart preview, ` +
              `${data.photos.length - existed - offline} would get one${offline > 0 ? `, ${offline} cannot (original offline)` : ''}.`
          );
        } else {
          const seconds = data.ms === undefined ? '' : ` in ${(data.ms / 1000).toFixed(1)} s`;
          lines.push(`${plural(created, 'smart preview')} built${seconds}; ${existed} existed already.`);
        }
        for (const row of data.photos.slice(0, DETAILED_PHOTOS)) {
          const state = row.smartPreview ? `smart preview ${megabytes(row.smartPreview.bytes)}` : 'no smart preview';
          lines.push(`${photoLine(row)}  — ${row.outcome && !data.dryRun ? `${row.outcome}, ` : ''}${state}${row.online === false ? ', original offline' : ''}`);
        }
        if (data.photos.length > DETAILED_PHOTOS) lines.push(`… and ${data.photos.length - DETAILED_PHOTOS} more (see the structured result).`);
        if (failed > 0) lines.push(`${plural(failed, 'photo')} got no smart preview: Lightroom gave none (a format it cannot preview, or it is still working).`);
        if (offline > 0 && !data.dryRun) lines.push(`${plural(offline, 'photo')} skipped: the original is offline, so there is nothing to build from.`);
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'request_catalog_backup',
    {
      title: 'Ask for a catalog backup',
      description:
        'Asks Lightroom to offer its catalog backup when it next closes (its usual "Back Up Catalog" dialog, where the user ' +
        'picks the folder, runs it or skips it). Nothing is backed up now and Lightroom is not closed. Use it only when the ' +
        'user asks, or after proposing it before a large batch (more than 50 photos).',
      inputSchema: z.strictObject({}),
      annotations: { title: 'Ask for a catalog backup', ...WRITE, idempotentHint: true }
    },
    async () => {
      try {
        const raw = await ctx.client.request('request_catalog_backup', {}, { timeoutMs: TIMEOUT_MS });
        const data = parsePluginResult(BackupSchema, asRecord(raw), 'request_catalog_backup');
        return textResult(
          `Done: Lightroom will offer to back up the catalog${data.catalog ? ` (${data.catalog})` : ''} when it next closes. ` +
            'Nothing is backed up until then: the backup runs when the user closes Lightroom and confirms the dialog.',
          data as Record<string, unknown>
        );
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'clean_snapshots',
    {
      title: 'Delete old automatic snapshots',
      description:
        `Deletes the automatic "Claude – before …" snapshots older than a number of days (${MIN_SNAPSHOT_AGE_DAYS} at least, the default) on 1 to ${MAX_CLEAN_PHOTOS} ` +
        'photos, to shorten snapshot lists that grew with the work. Only on the user\'s request. Only snapshots whose name ' +
        'starts with "Claude – before" and carries its date are touched: snapshots the user made, and those made with ' +
        'create_snapshot under another name, always stay. It runs as a dry run unless "dry_run" is false: first call it as it ' +
        'is, show the user the list, then call it again with dry_run: false. A master and its virtual copies share one ' +
        `snapshot list. A deleted snapshot cannot be brought back (Edit > Undo does not restore it). Each photo is opened in Develop. ${HANDS_OFF}`,
      inputSchema: z.strictObject({
        ids: idsSchema(MAX_CLEAN_PHOTOS),
        older_than_days: z.number().int().min(MIN_SNAPSHOT_AGE_DAYS).max(3650).default(MIN_SNAPSHOT_AGE_DAYS),
        dry_run: z.boolean().default(true).describe('true (default): only list what would be deleted. false: delete.')
      }),
      annotations: { title: 'Delete old automatic snapshots', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
    },
    async (args) => {
      try {
        const raw = await ctx.client.request(
          'clean_snapshots',
          { ids: args.ids, olderThanDays: args.older_than_days, dryRun: args.dry_run },
          { timeoutMs: 120_000 }
        );
        const data = parsePluginResult(CleanResultSchema, fixRows(raw, [], ['old']), 'clean_snapshots');
        const lines: string[] = [];
        if (data.found === 0) {
          lines.push(
            `Nothing to delete: none of the ${plural(data.automatic, 'automatic snapshot')} of ${plural(data.photos.length, 'photo')} ` +
              `is older than ${data.olderThanDays} days.`
          );
        } else if (data.dryRun) {
          lines.push(
            `Dry run: nothing was deleted. ${plural(data.found, 'automatic snapshot')} older than ${data.olderThanDays} days would be deleted, ` +
              `${data.kept} more recent would stay. Show the list to the user, then call again with dry_run: false.`
          );
        } else {
          lines.push(`${plural(data.deleted, 'old automatic snapshot')} deleted (older than ${data.olderThanDays} days); ${data.kept} more recent kept.`);
          if (data.deleted < data.found) lines.push(`${data.found - data.deleted} could not be deleted: Lightroom still lists them.`);
        }
        let shown = 0;
        for (const row of data.photos) {
          if (row.old.length === 0 || shown >= DETAILED_PHOTOS) continue;
          shown += 1;
          lines.push(photoLine(row));
          for (const snapshot of row.old.slice(0, 30)) {
            const state = data.dryRun ? '' : snapshot.deleted ? ' — deleted' : ' — still there';
            lines.push(`  "${snapshot.name}"  (${snapshot.ageDays} days old)${state}`);
          }
          if (row.old.length > 30) lines.push(`  … and ${row.old.length - 30} more.`);
        }
        if (!data.dryRun && data.deleted > 0) lines.push('Snapshots made by the user or under another name were not touched. This cannot be undone.');
        return textResult(lines.join('\n'), data as Record<string, unknown>);
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
