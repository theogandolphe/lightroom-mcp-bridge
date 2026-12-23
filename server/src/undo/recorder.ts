/**
 * Per-photo undo, part 2: recording.
 *
 * The recorder stands in front of every plugin command (`LrClient.intercept`). A command that can change how a photo
 * renders (anything outside `RENDER_SAFE_COMMANDS`, so a new command is recorded by default) is bracketed by two
 * reads of the whole Develop settings of the photos it names, masks included; the difference goes to the journal.
 *
 * Writes on one photo are taken one at a time here while this happens, so a difference never mixes two agents'
 * writes (every agent of a run goes through this one server, and the plugin already keeps the order of two commands
 * naming one photo). The read after the command runs once the command has answered and does not delay its answer;
 * the next write on that photo, and the undo, wait for it.
 *
 * What is not recorded stops the undo instead of being guessed: a command that timed out, one whose photos could
 * not be read, a job (Denoise, Enhance), a removal Lightroom computes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { LrClient } from '../lr/client.js';
import { toLrError } from '../lr/errors.js';
import { photosOf, RENDER_SAFE_COMMANDS } from '../lr/render-cache.js';
import type { Logger } from '../log.js';
import { diffSettings, type Settings, type UndoJournal } from './journal.js';

const READ_TIMEOUT_MS = 20_000;
const READ_CHUNK = 20;
/** How long a write waits here for the write before it on the same photo; past it the write goes ahead unrecorded. */
export const LOCK_WAIT_MS = 30_000;

/** Jobs: they outlast a tool call and are not Develop values the bridge can write back. Marked when they start. */
export const UNDO_JOB_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['denoise', 'AI Denoise (a Lightroom computation: turn it off with denoise itself)'],
  ['enhance', 'Raw Details / Super Resolution (a Lightroom computation: turn it off with enhance itself)']
]);

/**
 * Removals Lightroom computes and stores as `FilterList` filters: recorded like any write, then marked, until a real
 * test shows that writing the earlier table back removes them cleanly.
 */
export const UNDO_COMPUTED_COMMANDS: ReadonlyMap<string, string> = new Map([
  ['remove_people', 'a distracting people removal (computed by Lightroom)'],
  ['remove_reflections', 'a reflection removal (computed by Lightroom)']
]);

/** Errors after which the command may still be running or may have run: the photo's state is unknown. */
const UNSETTLED = new Set(['PLUGIN_TIMEOUT', 'DISCONNECTED', 'LR_NOT_RUNNING']);

interface CallScope {
  call: number;
  tool?: string;
  /** Commands sent in this scope are not recorded (the undo's own writes). */
  untracked?: boolean;
}

