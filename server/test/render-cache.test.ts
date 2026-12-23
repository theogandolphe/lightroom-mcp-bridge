import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { photosOf, RENDER_CHANGING_COMMANDS, RENDER_SAFE_COMMANDS, RenderCache, variantOf } from '../src/lr/render-cache.js';
import type { PreviewFile } from '../src/lr/previews.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings } from './settings-store.js';

const file = (id: number, bytes = 10, source: 'render' | 'cache' = 'render'): PreviewFile => ({ id, source, data: Buffer.alloc(bytes, id) });
const send = (name: string, payload: Record<string, unknown>) => ({ phase: 'send' as const, name, payload });
const settle = (name: string, payload: Record<string, unknown>) => ({ phase: 'settle' as const, name, payload, ok: true });

describe('RenderCache', () => {
  it('reads the photos a command names', () => {
    expect(photosOf({ id: 7 })).toEqual(['7']);
    expect(photosOf({ ids: [7, '8', 7] })).toEqual(['7', '8']);
    expect(photosOf({ items: [{ id: 9, settings: {} }, { id: 10 }] })).toEqual(['9', '10']);
    // none, or one that is not a local number: every photo counts as changed
    expect(photosOf({})).toBeUndefined();
    expect(photosOf({ ids: [7, 'A1B2-UUID'] })).toBeUndefined();
    expect(variantOf({ maxSize: 1600 })).toBe('jpeg:1600');
    expect(variantOf({ maxSize: 1600, full: true })).toBe('jpeg:full');
    expect(variantOf({ maxSize: 1600, format: 'tiff16' })).toBe('tiff16:1600');
  });

  it('keeps exact renders only, and forgets the least recently used first', () => {
    const cache = new RenderCache({ maxBytes: 1000, maxEntries: 2, maxAgeMs: 60_000 });
    expect(cache.put(file(1, 10, 'cache'), 'jpeg:1600', cache.mark())).toBe(false);
    expect(cache.put(file(1), 'jpeg:1600', cache.mark())).toBe(true);
    expect(cache.put(file(2), 'jpeg:1600', cache.mark())).toBe(true);
    expect(cache.get(1, 'jpeg:1600')).toBeDefined(); // 1 is now the most recently used
    expect(cache.put(file(3), 'jpeg:1600', cache.mark())).toBe(true);
    expect(cache.get(2, 'jpeg:1600')).toBeUndefined();
    expect(cache.get(1, 'jpeg:1600')).toBeDefined();
    expect(cache.get('3', 'jpeg:1600')).toBeDefined();
    expect(cache.get(1, 'jpeg:1024')).toBeUndefined();
    expect(cache.size.entries).toBe(2);
  });

  it('stays under its byte limit', () => {
    const cache = new RenderCache({ maxBytes: 100, maxEntries: 10, maxAgeMs: 60_000 });
    cache.put(file(1, 60), 'jpeg:full', cache.mark());
    cache.put(file(2, 60), 'jpeg:full', cache.mark());
    expect(cache.size).toEqual({ entries: 1, bytes: 60 });
    expect(cache.get(2, 'jpeg:full')).toBeDefined();
    expect(cache.put(file(3, 101), 'jpeg:full', cache.mark())).toBe(false);
  });

  it('forgets a render older than its age limit', () => {
    let now = 1000;
    const cache = new RenderCache({ maxBytes: 1000, maxEntries: 10, maxAgeMs: 5000 }, () => now);
    cache.put(file(1), 'jpeg:1600', cache.mark());
    now += 4000;
    expect(cache.get(1, 'jpeg:1600')?.ageMs).toBe(4000);
    now += 2000;
    expect(cache.get(1, 'jpeg:1600')).toBeUndefined();
  });

  it('refuses a render the photo changed under, and gives none while a write runs on it', () => {
    const cache = new RenderCache();
    const mark = cache.mark();
    cache.observe(send('apply_settings', { items: [{ id: 7, settings: { Exposure2012: 0.3 } }] }));
    expect(cache.put(file(8), 'jpeg:1600', mark)).toBe(true); // another photo
    expect(cache.put(file(7), 'jpeg:1600', cache.mark())).toBe(false); // still being written
    cache.observe(settle('apply_settings', { items: [{ id: 7, settings: { Exposure2012: 0.3 } }] }));
    expect(cache.put(file(7), 'jpeg:1600', mark)).toBe(false); // rendered before the write ended
    expect(cache.put(file(7), 'jpeg:1600', cache.mark())).toBe(true);
    expect(cache.get(8, 'jpeg:1600')).toBeDefined();
  });

  it('follows the plugin commands', () => {
    const cache = new RenderCache();
    const keep = (): void => {
      for (const id of [7, 8]) cache.put(file(id), 'jpeg:1600', cache.mark());
    };
    keep();
    // reads, dry runs and detections change nothing
    cache.observe(send('get_develop_settings', { ids: [7] }));
    cache.observe(send('remove_people', { id: 7, detectOnly: true }));
    cache.observe(send('remove_from_catalog', { ids: [7], dryRun: true }));
    expect(cache.size.entries).toBe(2);
    // a write drops the photos it names
    cache.observe(send('mask_write', { items: [{ id: 7, masks: [] }] }));
    cache.observe(settle('mask_write', { items: [{ id: 7, masks: [] }] }));
    expect(cache.get(7, 'jpeg:1600')).toBeUndefined();
    expect(cache.get(8, 'jpeg:1600')).toBeDefined();
    // an unknown command that names no photo drops them all
    keep();
    cache.observe(send('lr_raw_probe', {}));
    cache.observe(settle('lr_raw_probe', {}));
    expect(cache.size.entries).toBe(0);
    // removing photos from the catalog drops them all too
    keep();
    cache.observe(send('remove_from_catalog', { ids: [7] }));
    cache.observe(settle('remove_from_catalog', { ids: [7] }));
    expect(cache.size.entries).toBe(0);
    // the first connection keeps them; any later one drops them all (another client may have changed photos meanwhile)
    keep();
    cache.observe({ phase: 'connected', again: false, restarted: false });
    expect(cache.size.entries).toBe(2);
    cache.observe({ phase: 'connected', again: true, restarted: false });
    expect(cache.size.entries).toBe(0);
    keep();
    cache.observe({ phase: 'connected', again: true, restarted: true });
    expect(cache.size.entries).toBe(0);
  });

  it('knows every plugin command the server sends (an unlisted command would drop every render)', () => {
    const names = new Set<string>();
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) {
          const source = readFileSync(path, 'utf8');
          for (const m of source.matchAll(/(\w+)\s*\.request\(\s*'([a-z_]+)'/g)) if (m[1] !== 'ps') names.add(m[2] as string);
          for (const m of source.matchAll(/requestLong\(\s*ctx,\s*'([a-z_]+)'/g)) names.add(m[1] as string);
          for (const m of source.matchAll(/controllerCall\(\s*ctx,\s*session,\s*'([a-z_]+)'/g)) names.add(m[1] as string);
        }
      }
    };
    walk(fileURLToPath(new URL('../src', import.meta.url)));
    expect(names.size).toBeGreaterThan(40);
    const unclassified = [...names].filter((name) => !RENDER_SAFE_COMMANDS.has(name) && !RENDER_CHANGING_COMMANDS.has(name));
    expect(unclassified).toEqual([]);
    const both = [...RENDER_SAFE_COMMANDS].filter((name) => RENDER_CHANGING_COMMANDS.has(name));
    expect(both).toEqual([]);
  });
});

