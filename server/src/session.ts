/**
 * Editing session: remembers which photos already got their automatic "before" snapshot.
 *
 * A session starts with the server and starts over after 30 minutes without a write, so each working
 * session leaves one snapshot per photo it touched, taken before the first change.
 *
 * Virtual copies made in the session get none: a master shares its snapshot list with
 * its copies, so every fresh copy used to add a line to the master's list, and a fresh copy has nothing to go back
 * to that a new copy of the master would not give.
 */
export const SESSION_IDLE_MS = 30 * 60_000;
/** "Before" previews kept in memory (a 1600 px JPEG is about 300 KB). */
export const MAX_BEFORES = 40;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export class EditSession {
  private readonly done = new Set<string>();
  /** Virtual copies made in this session: no automatic snapshot. */
  private readonly fresh = new Set<string>();
  private readonly befores = new Map<string, Buffer>();
  private lastWrite = 0;

  constructor(
    private readonly idleMs = SESSION_IDLE_MS,
    private readonly now: () => number = () => Date.now()
  ) {}

  private expire(): void {
    if (this.lastWrite !== 0 && this.now() - this.lastWrite > this.idleMs) {
      this.done.clear();
      this.fresh.clear();
      this.befores.clear();
      this.lastWrite = 0;
    }
  }

  /**
   * Keeps the first exact preview of a photo rendered before this session changed it: the "before" image of
   * compare_photos. Ignored once the photo was changed or already has one; at most MAX_BEFORES photos are kept.
   */
  rememberBefore(id: number | string, jpeg: Buffer): void {
    this.expire();
    const key = String(id);
    if (this.done.has(key) || this.befores.has(key)) return;
    if (this.befores.size >= MAX_BEFORES) {
      const oldest = this.befores.keys().next().value;
      if (oldest !== undefined) this.befores.delete(oldest);
    }
    this.befores.set(key, jpeg);
  }

  /** The preview kept by rememberBefore, if any. */
  before(id: number | string): Buffer | undefined {
    this.expire();
    return this.befores.get(String(id));
  }

  /** The ids that still need their automatic snapshot in this session (not yet taken, not a copy made in it). */
  pending<T extends number | string>(ids: readonly T[]): T[] {
    this.expire();
    const seen = new Set<string>();
    return ids.filter((id) => {
      const key = String(id);
      if (this.done.has(key) || this.fresh.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Records a write on these photos (their snapshot now exists). */
  mark(ids: readonly (number | string)[]): void {
    this.expire();
    for (const id of ids) this.done.add(String(id));
    this.lastWrite = this.now();
  }

  /** Records virtual copies made in this session: they get no automatic snapshot until the session starts over. */
  adopt(ids: readonly (number | string)[]): void {
    this.expire();
    for (const id of ids) this.fresh.add(String(id));
    this.lastWrite = this.now();
  }

  /** `Claude – before 2026-12-04 15:32:07` (local time; unique enough that Lightroom never refuses it). */
  snapshotName(): string {
    const d = new Date(this.now());
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    return `Claude – before ${day} ${time}`;
  }
}
