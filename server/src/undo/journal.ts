/**
 * Per-photo undo, part 1: what the server remembers of its own writes.
 *
 * For each plugin command that changed a photo's Develop settings the journal keeps, per photo, the keys that changed
 * with their value just before and just after (`UndoRecorder` reads both). `undo_last_write` writes the "before"
 * values back, newest step first, and only when the photo still holds the recorded "after" values.
 *
 * One step is one tool call: `edit_photo` sends up to five commands, and one undo takes all five back. A command the
 * bridge cannot take back (AI Denoise, a removal Lightroom computes, a write that did not report) is kept as a mark
 * the undo stops at.
 *
 * Lightroom's own `LrUndo.undo()` is not used: it undoes the last history state of the whole application, takes no
 * photo and returns no label, so with several agents writing side by side it would undo somebody else's edit.
 */

export const UNDO = {
  /** Recorded commands kept per photo (a tool call is one to five commands). */
  maxEntries: 20,
  /** Steps (tool calls) one undo may take back. */
  maxSteps: 5,
  /** Photos followed at once; the photo written longest ago leaves first. */
  maxPhotos: 400,
  /** JSON bytes of all kept values (a mask table with brush strokes can be several hundred KB). */
  maxBytes: 96 * 1024 * 1024,
  /** Two numbers closer than this are the same stored value. */
  tolerance: 1e-6
};

/** The key of the masks table: written whole, through `mask_write`. */
export const MASKS_KEY = 'MaskGroupBasedCorrections';
/** The key of the spots table: written whole, through `apply_settings`. */
export const SPOTS_KEY = 'RetouchAreas';

export type Settings = Record<string, unknown>;

/** One key of one command: `undefined` means the key was not in the photo's settings. */
export interface Change {
  before: unknown;
  after: unknown;
}

export interface UndoEntry {
  seq: number;
  /** Tool call the command belonged to: the entries of one call are one step. */
  call: number;
  tool?: string;
  command: string;
  historyName?: string;
  at: number;
  /** Set on a mark: why the undo cannot go past this command. */
  barrier?: string;
  changes: Record<string, Change>;
  bytes: number;
}

export interface UndoStep {
  call: number;
  tool?: string;
  at: number;
  /** Oldest first. */
  entries: UndoEntry[];
  barrier?: string;
  /** Part of this step already left the ring. */
  truncated: boolean;
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value as object).length === 0;
}

/**
 * Whether two stored values are the same. An absent key, an empty list and an empty table are one value: the plugin
 * encodes an empty Lua table as `[]`, and Lightroom returns an empty table for a list setting that was never used.
 */
export function sameStored(a: unknown, b: unknown): boolean {
  if (isEmpty(a) && isEmpty(b)) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= UNDO.tolerance * Math.max(1, Math.abs(a), Math.abs(b));
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameStored(item, b[index]));
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ra = a as Settings;
    const rb = b as Settings;
    const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
    for (const key of keys) {
      if (!sameStored(ra[key], rb[key])) return false;
    }
    return true;
  }
  return a === b;
}

/** The keys whose stored value differs between two reads of a photo's settings. */
export function diffSettings(before: Settings, after: Settings): Record<string, Change> {
  const changes: Record<string, Change> = {};
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!sameStored(before[key], after[key])) changes[key] = { before: before[key], after: after[key] };
  }
  return changes;
}

export interface UndoPlan {
  /** Every key the steps changed. */
  keys: string[];
  /** The value each key goes back to (`undefined`: the key was absent). */
  target: Record<string, unknown>;
  /** The value each key must hold now for the undo to be safe. */
  expected: Record<string, unknown>;
  /** Keys whose recorded values do not chain from one step to the next: something changed them in between. */
  broken: string[];
}

/** What undoing `steps` (newest first) means, key by key. */
export function planUndo(steps: readonly UndoStep[]): UndoPlan {
  const target: Record<string, unknown> = {};
  const expected: Record<string, unknown> = {};
  const seen = new Set<string>();
  const broken = new Set<string>();
  // Newest command first: the first time a key is met gives what the photo must hold now, the last its way back.
  const entries = steps.flatMap((step) => [...step.entries].reverse());
  for (const entry of entries) {
    for (const [key, change] of Object.entries(entry.changes)) {
      if (!seen.has(key)) {
        seen.add(key);
        expected[key] = change.after;
      } else if (!sameStored(change.after, target[key])) {
        broken.add(key);
      }
      target[key] = change.before;
    }
  }
  return { keys: [...seen], target, expected, broken: [...broken] };
}

