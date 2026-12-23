/**
 * build_delivery: the files that make a run's delivery folder explain itself, written from the run's
 * journal and the files already exported into that folder. No Lightroom call.
 *
 * - README.txt: the note, read cold a month later (what is final and where, counts, the sequence, the heroes with
 *   their sentence, what each photo lost beyond dust, what is open, how to see a before / after, superseded folders).
 * - contact-sheet.jpg: the files of the publish folder, numbered in their order.
 * - EDIT-LOG.csv: one line per removal beyond dust.
 *
 * Only inside a folder under the bridge's export folder; a file already there is never replaced: the new one gets
 * " 2", " 3"… and the answer says so.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, normalize } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { buildContactSheet } from '../image/contact-sheet.js';
import { LrError } from '../lr/errors.js';
import { photoRecords, recordProblems, type PhotoRecord } from '../runs/gate.js';
import { readRun } from '../runs/journal.js';
import { errorResult, textResult, type ToolContext } from './context.js';
import { defaultExportParent } from './export.js';
import { isInside } from './ps-documents.js';

const IMAGE = new Set(['.jpg', '.jpeg']);
const MAX_SHEET = 60;

export interface Removal {
  what: string;
  share?: string | number;
  method?: string;
  generative?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const text = (value: unknown): string => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value));

/** The removals of a record: "removed" as a list of objects or of sentences. */
export function removalsOf(record: PhotoRecord): Removal[] {
  const list = record.removed;
  if (!Array.isArray(list)) return [];
  return list
    .map((item): Removal | undefined => {
      if (typeof item === 'string' && item.trim() !== '') return { what: item.trim() };
      const r = asRecord(item);
      if (typeof r.what !== 'string' || r.what.trim() === '') return undefined;
      return {
        what: r.what.trim(),
        ...(typeof r.share === 'string' || typeof r.share === 'number' ? { share: r.share } : {}),
        ...(typeof r.method === 'string' ? { method: r.method } : {}),
        ...(typeof r.generative === 'boolean' ? { generative: r.generative } : {})
      };
    })
    .filter((r): r is Removal => r !== undefined);
}

