/**
 * Render reuse: the last exact render of a photo is kept in the server, per render size, and given
 * again to the previews, stats, regions, guides and 1:1 zoom crops that ask for the same size, until a write through
 * the bridge changes that photo.
 *
 * The cache follows every plugin command (`LrClient.onEvent`): a command that is not known to leave the render alone
 * drops the renders of the photos it names (`id`, `ids`, `items[].id`), or of every photo when it names none it can
 * read, when it goes out and again when it ends, and nothing is kept or given for those photos while it runs (AI
 * masks and Denoise go on in Lightroom after the call that started them). A render that was running while a write
 * reached its photo is not kept. Every connection after the first drops everything: Lightroom takes one client at a
 * time, and the one before (another session server, the Claude app's server) may have changed photos in between; a
 * new plugin token (Lightroom or the plugin started again) is one of those.
 *
 * What the cache cannot see: a change made by hand in Lightroom. `fresh: true` renders again, and a kept render is
 * never older than `RENDER_CACHE.maxAgeMs`.
 */
import type { CommandEvent, LrClient } from './client.js';
import { exportPreviews, type ExportOptions, type PreviewFile } from './previews.js';

export const RENDER_CACHE = {
  /** Bytes of JPEG and TIFF kept: a full-size 33 MP render is about 15–20 MB, a 1600 px one about 0.3 MB. */
  maxBytes: 160 * 1024 * 1024,
  /** Renders kept, all sizes together. */
  maxEntries: 64,
  /** A kept render older than this is rendered again (a hand edit in Lightroom is not seen by the cache). */
  maxAgeMs: 15 * 60_000
};

/**
 * Plugin commands that never change how a photo renders (reads, library metadata, collections, snapshots, exports,
 * new virtual copies). Every other command counts as a write on the photos it names.
 */
export const RENDER_SAFE_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'list_photos',
  'list_collections',
  'list_folders',
  'get_photo_info',
  'select_photos',
  'show_in_lightroom',
  'create_collection',
  'edit_collection',
  'update_collection',
  'crop_info',
  'get_develop_settings',
  'enhance_state',
  'mask_read',
  'list_presets',
  'get_preset',
  'write_preset_file',
  'profile_folders',
  'list_snapshots',
  'create_snapshot',
  'clean_snapshots',
  'create_virtual_copy',
  'export_previews',
  'export_photos',
  'add_to_catalog',
  'set_metadata',
  'set_photo_text',
  'list_keywords',
  'update_keyword',
  'list_metadata_presets',
  'apply_metadata_preset',
  'request_catalog_backup',
  'build_smart_previews'
]);

/** Commands that change how the photos they name render (kept for the record and the tests; unknown commands count too). */
export const RENDER_CHANGING_COMMANDS: ReadonlySet<string> = new Set([
  'apply_settings',
  'apply_preset',
  'auto_adjust',
  'reset_all',
  'paste_settings',
  'mask_write',
  'mask_update_ai',
  'convert_spots',
  'remove_people',
  'remove_reflections',
  'denoise',
  'enhance',
  'restore_snapshot',
  'rotate_photos',
  'remove_from_catalog'
]);

/** Commands whose effect can reach photos they do not name: every kept render is dropped. */
const EVERY_PHOTO_COMMANDS: ReadonlySet<string> = new Set(['remove_from_catalog']);

type PhotoId = number | string;

/** The cache key of a photo id: its local number, or undefined for a UUID (never matched, never kept under it). */
export function photoKey(id: unknown): string | undefined {
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) return String(id);
  if (typeof id === 'string' && /^\d+$/.test(id.trim())) return String(Number(id.trim()));
  return undefined;
}

/**
 * The photos a command names (`id`, `ids`, `items[].id`), as cache keys; undefined when it names none or one that is
 * not a local number (a UUID): then every photo counts as changed.
 */
export function photosOf(payload: Record<string, unknown>): string[] | undefined {
  const named: unknown[] = [];
  if (payload.id !== undefined) named.push(payload.id);
  if (Array.isArray(payload.ids)) named.push(...payload.ids);
  if (Array.isArray(payload.items)) {
    for (const item of payload.items) {
      if (item !== null && typeof item === 'object' && 'id' in item) named.push((item as { id: unknown }).id);
    }
  }
  if (named.length === 0) return undefined;
  const keys: string[] = [];
  for (const id of named) {
    const key = photoKey(id);
    if (key === undefined) return undefined;
    keys.push(key);
  }
  return [...new Set(keys)];
}

/** "jpeg:1600", "jpeg:full", "tiff16:1600": one kept render per photo and variant. */
export function variantOf(options: Pick<ExportOptions, 'maxSize' | 'full' | 'format'>): string {
  return `${options.format ?? 'jpeg'}:${options.full ? 'full' : options.maxSize}`;
}

export interface KeptRender {
  file: PreviewFile & { data: Buffer };
  /** How long ago it was rendered (ms). */
  ageMs: number;
}

interface Entry {
  file: PreviewFile & { data: Buffer };
  madeAt: number;
  photo: string;
  bytes: number;
}

export class RenderCache {
  /** Map order is the use order: the first entry is the least recently used. */
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  /** Increases at every change; `changed` keeps the tick of each photo's last change. */
  private tick = 0;
  private everyChanged = 0;
  private readonly changed = new Map<string, number>();
  /** Writes in flight, per photo and on every photo. */
  private readonly writing = new Map<string, number>();
  private writingEvery = 0;

