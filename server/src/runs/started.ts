/**
 * The preset each photo's edit started from, as the bridge applied it (apply_preset, edit_photo): a small JSON file
 * in the shared folder, so the delivery gate can tell a panel worked for the picture from one left as the preset set
 * it, without the agent having to say which preset it was. A record's own "preset" field wins over it (a copy synced
 * from a finished reference never had a preset applied through the bridge).
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Past this many photos the highest ids (the newest photos) are kept. */
const MAX_ENTRIES = 5000;

export function startedPath(home: string): string {
  return join(home, 'started-from.json');
}

/** Photo id → preset name; an unreadable or missing file is an empty list. */
export function readStarted(home: string): Record<string, string> {
  const file = startedPath(home);
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { photos?: unknown };
    const photos = parsed.photos !== null && typeof parsed.photos === 'object' && !Array.isArray(parsed.photos) ? (parsed.photos as Record<string, unknown>) : {};
    return Object.fromEntries(Object.entries(photos).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** Notes that `preset` was applied to these photos (the last one applied is the one the edit started from). */
export async function recordStarted(home: string, ids: ReadonlyArray<number | string>, preset: string): Promise<void> {
  if (ids.length === 0 || preset.trim() === '') return;
  const next = queue.then(async () => {
    const photos = readStarted(home);
    for (const id of ids) photos[String(id)] = preset;
    const kept = Object.fromEntries(Object.entries(photos).slice(-MAX_ENTRIES));
    if (!existsSync(home)) mkdirSync(home, { recursive: true });
    await writeFile(startedPath(home), JSON.stringify({ photos: kept }, null, 1), 'utf8');
  });
  queue = next.catch(() => undefined);
  await next;
}
