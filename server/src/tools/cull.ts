import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { CULL, CULL_EDGE, CULL_MIN_EDGE, cullFrames, cullText, measureFrame, type CullFrame, type CullResult, type FrameMeasure } from '../image/cull.js';
import type { LrClient } from '../lr/client.js';
import { LrError } from '../lr/errors.js';
import { exportPreviews } from '../lr/previews.js';
import { mergePhotoRecord, PHOTOS_SECTION, photoRecords, recordProblems, type PhotoRecord } from '../runs/gate.js';
import { listRuns, logLine, openRun, readRun, runSlug, updateRun } from '../runs/journal.js';
import { listPhotos, parsePluginResult, PhotoIdSchema, PhotoRowSchema } from './catalog.js';
import { errorResult, READ_ONLY, textResult, type ToolContext } from './context.js';
import { VERDICT_PANELS } from './inspect.js';

export const MAX_CULL_PHOTOS = 2000;
/** The plugin writes at most 24 previews per call. */
const CHUNK = 24;
const RENDER_CHUNK = 12;
const CACHE_TIMEOUT_MS = 5 * 60_000;
const RENDER_TIMEOUT_MS = 3 * 60_000;
const INFO_CHUNK = 20;
/** A section larger than this is not returned whole by run_journal: ask for one key. */
const MAX_SECTION_CHARS = 40_000;
/** Sections written by cull_photos only. */
const RESERVED = new Map([
  ['cull', 'is written by cull_photos'],
  ['measures', 'is written by cull_photos'],
  [PHOTOS_SECTION, 'holds one record per photo: write to it with action "photo"']
]);
/** Fields of a photo record the server writes itself. */
const SERVER_FIELDS = new Set(['final', 'delivered', 'deliveries', 'updatedAt', 'measured']);

const InfoRowsSchema = z.looseObject({ photos: z.array(PhotoRowSchema) });

interface Outcome {
  result: CullResult;
  measured: number;
  reused: number;
  rendered: number;
  copies: number;
  from: string;
  path: string;
}

interface Job {
  run: string;
  startedAt: number;
  total: number;
  done: number;
  promise: Promise<Outcome>;
}

const jobs = new WeakMap<LrClient, Map<string, Job>>();

const RunName = z.string().trim().min(1).max(60).describe('Name of the run, a few plain words ("Coast 31-07"). The same name finds the same journal again.');

function longEdge(measure: FrameMeasure): number {
  return Math.max(measure.width, measure.height);
}