const csvCell = (value: string): string => (/[",\n;]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);

/** EDIT-LOG.csv: file, photo, copy, what was removed, share of the frame, method, generative. */
export function editLog(records: Record<string, PhotoRecord>, folder: string): { csv: string; lines: number; generative: number } {
  const rows = [['file', 'photo', 'copy', 'removed', 'share', 'method', 'generative']];
  let generative = 0;
  for (const [id, record] of Object.entries(records)) {
    const file = deliveredIn(record, folder)[0];
    if (!file) continue;
    for (const r of removalsOf(record)) {
      if (r.generative) generative += 1;
      rows.push([basename(file), `#${id}`, text(record.copy), r.what, r.share === undefined ? '' : String(r.share), r.method ?? '', r.generative === undefined ? '' : r.generative ? 'yes' : 'no']);
    }
  }
  return { csv: `${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, lines: rows.length - 1, generative };
}

/** The files of this folder (or its subfolders) a record says the photo became. */
export function deliveredIn(record: PhotoRecord, folder: string): string[] {
  const paths = new Set<string>();
  const list = Array.isArray(record.deliveries) ? record.deliveries : [];
  for (const entry of [...list, record.delivered]) {
    const path = asRecord(entry).path;
    if (typeof path === 'string' && isInside(path, folder)) paths.add(path);
  }
  return [...paths];
}

/** A free name beside `wanted`: "README.txt", then "README 2.txt"… */
export function freeName(wanted: string): string {
  if (!existsSync(wanted)) return wanted;
  const ext = extname(wanted);
  const stem = wanted.slice(0, wanted.length - ext.length);
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem} ${n}${ext}`;
    if (!existsSync(candidate)) return candidate;
  }
  throw new LrError('INVALID_PARAMS', `Too many files named like ${basename(wanted)} in ${dirname(wanted)}.`);
}

function jpegsIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => IMAGE.has(extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
    .map((name) => join(dir, name));
}

/** The note. Every part comes from the journal; what it does not hold is said, never guessed. */
export function deliveryNote(input: {
  run: string;
  folder: string;
  sections: Record<string, unknown>;
  records: Record<string, PhotoRecord>;
  sheet: string[];
  superseded: string[];
  intro?: string;
}): string {
  const { run, folder, sections, records } = input;
  const out: string[] = [];
  const line = (s = ''): void => {
    out.push(s);
  };
  line(`${run} - delivery`);
  line(`Written ${new Date().toISOString().slice(0, 10)} by the Claude Lightroom Bridge (build_delivery), from the run's journal.`);
  if (input.intro) {
    line();
    line(input.intro);
  }
  line();
  line('WHERE THINGS ARE');
  const subfolders = existsSync(folder) ? readdirSync(folder).filter((name) => statSync(join(folder, name)).isDirectory()) : [];
  for (const sub of subfolders) line(`  ${sub}\\  ${jpegsIn(join(folder, sub)).length || readdirSync(join(folder, sub)).length} file(s)`);
  if (subfolders.length === 0) line('  (no subfolder yet)');
  line('  In Lightroom: the collection set named after the run ("1 Selects", "1b Story", "2 Publish set", "3 Heroes", "Runners-up", "Rejects", "Sources").');
  line('  Labels: yellow = your call, red = has a Photoshop version, purple = delivered. Stars: 5 hero, 4 publish set, 3 select, 1 runner-up.');
  line('  PSD masters sit beside their raws, stacked on them; their Develop panels (Lens Corrections included) are empty because the edit is in their pixels. The raw copy behind each is in "Sources".');

  const counts = asRecord(sections.counts);
  if (Object.keys(counts).length > 0) {
    line();
    line('COUNTS');
    for (const [key, value] of Object.entries(counts)) line(`  ${key}: ${text(value)}`);
  }

  const sequence = sections.sequence;
  if (Array.isArray(sequence) && sequence.length > 0) {
    line();
    line('SEQUENCE');
    sequence.forEach((entry, i) => {
      const e = asRecord(entry);
      const id = e.id ?? e.photo ?? entry;
      const why = [e.file, e.beat, e.why].filter((v) => v !== undefined).map(text).join(' - ');
      line(`  ${String(i + 1).padStart(2, '0')}  #${text(id)}${why ? `  ${why}` : ''}`);
    });
  } else if (input.sheet.length > 0) {
    line();
    line('SEQUENCE (the files of the publish folder, in order; the journal holds no "sequence" section)');
    input.sheet.forEach((file, i) => line(`  ${String(i + 1).padStart(2, '0')}  ${basename(file)}`));
  }

  const heroes = Object.entries(records).filter(([, r]) => typeof r.concept === 'string' && r.concept !== '');
  if (heroes.length > 0) {
    line();
    line('HEROES');
    for (const [id, r] of heroes) line(`  #${id}${r.copy ? ` "${text(r.copy)}"` : ''}: ${text(r.concept)}`);
  }

  const touched = Object.entries(records).filter(([, r]) => removalsOf(r).length > 0);
  if (touched.length > 0) {
    line();
    line('WHAT EACH PHOTO LOST BEYOND DUST (details in EDIT-LOG.csv)');
    for (const [id, r] of touched) {
      const removals = removalsOf(r);
      const gen = removals.filter((x) => x.generative).length;
      line(`  #${id}: ${removals.map((x) => x.what).join('; ')}${gen > 0 ? ` (${gen} generative fill${gen > 1 ? 's' : ''})` : ''}`);
    }
  }

  line();
  line('WHAT IS OPEN');
  const decisions = sections.decisions;
  if (Array.isArray(decisions) && decisions.length > 0) for (const d of decisions) line(`  Your call: ${text(d)}`);
  const held = Object.entries(records).filter(([, r]) => recordProblems(r).length > 0 && deliveredIn(r, folder).length === 0);
  for (const [id, r] of held) line(`  #${id} held back: ${recordProblems(r).join('; ')}`);
  if ((!Array.isArray(decisions) || decisions.length === 0) && held.length === 0) line('  Nothing open in the journal.');

  line();
  line('HOW TO SEE A BEFORE / AFTER');
  line('  On a virtual copy: Develop > Snapshots, right-click "Claude - 0 as shot - <copy name>", Copy Snapshot Settings to Before; then \\ shows as shot against final.');
  line('  On a PSD: compare it with its raw copy in "Sources" (select both, N for Survey or C for Compare).');
  line('  To undo the run: its virtual copies and its collection set are all it added; the masters were never edited.');

  if (input.superseded.length > 0) {
    line();
    line('SUPERSEDED DELIVERIES (the bridge never moves or deletes them: delete them yourself once this one is checked)');
    for (const s of input.superseded) line(`  ${s}`);
  }
  return `${out.join('\r\n')}\r\n`;
}

export function registerDeliveryTools(server: McpServer, ctx: ToolContext): void {
  const home = ctx.config.home;
  server.registerTool(
    'build_delivery',
    {
      title: 'Build a delivery folder',
      description:
        'Writes the files that make a run\'s delivery folder explain itself, from the run\'s journal and the files already exported there: ' +
        'README.txt (what is final and where, counts, the sequence, the heroes with their sentence, what each photo lost beyond dust, what is open, how to see a before / after, ' +
        'the superseded deliveries), contact-sheet.jpg (the JPEG files of the publish subfolder, numbered in their order) and EDIT-LOG.csv (one line per removal beyond dust: ' +
        'file, photo, copy, what, share, method, generative). Run it after the last export_photos with "run". It reads the photo records of run_journal "photo" ' +
        '(fields "copy", "concept" for a hero, "removed": a list of {what, share, method, generative}) and the sections "sequence", "counts" and "decisions" when they exist. ' +
        'Only in a folder under the bridge export folder; a file already there is never replaced (a new one gets " 2"). Nothing in Lightroom is read or changed.',
      inputSchema: z.strictObject({
        run: z.string().trim().min(1).max(60).describe('Name of the run (run_journal).'),
        folder: z.string().trim().min(3).max(400).describe('Full path of the run\'s delivery folder (the "parent" given to export_photos).'),
        publish: z.string().trim().min(1).max(80).default('2 Publish').describe('Subfolder whose files make the contact sheet, in name order.'),
        intro: z.string().trim().max(2000).optional().describe('A paragraph for the top of the note (the shoot, the date, what was asked).')
      }),
      annotations: { title: 'Build a delivery folder', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
    },
    async (args) => {
      try {
        if (!isAbsolute(args.folder)) throw new LrError('INVALID_PARAMS', `Give the full path of the delivery folder (got "${args.folder}").`);
        const folder = normalize(args.folder);
        const root = defaultExportParent();
        if (!isInside(folder, root)) throw new LrError('NOT_ALLOWED', `The delivery folder must be inside the bridge export folder ${root}.`);
        if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new LrError('FILE_MISSING', `No folder at ${folder}: export into it first (export_photos with "parent").`);
        const run = await readRun(home, args.run);
        if (!run) throw new LrError('NOT_FOUND', `No run named "${args.run}" (run_journal list shows the runs).`);
        const records = photoRecords(run.sections);

        const written: string[] = [];
        const renamed: string[] = [];
        const write = async (name: string, data: string | Buffer): Promise<string> => {
          const wanted = join(folder, name);
          const path = freeName(wanted);
          if (path !== wanted) renamed.push(basename(path));
          await writeFile(path, data);
          written.push(path);
          return path;
        };

        const lines: string[] = [];
        const sheetFiles = jpegsIn(join(folder, args.publish)).slice(0, MAX_SHEET);
        if (sheetFiles.length > 0) {
          const sheet = await buildContactSheet(await Promise.all(sheetFiles.map(async (file, i) => ({ number: i + 1, image: await readFile(file) }))));
          await write('contact-sheet.jpg', sheet.data);
          lines.push(`Contact sheet of ${sheetFiles.length} file(s) from "${args.publish}", numbered in name order.`);
        } else {
          lines.push(`No contact sheet: "${args.publish}" holds no JPEG file.`);
        }

        const log = editLog(records, folder);
        await write('EDIT-LOG.csv', log.csv);
        lines.push(
          log.lines > 0
            ? `Edit log: ${log.lines} removal(s) beyond dust, ${log.generative} generative.`
            : 'Edit log written with no line: no delivered photo has "removed" in its record (say so in the report if that is wrong).'
        );

        const parent = dirname(folder);
        const stem = basename(folder).replace(/ - delivery.*$/i, '');
        const superseded = existsSync(parent)
          ? readdirSync(parent)
              .filter((name) => name !== basename(folder) && name.toLowerCase().startsWith(stem.toLowerCase()) && statSync(join(parent, name)).isDirectory())
              .map((name) => join(parent, name))
          : [];
        const note = deliveryNote({ run: run.name, folder, sections: run.sections, records, sheet: sheetFiles, superseded, ...(args.intro ? { intro: args.intro } : {}) });
        await write('README.txt', note);
        const held = Object.values(records).filter((r) => recordProblems(r).length > 0 && deliveredIn(r, folder).length === 0).length;
        lines.push(`Note written${held > 0 ? `; it lists ${held} photo(s) held back` : ''}${superseded.length > 0 ? ` and ${superseded.length} older folder(s) of the same shoot as superseded` : ''}.`);
        if (renamed.length > 0) lines.push(`Files already there were kept; the new ones are ${renamed.join(', ')}.`);
        lines.unshift(`Delivery folder ${folder}:`);
        lines.push('Before / after pairs as files are not made here (they need renders): send compare_photos images in the report.');
        return textResult(lines.join('\n'), { folder, written, renamed, sheet: sheetFiles.length, editLog: log.lines, generative: log.generative, held, superseded });
      } catch (error) {
        return errorResult(error, ctx.log);
      }
    }
  );
}
