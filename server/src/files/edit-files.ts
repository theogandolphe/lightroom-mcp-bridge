/**
 * The files the bridge itself wrote beside original photos (export_photos with next_to_original: a PSD or TIFF
 * master in the folder of its raw, as Lightroom's own Edit In does). Photoshop opens and saves by path only inside
 * the bridge's export folder; these files are the one exception, and only because the bridge made them. The list is
 * a small JSON file in the shared folder, so it holds across servers and restarts. Nothing is ever taken off it:
 * a file that no longer exists is simply not opened.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

/** Kinds Photoshop may work on in place (the export writes JPEG files there too: those are never opened). */
const EDITABLE = new Set(['.psd', '.psb', '.tif', '.tiff']);
/** The list is kept short of unbounded growth: the newest entries win. */
const MAX_ENTRIES = 5000;

export function editFilesPath(home: string): string {
  return join(home, 'edit-files.json');
}

function key(path: string): string {
  return normalize(path).toLowerCase();
}

/** The recorded paths, as written; an unreadable or missing list is an empty one. */
export function readEditFiles(home: string): string[] {
  const file = editFilesPath(home);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { files?: unknown };
    return Array.isArray(parsed.files) ? parsed.files.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/** True when the bridge wrote `path` beside an original (case-insensitive, as on Windows). */
export function isEditFile(home: string, path: string): boolean {
  if (!EDITABLE.has(extname(path).toLowerCase())) return false;
  const wanted = key(path);
  return readEditFiles(home).some((entry) => key(entry) === wanted);
}

/** Adds the PSD and TIFF files among `paths` to the list; returns how many were new. */
export async function recordEditFiles(home: string, paths: string[]): Promise<number> {
  const fresh = paths.filter((path) => EDITABLE.has(extname(path).toLowerCase())).map((path) => normalize(path));
  if (fresh.length === 0) return 0;
  const known = readEditFiles(home);
  const seen = new Set(known.map(key));
  const added = fresh.filter((path) => !seen.has(key(path)) && seen.add(key(path)));
  if (added.length === 0) return 0;
  if (!existsSync(home)) mkdirSync(home, { recursive: true });
  const files = [...known, ...added].slice(-MAX_ENTRIES);
  await writeFile(editFilesPath(home), JSON.stringify({ files }, null, 1), 'utf8');
  return added.length;
}