interface PhotoRing {
  entries: UndoEntry[];
  /** Call of the newest entry that left the ring: a step of that call is incomplete. */
  evictedCall?: number;
}

function sizeOf(changes: Record<string, Change>): number {
  return Buffer.byteLength(JSON.stringify(changes) ?? '', 'utf8');
}

export class UndoJournal {
  /** Map order is the write order: the first photo is the one written longest ago. */
  private readonly rings = new Map<string, PhotoRing>();
  private bytes = 0;
  private seq = 0;
  readonly startedAt: number;

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAt = this.now();
  }

  private ring(photo: string): PhotoRing {
    let ring = this.rings.get(photo);
    if (ring) this.rings.delete(photo);
    else ring = { entries: [] };
    this.rings.set(photo, ring);
    return ring;
  }

  private push(photo: string, entry: Omit<UndoEntry, 'seq' | 'at' | 'bytes'>): void {
    const ring = this.ring(photo);
    const full: UndoEntry = { ...entry, seq: ++this.seq, at: this.now(), bytes: sizeOf(entry.changes) };
    ring.entries.push(full);
    this.bytes += full.bytes;
    while (ring.entries.length > UNDO.maxEntries) this.evict(ring);
    this.trim(photo);
  }

  private evict(ring: PhotoRing): void {
    const gone = ring.entries.shift();
    if (!gone) return;
    this.bytes -= gone.bytes;
    ring.evictedCall = gone.call;
  }

  /** Keeps the whole journal under its limits: the photos written longest ago go first, the current one last. */
  private trim(current: string): void {
    while (this.rings.size > UNDO.maxPhotos || this.bytes > UNDO.maxBytes) {
      const oldest = this.rings.keys().next().value;
      if (oldest === undefined) return;
      if (oldest === current) {
        const ring = this.rings.get(current) as PhotoRing;
        if (ring.entries.length <= 1) return;
        this.evict(ring);
        continue;
      }
      this.forget(oldest);
    }
  }

  /** Records what one command changed on one photo. Nothing is kept when nothing changed. */
  record(photo: string, entry: { call: number; tool?: string; command: string; historyName?: string; changes: Record<string, Change> }): void {
    if (Object.keys(entry.changes).length === 0) return;
    this.push(photo, entry);
  }

  /** Records a command the undo cannot take back, or cannot vouch for: the undo of this photo stops there. */
  mark(photo: string, entry: { call: number; tool?: string; command: string; reason: string }): void {
    this.push(photo, { call: entry.call, tool: entry.tool, command: entry.command, barrier: entry.reason, changes: {} });
  }

  /** The recorded steps of a photo, newest first. */
  steps(photo: string): UndoStep[] {
    const ring = this.rings.get(photo);
    if (!ring) return [];
    const steps: UndoStep[] = [];
    for (let i = ring.entries.length - 1; i >= 0; i--) {
      const entry = ring.entries[i] as UndoEntry;
      const last = steps[steps.length - 1];
      if (last && last.call === entry.call) {
        last.entries.unshift(entry);
        last.at = entry.at;
        last.tool ??= entry.tool;
        last.barrier ??= entry.barrier;
      } else {
        steps.push({ call: entry.call, tool: entry.tool, at: entry.at, entries: [entry], barrier: entry.barrier, truncated: false });
      }
    }
    const oldest = steps[steps.length - 1];
    if (oldest && ring.evictedCall === oldest.call) oldest.truncated = true;
    return steps;
  }

  /** Whether commands recorded before the oldest kept one have left the ring. */
  hasOlder(photo: string): boolean {
    return this.rings.get(photo)?.evictedCall !== undefined;
  }

  /** Takes the newest `count` steps out (they were undone). */
  drop(photo: string, count: number): void {
    const ring = this.rings.get(photo);
    if (!ring) return;
    const calls = new Set(this.steps(photo).slice(0, count).map((step) => step.call));
    ring.entries = ring.entries.filter((entry) => {
      if (!calls.has(entry.call)) return true;
      this.bytes -= entry.bytes;
      return false;
    });
  }

  /** Forgets one photo (it left the catalog). */
  forget(photo: string): void {
    const ring = this.rings.get(photo);
    if (!ring) return;
    for (const entry of ring.entries) this.bytes -= entry.bytes;
    this.rings.delete(photo);
  }

  /** Forgets everything (a command changed photos the record could not follow). */
  clear(): void {
    this.rings.clear();
    this.bytes = 0;
  }

  get size(): { photos: number; bytes: number } {
    return { photos: this.rings.size, bytes: this.bytes };
  }
}