export function registerCullTools(server: McpServer, ctx: ToolContext): void {
  const home = ctx.config.home;
  const running = (): Map<string, Job> => {
    let map = jobs.get(ctx.client);
    if (!map) {
      map = new Map();
      jobs.set(ctx.client, map);
    }
    return map;
  };

  const CullInput = z.strictObject({
    run: RunName,
    ids: z.array(PhotoIdSchema).min(1).max(MAX_CULL_PHOTOS).optional().describe('Photo ids. When given, source and filters are ignored.'),
    source: z.enum(['selection', 'collection', 'folder', 'all']).default('selection').describe('Where to take the photos from, as in list_photos.'),
    collectionId: z.number().int().optional().describe('Collection id, when source is "collection".'),
    folderPath: z.string().optional().describe('Folder path (from list_folders), when source is "folder".'),
    recursive: z.boolean().optional().describe('For a folder: include subfolders (default true).'),
    flag: z.enum(['pick', 'reject', 'none']).optional().describe('Keep only picks, rejects, or unflagged photos (the user\'s own first pass).'),
    minRating: z.number().int().min(0).max(5).optional(),
    maxRating: z.number().int().min(0).max(5).optional(),
    capturedFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('First capture day, YYYY-MM-DD.'),
    capturedTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Last capture day, YYYY-MM-DD.'),
    finalists: z.number().int().min(1).max(3).default(2).describe('How many frames of each moment to put forward (the sharpest ones).'),
    render_missing: z
      .boolean()
      .default(true)
      .describe(`Render a frame whose stored preview is missing or under ${CULL_MIN_EDGE} px (about 1 s each; adds an "Export" line to its history). false = report it instead.`),
    fresh: z.boolean().default(false).describe('Measure every frame again instead of reusing the figures kept in the journal of the run.')
  });
  type CullArgs = z.infer<typeof CullInput>;

  /** The masters to cull, with their capture time, and a label of where they come from. */
  const collect = async (args: CullArgs): Promise<{ frames: CullFrame[]; copies: number; from: string }> => {
    const rows: Array<z.infer<typeof PhotoRowSchema>> = [];
    let from: string;
    if (args.ids) {
      for (let i = 0; i < args.ids.length; i += INFO_CHUNK) {
        const raw = await ctx.client.request('get_photo_info', { ids: args.ids.slice(i, i + INFO_CHUNK) }, { timeoutMs: 30_000 });
        rows.push(...parsePluginResult(InfoRowsSchema, raw, 'get_photo_info').photos);
      }
      from = `${args.ids.length} photo(s) given by id`;
    } else {
      const { run: _run, ids: _ids, finalists: _f, render_missing: _r, fresh: _fresh, ...filters } = args;
      let total = Infinity;
      let label = 'photos';
      for (let offset = 0; offset < total; offset += 200) {
        const page = await listPhotos(ctx, { ...filters, sort: 'captureTime', ascending: true, offset, limit: 200 });
        total = page.total;
        if (total > MAX_CULL_PHOTOS) {
          throw new LrError('INVALID_PARAMS', `${total} photos match: cull at most ${MAX_CULL_PHOTOS} per call (one folder or one day at a time, with capturedFrom / capturedTo).`);
        }
        rows.push(...page.photos);
        const s = page.source;
        label = !s ? 'photos' : s.kind === 'selection' ? 'the current selection' : s.kind === 'all' ? 'the whole catalog' : s.kind === 'folder' ? `folder ${s.path ?? ''}` : `collection "${s.name ?? '?'}"`;
        if (page.photos.length === 0) break;
      }
      from = label;
    }
    const seen = new Set<number>();
    const frames: CullFrame[] = [];
    let copies = 0;
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      // A virtual copy is an edit of a frame, not another frame.
      if (row.virtualCopy) {
        copies += 1;
        continue;
      }
      frames.push({
        id: row.id,
        ...(row.fileName ? { fileName: row.fileName } : {}),
        ...(row.captureTime ? { captureTime: row.captureTime } : {}),
        ...(row.rating ? { rating: row.rating } : {}),
        ...(row.flag ? { flag: row.flag } : {})
      });
    }
    return { frames, copies, from };
  };

  const work = async (args: CullArgs, job: { total: number; done: number }): Promise<Outcome> => {
    const { frames, copies, from } = await collect(args);
    if (frames.length === 0) throw new LrError('NOT_FOUND', `No photo to cull in ${from}${copies > 0 ? ` (only ${copies} virtual copies)` : ''}.`);
    job.total = frames.length;

    const kept = args.fresh ? {} : (((await readRun(home, args.run))?.sections.measures ?? {}) as Record<string, FrameMeasure>);
    const measures: Record<string, FrameMeasure> = {};
    let reused = 0;
    const todo: CullFrame[] = [];
    for (const frame of frames) {
      const known = kept[String(frame.id)];
      if (known && typeof known.hash === 'string') {
        measures[String(frame.id)] = known;
        frame.measure = known;
        reused += 1;
      } else {
        todo.push(frame);
      }
    }
    job.done = reused;

    const save = (): Promise<unknown> =>
      updateRun(home, args.run, (run) => {
        run.sections.measures = { ...((run.sections.measures ?? {}) as Record<string, unknown>), ...measures };
      });

    const toRender: CullFrame[] = [];
    for (let i = 0; i < todo.length; i += CHUNK) {
      const chunk = todo.slice(i, i + CHUNK);
      const files = await exportPreviews(ctx.client, home, chunk.map((f) => f.id), { maxSize: CULL_EDGE, quality: 0.85, mode: 'cache', timeoutMs: CACHE_TIMEOUT_MS });
      for (const [k, frame] of chunk.entries()) {
        const file = files[k];
        if (file?.data) {
          const measure = await measureFrame(file.data);
          if (longEdge(measure) >= CULL_MIN_EDGE) {
            frame.measure = measure;
            measures[String(frame.id)] = measure;
            continue;
          }
          frame.error = `stored preview too small (${longEdge(measure)} px)`;
        } else {
          frame.error = file?.error ?? 'no stored preview';
        }
        if (args.render_missing && !/video/i.test(frame.error)) toRender.push(frame);
      }
      job.done += chunk.length - toRender.filter((f) => chunk.includes(f)).length;
      if ((i / CHUNK) % 4 === 3) await save();
    }

    let rendered = 0;
    for (let i = 0; i < toRender.length; i += RENDER_CHUNK) {
      const chunk = toRender.slice(i, i + RENDER_CHUNK);
      const files = await exportPreviews(ctx.client, home, chunk.map((f) => f.id), { maxSize: CULL_EDGE, quality: 0.85, mode: 'render', timeoutMs: RENDER_TIMEOUT_MS });
      for (const [k, frame] of chunk.entries()) {
        const file = files[k];
        if (file?.data) {
          frame.measure = await measureFrame(file.data);
          measures[String(frame.id)] = frame.measure;
          delete frame.error;
          if (file.source === 'render') rendered += 1;
        } else {
          frame.error = file?.error ?? frame.error ?? 'no preview';
        }
      }
      job.done += chunk.length;
    }

    const result = cullFrames(frames, args.finalists);
    const run = await updateRun(home, args.run, (file) => {
      file.sections.measures = { ...((file.sections.measures ?? {}) as Record<string, unknown>), ...measures };
      file.sections.cull = { at: new Date().toISOString(), from, limits: CULL, ...result };
      logLine(file, `Cull of ${frames.length} frame(s) from ${from}: ${result.finalists.length} finalist(s), ${result.out.length} out at the gates.`);
    });
    return { result, measured: Object.keys(measures).length - reused, reused, rendered, copies, from, path: `${runSlug(run.name)}.json` };
  };

  server.registerTool(
    'cull_photos',
    {
      title: 'Cull a shoot',
      description:
        'First pass over a whole shoot, before anyone looks at a picture: measures every frame (up to ' +
        `${MAX_CULL_PHOTOS}, virtual copies left out) on Lightroom's stored preview and groups them in capture order into beats ` +
        `(a silence of ${CULL.beatGapS} s starts a new one) and moments (a burst, or the same pose shot again within a minute). ` +
        'Inside a moment the frames are ranked by sharpness and the sharpest ones are put forward as finalists; frames that are ' +
        'nearly black, burnt out or have nothing in focus are out at the gates; finalists with a doubtful focus are listed for a 1:1 check; ' +
        'moments whose best frames look the same (the same subject from the same spot, shot again later) are listed as look-alikes. ' +
        'It ranks, it does not judge a picture: a cut subject, closed eyes, the better gesture are for the eye, on the finalists ' +
        '(get_contact_sheet with their ids, compare_photos, get_preview zoom). It changes nothing in the catalog: no star, label, flag or removal. ' +
        'The figures and the result are kept in the journal of the run (run_journal sections "cull" and "measures"), so calling again is immediate. ' +
        'About 0.5 s per frame: a large shoot answers "still measuring" and calling again with the same arguments follows it.',
      inputSchema: CullInput,
      annotations: { title: 'Cull a shoot', ...READ_ONLY }
    },
    async (args) => {
      try {
        const key = runSlug(args.run);
        const map = running();
        let job = map.get(key);
        if (!job) {
          const other = [...map.values()][0];
          if (other) {
            throw new LrError('BUSY', `The cull of the run "${other.run}" is still measuring (${other.done} of ${other.total || '?'} frames): one cull at a time. Call cull_photos with that run to follow it.`);
          }
          const state = { run: args.run, startedAt: Date.now(), total: 0, done: 0 } as Job;
          state.promise = work(args, state);
          // The job is kept until a call has read its outcome.
          state.promise.catch(() => undefined);
          job = state;
          map.set(key, job);
        }

        let timer: NodeJS.Timeout | undefined;
        const waited = await Promise.race([
          job.promise.then((data) => ({ data })),
          new Promise<{ data?: undefined }>((resolve) => {
            timer = setTimeout(() => resolve({}), ctx.config.longWaitMs);
          })
        ])
          .catch((error: unknown) => {
            map.delete(key);
            throw error;
          })
          .finally(() => clearTimeout(timer));

        if (!waited.data) {
          return textResult(
            `Still measuring the run "${job.run}": ${job.done} of ${job.total || '?'} frame(s) after ${Math.round((Date.now() - job.startedAt) / 1000)} s. ` +
              'Call cull_photos again with the same arguments to follow it; the figures measured so far are kept.',
            { run: job.run, running: true, done: job.done, total: job.total, elapsedMs: Date.now() - job.startedAt }
          );
        }
        map.delete(key);
        const { result, measured, reused, rendered, copies, from, path } = waited.data;
        const lines = [
          `Cull of ${from}, run "${args.run}": ${measured} frame(s) measured` +
            (reused > 0 ? `, ${reused} taken from the journal` : '') +
            (rendered > 0 ? `, ${rendered} of them rendered because Lightroom had no usable stored preview (each has a new "Export" line in its history)` : '') +
            (copies > 0 ? `; ${copies} virtual ${copies === 1 ? 'copy' : 'copies'} left out` : '') +
            '.',
          ...cullText(result),
          'Nothing was changed in the catalog. Next: look at the finalists of each moment (get_contact_sheet with their ids, in this order), ' +
            'pick one per moment by eye, and one per group of look-alikes. Figures per frame: run_journal get, section "measures", key = the photo id.'
        ];
        return textResult(lines.join('\n'), {
          run: args.run,
          running: false,
          journal: path,
          frames: result.frames,
          measured,
          reused,
          rendered,
          virtualCopiesLeftOut: copies,
          beats: result.beats.map((beat) => ({
            number: beat.number,
            start: beat.start,
            end: beat.end,
            frames: beat.frames,
            moments: beat.moments.map((m) => ({ number: m.number, frames: m.ids.length, finalists: m.finalists, rest: m.rest }))
          })),
          out: result.out,
          doubts: result.doubts,
          alike: result.alike,
          finalists: result.finalists
        });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );

  server.registerTool(
    'run_journal',
    {
      title: 'Run journal',
      description:
        'The memory of a long run (a whole shoot culled, edited and delivered hands-off): a small file per run, kept on disk, that survives a new ' +
        'conversation or a summarized one. Actions: "start" opens the run (or finds it again and says where it stands; "brief" records what the user asked), ' +
        '"get" reads the summary (sections, last log lines) or one section ("key" for one entry of a large section), ' +
        '"set" replaces a section, "merge" adds or replaces entries of a section that is an object (e.g. {"10567": "edited"} in "edits"), ' +
        '"log" adds one line of what was just done, "list" shows the runs. ' +
        '"photo" keeps one record per photo ("photo": its id; "value": the fields to add or replace, null removes one; without "value" it reads the record): what was done to it, and the four fields ' +
        'the delivery gate reads — "dust" (the result of the dust search), "verdict" (what was seen at 1:1 on its critical point), "review" (section 4a) and "open" ' +
        '(a list of what failed and was left or waits for the user; [] when nothing is open, which must be written). Also yours: "panels" (one line per verdict panel left at rest ' +
        'or as the preset set it: why it stays; "transform" says how the horizon or verticals were checked and answers a measured tilt with its figure), "preset" (the preset the edit ' +
        'started from, or "none", when it was not applied through the bridge) and "source" (the raw copy behind a PSD or TIFF). "measured" is the server\'s: review_photos with "run" ' +
        'writes it. export_photos with "run" delivers a photo only when its record is ready. ' +
        'Write to it after every stage and every few photos, and read it first when ' +
        'a conversation resumes, before touching Lightroom. The sections "cull" and "measures" are written by cull_photos. Nothing in Lightroom is changed.',
      inputSchema: z.strictObject({
        action: z.enum(['start', 'get', 'set', 'merge', 'log', 'list', 'photo']),
        run: RunName.optional(),
        photo: PhotoIdSchema.optional().describe('With photo: the id of the photo whose record is read or written.'),
        section: z
          .string()
          .trim()
          .regex(/^[a-z][a-z0-9_]{0,39}$/)
          .optional()
          .describe('Section name: lower-case letters, digits, underscore ("brief", "tiers", "edits", "delivery").'),
        key: z.string().trim().min(1).max(80).optional().describe('With get: one entry of a section that is an object.'),
        value: z.unknown().optional().describe('With set: the new content of the section (any JSON). With merge: an object whose entries are added or replaced.'),
        brief: z.unknown().optional().describe('With start: what the user asked for this run (text or an object). Kept as the section "brief"; an existing brief is not replaced.'),
        line: z.string().trim().min(1).max(400).optional().describe('With log: what was just done, one line.')
      }),
      annotations: { title: 'Run journal', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        if (args.action === 'list') {
          const runs = await listRuns(home);
          return textResult(
            runs.length === 0 ? 'No run yet.' : runs.map((r) => `${r.name}  — last change ${r.updatedAt.slice(0, 16).replace('T', ' ')} UTC; sections: ${r.sections.join(', ') || 'none'}`).join('\n'),
            { runs }
          );
        }
        if (!args.run) throw new LrError('INVALID_PARAMS', `"run" is required with action "${args.action}".`);
        const name = args.run;

        const summary = (run: Awaited<ReturnType<typeof openRun>>['run'], head: string): ReturnType<typeof textResult> => {
          const sections = Object.entries(run.sections).map(([section, value]) => ({ section, chars: JSON.stringify(value)?.length ?? 0 }));
          const brief = run.sections.brief;
          const lines = [
            head,
            `Sections: ${sections.length === 0 ? 'none yet' : sections.map((s) => `${s.section} (${s.chars} characters)`).join(', ')}.`,
            ...(brief === undefined ? [] : [`Brief: ${typeof brief === 'string' ? brief : JSON.stringify(brief)}`]),
            ...(run.log.length === 0 ? [] : ['Last steps:', ...run.log.slice(-15).map((entry) => `  ${entry.at.slice(0, 16).replace('T', ' ')}  ${entry.line}`)])
          ];
          return textResult(lines.join('\n'), { run: run.name, createdAt: run.createdAt, updatedAt: run.updatedAt, sections, brief, log: run.log.slice(-15) });
        };

        if (args.action === 'start') {
          const before = await readRun(home, name);
          const run = await updateRun(home, name, (file) => {
            if (args.brief !== undefined && file.sections.brief === undefined) file.sections.brief = args.brief;
            if (!before) logLine(file, 'Run started.');
          });
          return summary(
            run,
            before
              ? `Run "${run.name}" found again (started ${run.createdAt.slice(0, 10)}): read where it stands before doing anything.` +
                  (args.brief !== undefined && before.sections.brief !== undefined ? ' Its brief was kept; use set on "brief" to change it.' : '')
              : `Run "${run.name}" started.`
          );
        }

        if (args.action === 'get') {
          const run = await readRun(home, name);
          if (!run) throw new LrError('NOT_FOUND', `No run named "${name}" (run_journal list shows the runs; start creates one).`);
          if (!args.section) return summary(run, `Run "${run.name}", last change ${run.updatedAt.slice(0, 16).replace('T', ' ')} UTC.`);
          let value = run.sections[args.section];
          if (value === undefined) throw new LrError('NOT_FOUND', `The run "${name}" has no section "${args.section}" (it has: ${Object.keys(run.sections).join(', ') || 'none'}).`);
          if (args.key !== undefined) {
            if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new LrError('INVALID_PARAMS', `The section "${args.section}" is not an object: read it without "key".`);
            value = (value as Record<string, unknown>)[args.key];
            if (value === undefined) throw new LrError('NOT_FOUND', `The section "${args.section}" has no entry "${args.key}".`);
          }
          const text = JSON.stringify(value, null, 1);
          if (text.length > MAX_SECTION_CHARS) {
            const keys = value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value as object) : [];
            return textResult(
              `The section "${args.section}" is ${text.length} characters, too long to read whole. ` +
                (keys.length > 0 ? `Read one entry with "key"; it has ${keys.length} entries (${keys.slice(0, 12).join(', ')}${keys.length > 12 ? ', …' : ''}).` : 'It is a list: keep large lists as objects keyed by photo id.'),
              { run: run.name, section: args.section, chars: text.length, keys: keys.slice(0, 200) }
            );
          }
          return textResult(`${args.section}${args.key ? `.${args.key}` : ''} of the run "${run.name}":\n${text}`, { run: run.name, section: args.section, key: args.key, value });
        }

        if (args.action === 'log') {
          if (!args.line) throw new LrError('INVALID_PARAMS', '"line" is required with action "log".');
          const line = args.line;
          const run = await updateRun(home, name, (file) => logLine(file, line));
          return textResult(`Noted in the run "${run.name}" (${run.log.length} line(s)).`, { run: run.name, lines: run.log.length });
        }

        if (args.action === 'photo') {
          if (args.photo === undefined) throw new LrError('INVALID_PARAMS', '"photo" (the photo id) is required with action "photo".');
          const id = args.photo;
          let record: PhotoRecord | undefined;
          if (args.value !== undefined) {
            const fields = args.value;
            if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) {
              throw new LrError('INVALID_PARAMS', 'With action "photo", "value" is an object of fields, e.g. {"dust": "12 healed, none left", "open": []}.');
            }
            const entries = fields as Record<string, unknown>;
            const own = Object.keys(entries).filter((field) => SERVER_FIELDS.has(field));
            if (own.length > 0) throw new LrError('INVALID_PARAMS', `"${own.join('", "')}" is written by the server (review_photos, create_snapshot and export_photos with "run"): leave it out.`);
            const open = entries.open;
            if (open !== undefined && open !== null && !(Array.isArray(open) && open.every((item) => typeof item === 'string' && item.trim() !== ''))) {
              throw new LrError('INVALID_PARAMS', '"open" is a list of short sentences, one per thing left or waiting for the user; [] when nothing is open.');
            }
            for (const field of ['dust', 'verdict', 'review']) {
              const text = entries[field];
              if (text !== undefined && text !== null && (typeof text !== 'string' || text.trim() === '')) {
                throw new LrError('INVALID_PARAMS', `"${field}" is a short sentence saying what was found (it is what the delivery gate reads).`);
              }
            }
            const panels = entries.panels;
            if (panels !== undefined && panels !== null) {
              const known = new Set<string>(VERDICT_PANELS);
              const bad =
                typeof panels !== 'object' || Array.isArray(panels)
                  ? ['(not an object)']
                  : Object.entries(panels as Record<string, unknown>)
                      .filter(([group, reason]) => !known.has(group) || (reason !== null && (typeof reason !== 'string' || reason.trim() === '')))
                      .map(([group]) => group);
              if (bad.length > 0) {
                throw new LrError(
                  'INVALID_PARAMS',
                  `"panels" gives one line per panel left at rest or as the preset, keyed by ${[...known].join(', ')} (null removes one); wrong: ${bad.join(', ')}.`
                );
              }
            }
            const preset = entries.preset;
            if (preset !== undefined && preset !== null && (typeof preset !== 'string' || preset.trim() === '')) {
              throw new LrError('INVALID_PARAMS', '"preset" is the name of the preset the edit started from, or "none".');
            }
            const source = entries.source;
            if (source !== undefined && source !== null && !((typeof source === 'number' && Number.isInteger(source)) || (typeof source === 'string' && source.trim() !== ''))) {
              throw new LrError('INVALID_PARAMS', '"source" is the id of the raw copy behind a rendered file (PSD, TIFF).');
            }
            record = await mergePhotoRecord(home, name, id, entries);
          } else {
            const run = await readRun(home, name);
            if (!run) throw new LrError('NOT_FOUND', `No run named "${name}" (run_journal list shows the runs; start creates one).`);
            record = photoRecords(run.sections)[String(id)];
            if (!record) throw new LrError('NOT_FOUND', `The run "${name}" has no record for photo #${id} yet: write one with "value".`);
          }
          const problems = recordProblems(record);
          // The measured review is the server's (review_photos with "run"); whether it is still that of the photo's
          // present settings is checked against Lightroom at the Final and at the export.
          if (record.measured === undefined) problems.push('no measured review (review_photos with "run")');
          const gate =
            problems.length > 0
              ? `Delivery gate: held back — ${problems.join('; ')}.`
              : record.final
                ? `Delivery gate: ready, Final "${record.final.snapshot}" recorded ${record.final.at.slice(0, 16).replace('T', ' ')} UTC (a Develop write since then needs a new one).`
                : 'Delivery gate: the record is ready; the Final snapshot is still to take (create_snapshot with "run"), as the last write before the export.';
          return textResult(`Photo #${id} in the run "${name}":\n${JSON.stringify(record, null, 1)}\n${gate}`, { run: name, photo: id, record, ready: problems.length === 0 && record.final !== undefined, problems });
        }

        // set, merge
        if (!args.section) throw new LrError('INVALID_PARAMS', `"section" is required with action "${args.action}".`);
        if (args.value === undefined) throw new LrError('INVALID_PARAMS', `"value" is required with action "${args.action}".`);
        const reserved = RESERVED.get(args.section);
        if (reserved !== undefined) throw new LrError('INVALID_PARAMS', `The section "${args.section}" ${reserved}.`);
        const section = args.section;
        const value = args.value;
        if (args.action === 'merge' && (value === null || typeof value !== 'object' || Array.isArray(value))) {
          throw new LrError('INVALID_PARAMS', '"merge" takes an object as "value": its entries are added to the section or replace the ones with the same key.');
        }
        let entries = 0;
        const run = await updateRun(home, name, (file) => {
          if (args.action === 'set') {
            file.sections[section] = value;
            return;
          }
          const current = file.sections[section];
          if (current !== undefined && (current === null || typeof current !== 'object' || Array.isArray(current))) {
            throw new LrError('INVALID_PARAMS', `The section "${section}" is not an object: use set to replace it.`);
          }
          const merged = { ...((current ?? {}) as Record<string, unknown>), ...(value as Record<string, unknown>) };
          entries = Object.keys(merged).length;
          file.sections[section] = merged;
        });
        return textResult(
          args.action === 'set' ? `Section "${section}" of the run "${run.name}" written.` : `Section "${section}" of the run "${run.name}" now has ${entries} entries.`,
          { run: run.name, section, ...(args.action === 'merge' ? { entries } : {}) }
        );
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