export interface FullRead {
  id: number;
  settings: Settings;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export class UndoRecorder {
  private readonly scope = new AsyncLocalStorage<CallScope>();
  private readonly tails = new Map<string, Promise<void>>();
  private calls = 0;

  constructor(
    private readonly client: LrClient,
    readonly journal: UndoJournal,
    private readonly log: Logger,
    private readonly options: { enabled?: boolean; lockWaitMs?: number } = {}
  ) {}

  get enabled(): boolean {
    return this.options.enabled !== false;
  }

  /** Starts following the client's commands. */
  attach(): void {
    if (!this.enabled) return;
    this.client.intercept((name, payload, next) => this.around(name, payload, next));
  }

  /** Runs one tool call: the commands it sends are one undo step. */
  inToolCall<T>(tool: string, fn: () => T): T {
    return this.scope.run({ call: ++this.calls, tool }, fn);
  }

  /** Runs `fn` without recording the commands it sends. */
  untracked<T>(fn: () => T): T {
    const current = this.scope.getStore();
    return this.scope.run({ call: current?.call ?? ++this.calls, tool: current?.tool, untracked: true }, fn);
  }

  /** Whole Develop settings of the photos, masks included, in the order asked. */
  async read(ids: ReadonlyArray<number | string>): Promise<FullRead[]> {
    const rows: FullRead[] = [];
    for (let i = 0; i < ids.length; i += READ_CHUNK) {
      const raw = await this.client.request('get_develop_settings', { ids: ids.slice(i, i + READ_CHUNK), includeMasks: true }, { timeoutMs: READ_TIMEOUT_MS });
      const photos = asRecord(raw).photos;
      if (!Array.isArray(photos)) throw new Error('get_develop_settings returned no photos');
      for (const photo of photos) {
        const row = asRecord(photo);
        if (typeof row.id !== 'number') throw new Error('get_develop_settings returned a photo without an id');
        rows.push({ id: row.id, settings: asRecord(row.settings) });
      }
    }
    return rows;
  }

  /**
   * Waits for the recorded writes in flight on these photos, then holds them until the returned function is called.
   * `waited` is false when the wait was given up after `lockWaitMs` (the photos are held all the same once free).
   */
  private async hold(keys: readonly string[], limitMs: number): Promise<{ release: () => void; waited: boolean }> {
    const before = Promise.all(keys.map((key) => this.tails.get(key) ?? Promise.resolve()));
    let release: () => void = () => undefined;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = before.then(() => mine);
    for (const key of keys) this.tails.set(key, tail);
    void tail.then(() => {
      for (const key of keys) {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    });
    const timer = new AbortController();
    const waited = await Promise.race([
      before.then(() => true),
      delay(limitMs, false, { signal: timer.signal }).catch(() => false)
    ]);
    timer.abort();
    return { release, waited };
  }

  /** Runs `fn` once no recorded write is in flight on the photo, and keeps new ones waiting meanwhile. */
  async exclusive<T>(photo: number, fn: () => Promise<T>): Promise<T> {
    const { release } = await this.hold([String(photo)], 10 * 60_000);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async around(name: string, payload: Record<string, unknown>, next: () => Promise<unknown>): Promise<unknown> {
    const scope = this.scope.getStore();
    if (scope?.untracked || RENDER_SAFE_COMMANDS.has(name)) return next();
    const keys = photosOf(payload);
    const call = scope?.call ?? ++this.calls;
    const tool = scope?.tool;

    if (name === 'remove_from_catalog') {
      // The photos may be gone afterwards: their record goes with them. A dry run changes nothing.
      const result = await next();
      if (payload.dryRun === false) for (const key of keys ?? []) this.journal.forget(key);
      return result;
    }
    if (keys === undefined) {
      // No photo named, or one named by UUID: the record cannot say which photos changed (the render cache drops
      // every render for the same reason).
      try {
        return await next();
      } finally {
        this.journal.clear();
      }
    }
    const job = UNDO_JOB_COMMANDS.get(name);
    if (job !== undefined) {
      for (const key of keys) this.journal.mark(key, { call, tool, command: name, reason: job });
      return next();
    }

    const markAll = (reason: string): void => {
      for (const key of keys) this.journal.mark(key, { call, tool, command: name, reason });
    };
    const { release, waited } = await this.hold(keys, this.options.lockWaitMs ?? LOCK_WAIT_MS);
    let handedOver = false;
    try {
      if (!waited) {
        markAll('a write that overlapped another one on this photo');
        return await next();
      }
      let before: FullRead[];
      try {
        before = await this.read(keys.map(Number));
      } catch (error) {
        this.log.debug(`Undo: no read before ${name}`, toLrError(error).message);
        try {
          return await next();
        } finally {
          markAll('a write whose photo could not be read first');
        }
      }
      let failure: unknown;
      let result: unknown;
      try {
        result = await next();
      } catch (error) {
        failure = error;
      }
      if (failure !== undefined && UNSETTLED.has(toLrError(failure).code)) {
        markAll('a write that did not report back (it may still be running in Lightroom)');
        throw failure;
      }
      // The read after the command does not hold its answer back: the photos stay held until it is recorded.
      handedOver = true;
      void this.after(name, payload, before, { call, tool })
        .catch((error) => {
          this.log.debug(`Undo: no read after ${name}`, toLrError(error).message);
          markAll('a write whose result could not be read');
        })
        .finally(release);
      if (failure !== undefined) throw failure;
      return result;
    } finally {
      if (!handedOver) release();
    }
  }

  private async after(name: string, payload: Record<string, unknown>, before: readonly FullRead[], scope: { call: number; tool?: string }): Promise<void> {
    const after = await this.read(before.map((row) => row.id));
    const historyName = typeof payload.historyName === 'string' ? payload.historyName : undefined;
    const computed = UNDO_COMPUTED_COMMANDS.get(name);
    before.forEach((row, index) => {
      const now = after[index];
      if (!now || now.id !== row.id) return;
      const changes = diffSettings(row.settings, now.settings);
      if (Object.keys(changes).length === 0) return;
      const key = String(row.id);
      this.journal.record(key, { ...scope, command: name, historyName, changes });
      if (computed !== undefined) this.journal.mark(key, { ...scope, command: name, reason: computed });
    });
  }
}