/** Fake export_previews: one JPEG per id, its color changing with each render so a kept render can be told apart. */
function fakeExport(fake: FakeLightroom): { renders: Array<Record<string, unknown>> } {
  const log = { renders: [] as Array<Record<string, unknown>> };
  fake.handlers.export_previews = async (payload) => {
    log.renders.push(payload);
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      const path = join(dir, `DSC${id}.jpg`);
      const shade = 60 + ((log.renders.length * 40) % 160);
      writeFileSync(path, await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: shade, g: 120, b: 100 } } }).jpeg().toBuffer());
      previews.push({ id, path, fileName: `DSC${id}.ARW`, source: payload.mode === 'cache' ? 'cache' : 'render' });
    }
    return { dir, previews };
  };
  return log;
}

describe('get_preview with kept renders', () => {
  it('gives the kept render again until a write changes the photo, and fresh renders again', async () => {
    const fake = await startFake();
    const { renders } = fakeExport(fake);
    withSettings(fake, { 42: { Exposure2012: 0 }, 43: { Exposure2012: 0 } });
    const client = await connectMcp(fake.home);

    const first = await callTool(client, 'get_preview', { id: 42, stats: true });
    expect(first.text).toContain('rendered with the current Develop settings');
    expect(first.structured?.kept).toBe(false);
    expect(renders).toHaveLength(1);

    // the same size again: no new render, same image, figures measured on it
    const again = await callTool(client, 'get_preview', { id: 42, stats: true, regions: [{ name: 'sky', x: 0, y: 0, w: 1, h: 0.3 }], guides: ['thirds'] });
    expect(renders).toHaveLength(1);
    expect(again.isError).toBe(false);
    expect(again.text).toContain('the exact render kept from');
    expect(again.structured).toMatchObject({ kept: true });
    expect(again.structured?.stats).toEqual(first.structured?.stats);
    expect(again.structured?.regions).toBeDefined();

    // another size is another render
    await callTool(client, 'get_preview', { id: 42, size: 1024 });
    expect(renders).toHaveLength(2);

    // a write on another photo leaves it alone
    await callTool(client, 'set_develop_settings', { ids: [43], set: { Exposure: 0.5 } });
    await callTool(client, 'get_preview', { id: 42 });
    expect(renders).toHaveLength(2);

    // a write on this photo drops its renders
    await callTool(client, 'set_develop_settings', { ids: [42], set: { Exposure: 0.3 } });
    const after = await callTool(client, 'get_preview', { id: 42, stats: true });
    expect(renders).toHaveLength(3);
    expect(after.text).toContain('rendered with the current Develop settings');
    expect(after.structured?.stats).not.toEqual(first.structured?.stats);

    // a dry run writes nothing: the render stays
    await callTool(client, 'set_develop_settings', { ids: [42], set: { Exposure: 0.6 }, dry_run: true });
    await callTool(client, 'get_preview', { id: 42 });
    expect(renders).toHaveLength(3);

    // fresh: true (after a hand edit in Lightroom) renders again
    const fresh = await callTool(client, 'get_preview', { id: 42, fresh: true });
    expect(renders).toHaveLength(4);
    expect(fresh.text).toContain('rendered with the current Develop settings');
    expect(fresh.structured?.kept).toBe(false);

    // stored previews never come from the cache
    await callTool(client, 'get_preview', { id: 42, fast: true });
    expect(renders.at(-1)).toMatchObject({ mode: 'cache' });
  });

  it('a write with preview: true renders after the change, then get_preview reuses that render', async () => {
    const fake = await startFake();
    const { renders } = fakeExport(fake);
    withSettings(fake, { 42: { Exposure2012: 0 } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_develop_settings', { ids: [42], set: { Exposure: 0.3 }, preview: true });
    expect(out.text).toContain('rendered with the current Develop settings');
    expect(renders).toHaveLength(1);
    const look = await callTool(client, 'get_preview', { id: 42 });
    expect(look.text).toContain('the exact render kept from');
    expect(renders).toHaveLength(1);
  });
});
