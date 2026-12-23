/**
 * The journal of a run: one JSON file per run in `<home>/runs/`, so a long hands-off run (a whole shoot) survives a
 * new conversation, a summarized context or a restart of the server. It holds the brief, the cull, who is in which
 * tier, what is edited and delivered, and a short log. Only files of that folder are ever read or written.
 */
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LrError } from '../lr/errors.js';

export interface RunFile {
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Named parts of the run ("brief", "cull", "tiers", "edits", "delivery"…): any JSON value. */
  sections: Record<string, unknown>;
  /** What happened, oldest first. */
  log: Array<{ at: string; line: string }>;
}

const MAX_LOG = 400;

export function runsDir(home: string): string {
  return join(home, 'runs');
}

/** "Coast 31/07 – autopilot" → "coast-31-07-autopilot": the file name of a run. */
export function runSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  if (slug === '') throw new LrError('INVALID_PARAMS', `"${name}" is not a run name: give a few plain words, e.g. "Coast 31-07".`);
  return slug;
}

const pathOf = (home: string, name: string): string => join(runsDir(home), `${runSlug(name)}.json`);

export async function readRun(home: string, name: string): Promise<RunFile | undefined> {
  let text: string;
  try {
    text = await readFile(pathOf(home, name), 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Partial<RunFile>;
    return {
      name: typeof parsed.name === 'string' ? parsed.name : name,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      sections: parsed.sections && typeof parsed.sections === 'object' ? (parsed.sections as Record<string, unknown>) : {},
      log: Array.isArray(parsed.log) ? parsed.log : []
    };
  } catch {
    throw new LrError('INTERNAL', `The journal of the run "${name}" cannot be read (${pathOf(home, name)} is not valid JSON).`);
  }
}

/** Writes the whole file through a temporary one, so a crash never leaves half a journal. */
export async function writeRun(home: string, run: RunFile): Promise<string> {
  const path = pathOf(home, run.name);
  await mkdir(runsDir(home), { recursive: true });
  run.updatedAt = new Date().toISOString();
  if (run.log.length > MAX_LOG) run.log = run.log.slice(-MAX_LOG);
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(run, null, 1), 'utf8');
  await rename(temp, path);
  return path;
}

/** The run as it is on disk, or a new empty one (not written yet). */
export async function openRun(home: string, name: string): Promise<{ run: RunFile; existed: boolean }> {
  const found = await readRun(home, name);
  if (found) return { run: found, existed: true };
  const now = new Date().toISOString();
  return { run: { name, createdAt: now, updatedAt: now, sections: {}, log: [] }, existed: false };
}

/** Changes a run under a per-run queue, so two tool calls never write over each other. */
const queues = new Map<string, Promise<unknown>>();
export async function updateRun(home: string, name: string, change: (run: RunFile) => void): Promise<RunFile> {
  const key = pathOf(home, name);
  const next = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const { run } = await openRun(home, name);
    change(run);
    await writeRun(home, run);
    return run;
  });
  queues.set(
    key,
    next.catch(() => undefined)
  );
  return next;
}

export function logLine(run: RunFile, line: string): void {
  run.log.push({ at: new Date().toISOString(), line });
}

export async function listRuns(home: string): Promise<Array<{ name: string; updatedAt: string; sections: string[] }>> {
  let files: string[];
  try {
    files = await readdir(runsDir(home));
  } catch {
    return [];
  }
  const runs: Array<{ name: string; updatedAt: string; sections: string[] }> = [];
  for (const file of files.filter((f) => f.endsWith('.json'))) {
    try {
      const parsed = JSON.parse(await readFile(join(runsDir(home), file), 'utf8')) as Partial<RunFile>;
      if (typeof parsed.name !== 'string') continue;
      runs.push({ name: parsed.name, updatedAt: parsed.updatedAt ?? '', sections: Object.keys(parsed.sections ?? {}) });
    } catch {
      // not a journal: leave it alone
    }
  }
  return runs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