  constructor(
    private readonly options = RENDER_CACHE,
    private readonly now: () => number = () => Date.now()
  ) {}

  /** Taken before a render starts: `put` refuses the render if the photo changed after it. */
  mark(): number {
    return this.tick;
  }

  get size(): { entries: number; bytes: number } {
    return { entries: this.entries.size, bytes: this.bytes };
  }

  private busy(photo: string): boolean {
    return this.writingEvery > 0 || (this.writing.get(photo) ?? 0) > 0;
  }

  /** The kept render of a photo at this variant, if it is still current. */
  get(id: PhotoId, variant: string): KeptRender | undefined {
    const photo = photoKey(id);
    if (photo === undefined || this.busy(photo)) return undefined;
    const key = `${photo}|${variant}`;
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const ageMs = this.now() - entry.madeAt;
    if (ageMs > this.options.maxAgeMs) {
      this.remove(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { file: entry.file, ageMs };
  }

  /**
   * Keeps an exact render (`source` "render", with data) taken after `mark`; refused when a write reached the photo
   * since, or is still running on it. Returns whether it was kept.
   */
  put(file: PreviewFile, variant: string, mark: number): boolean {
    const photo = photoKey(file.id);
    if (photo === undefined || !file.data || file.source !== 'render') return false;
    if (this.busy(photo) || Math.max(this.everyChanged, this.changed.get(photo) ?? 0) > mark) return false;
    const bytes = file.data.length;
    if (bytes > this.options.maxBytes) return false;
    const key = `${photo}|${variant}`;
    this.remove(key);
    this.entries.set(key, { file: file as Entry['file'], madeAt: this.now(), photo, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.options.maxEntries || this.bytes > this.options.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    return true;
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  /** Drops the kept renders of these photos (of every photo without ids). */
  invalidate(ids?: readonly PhotoId[]): void {
    this.tick += 1;
    const photos = ids?.map(photoKey);
    if (!photos || photos.some((p) => p === undefined)) {
      this.everyChanged = this.tick;
      this.changed.clear();
      this.entries.clear();
      this.bytes = 0;
      return;
    }
    const set = new Set(photos as string[]);
    for (const photo of set) this.changed.set(photo, this.tick);
    for (const [key, entry] of [...this.entries]) if (set.has(entry.photo)) this.remove(key);
  }

  /** Follows the plugin commands: see the head of this file. */
  observe(event: CommandEvent): void {
    if (event.phase === 'connected') {
      if (event.again || event.restarted) this.invalidate();
      return;
    }
    if (RENDER_SAFE_COMMANDS.has(event.name)) return;
    // A dry run (or a detection only) writes nothing, by the plugin's convention.
    if (event.payload.dryRun === true || event.payload.detectOnly === true) return;
    const photos = EVERY_PHOTO_COMMANDS.has(event.name) ? undefined : photosOf(event.payload);
    const step = event.phase === 'send' ? 1 : -1;
    if (photos === undefined) {
      this.writingEvery = Math.max(0, this.writingEvery + step);
    } else {
      for (const photo of photos) {
        const count = Math.max(0, (this.writing.get(photo) ?? 0) + step);
        if (count === 0) this.writing.delete(photo);
        else this.writing.set(photo, count);
      }
    }
    this.invalidate(photos);
  }
}

/** A preview file, and whether it is a kept render (and how old). */
export interface RenderedFile extends PreviewFile {
  kept?: boolean;
  ageMs?: number;
}

/**
 * `exportPreviews` through the cache: exact renders already kept are given again (unless `fresh`), the others are
 * rendered in one call and kept. Stored previews (`mode: "cache"`) always go to Lightroom.
 */
export async function renderPreviews(
  client: LrClient,
  home: string,
  cache: RenderCache | undefined,
  ids: PhotoId[],
  options: ExportOptions,
  fresh = false
): Promise<RenderedFile[]> {
  if (!cache || options.mode !== 'render') return exportPreviews(client, home, ids, options);
  const variant = variantOf(options);
  const out: Array<RenderedFile | undefined> = ids.map((id) => {
    if (fresh) return undefined;
    const kept = cache.get(id, variant);
    return kept ? { ...kept.file, kept: true, ageMs: kept.ageMs } : undefined;
  });
  const missing = ids.filter((_, index) => out[index] === undefined);
  if (missing.length > 0) {
    const mark = cache.mark();
    const pool = await exportPreviews(client, home, missing, options);
    out.forEach((file, index) => {
      if (file !== undefined) return;
      // Matched by local number; a UUID (or an id the plugin answered under another form) takes the next one in order.
      const key = photoKey(ids[index]);
      const at = key === undefined ? -1 : pool.findIndex((f) => photoKey(f.id) === key);
      const [rendered] = pool.splice(Math.max(0, at), 1);
      if (rendered) {
        cache.put(rendered, variant, mark);
        out[index] = rendered;
      }
    });
  }
  return out.filter((file): file is RenderedFile => file !== undefined);
}

/** "the render kept from 40 s ago (nothing changed through the bridge since; fresh: true renders again)". */
export function keptText(file: RenderedFile): string {
  const age = Math.max(0, Math.round((file.ageMs ?? 0) / 1000));
  const when = age < 90 ? `${age} s` : `${Math.round(age / 60)} min`;
  return `the exact render kept from ${when} ago (nothing changed through the bridge since; fresh: true renders again)`;
}
