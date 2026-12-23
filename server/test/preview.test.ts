import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { cleanupStalePreviews, previewsDir } from '../src/lr/previews.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';

function jpeg(r: number, g: number, b: number, width = 300, height = 200): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
}

/** Fake `export_previews`: writes one JPEG per id in previews/<requestId>/, like the plugin. */
function fakeExport(fake: FakeLightroom, options: { failIds?: number[]; warning?: string } = {}): void {
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      if (options.failIds?.includes(id)) {
        previews.push({ id, fileName: `DSC${id}.ARW`, error: 'Export failed: disk full' });
        continue;
      }
      const path = join(dir, `DSC${id}.jpg`);
      writeFileSync(path, await jpeg(150, 128, 112));
      previews.push({
        id,
        path,
        fileName: `DSC${id}.ARW`,
        source: payload.mode === 'cache' ? 'cache' : 'render',
        warning: options.warning
      });
    }
    return { dir, previews };
  };
}

function leftovers(home: string): string[] {
  return existsSync(previewsDir(home)) ? readdirSync(previewsDir(home)) : [];
}

describe('get_preview', () => {
  it('returns the image, then deletes the exported file', async () => {
    const fake = await startFake();
    fakeExport(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 42, size: 1024 });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(1);
    expect(out.images[0]?.mimeType).toBe('image/jpeg');
    const meta = await sharp(Buffer.from(out.images[0]?.data ?? '', 'base64')).metadata();
    expect(meta.width).toBe(300);
    expect(out.text).toContain('#42  DSC42.ARW — 300 × 200 px, rendered with the current Develop settings.');
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [42], maxSize: 1024, mode: 'render' });
    expect(leftovers(fake.home)).toEqual([]);
  });

  it('adds exposure and color-cast figures on request', async () => {
    const fake = await startFake();
    fakeExport(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 42, stats: true });
    expect(out.text).toContain('Luminance (0–255)');
    expect(out.text).toContain('warm');
    expect(out.structured?.stats).toMatchObject({ clipping: { highlightsPct: 0 } });
  });

  it('cuts zoom crops at 1:1 from one full-size render', async () => {
    const fake = await startFake();
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'full.jpg');
      writeFileSync(path, await jpeg(120, 140, 160, 4000, 2000));
      return { dir, previews: [{ id: 42, path, fileName: 'DSC42.ARW', source: 'render' }] };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', {
      id: 42,
      zoom: [
        { name: 'eye', x: 0.5, y: 0.5, w: 0.1, h: 0.1 },
        { x: 0, y: 0, w: 1, h: 1 }
      ]
    });
    expect(out.isError).toBe(false);
    const exports = fake.received.filter((r) => r.name === 'export_previews');
    expect(exports).toHaveLength(1);
    expect(exports[0]?.payload).toMatchObject({ full: true, mode: 'render' });
    expect(out.images).toHaveLength(3);
    const sizes = await Promise.all(out.images.map(async (i) => (await sharp(Buffer.from(i.data, 'base64')).metadata()).width));
    expect(sizes).toEqual([1600, 400, 1600]);
    expect(out.text).toContain('Zoom from the full-size render (4000 × 2000 px)');
    expect(out.text).toContain('Zoom 1 "eye" (x 0.5–0.6, y 0.5–0.6): 400 × 200 photo pixels from (2000, 1000), at 1:1 (100 %).');
    expect(out.text).toContain('reduced to 40 %');
    // a single rectangle is accepted too; fast is refused
    const one = await callTool(client, 'get_preview', { id: 42, zoom: { x: 0.1, y: 0.1, w: 0.05, h: 0.05 } });
    expect(one.images).toHaveLength(2);
    const fast = await callTool(client, 'get_preview', { id: 42, fast: true, zoom: { x: 0.1, y: 0.1, w: 0.05, h: 0.05 } });
    expect(fast.isError).toBe(true);
  });

  it('measures and marks the colors outside sRGB from a 16-bit ProPhoto render', async () => {
    const fake = await startFake();
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const tiff = payload.format === 'tiff16';
      const path = join(dir, tiff ? 'p.tif' : 'p.jpg');
      // left half grey, right half the ProPhoto green primary (outside sRGB and Display P3)
      const raw = Buffer.alloc(300 * 200 * 3, 128);
      for (let y = 0; y < 200; y++) for (let x = 150; x < 300; x++) raw.set([0, 255, 0], (y * 300 + x) * 3);
      const image = sharp(raw, { raw: { width: 300, height: 200, channels: 3 } });
      writeFileSync(path, tiff ? await image.toColourspace('rgb16').tiff().toBuffer() : await image.jpeg().toBuffer());
      return { dir, previews: [{ id: 42, path, fileName: 'DSC42.ARW', source: 'render' }] };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 42, gamut: true });
    expect(out.isError).toBe(false);
    const exports = fake.received.filter((r) => r.name === 'export_previews');
    expect(exports.map((r) => r.payload.format)).toEqual([undefined, 'tiff16']);
    expect(out.text).toContain('outside Display P3, mostly green');
    expect(out.structured?.gamut).toMatchObject({ outsideP3Pct: 50, area: { x: 0.5, y: 0, w: 0.5, h: 1 } });
    const marked = await sharp(Buffer.from(out.images[0]?.data ?? '', 'base64')).raw().toBuffer();
    const at = (x: number): number[] => [...marked.subarray((100 * 300 + x) * 3, (100 * 300 + x) * 3 + 3)];
    expect(at(250)[0]).toBeGreaterThan(200); // marked red
    expect(at(50)[0]).toBeLessThan(150); // grey untouched
  });

  it('uses the stored preview in fast mode and passes warnings on', async () => {
    const fake = await startFake();
    fakeExport(fake, { warning: 'Original file offline: Lightroom preview used.' });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 7, fast: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ mode: 'cache' });
    expect(out.text).toContain("Lightroom's stored preview");
    expect(out.text).toContain('Warning: Original file offline');
  });

  it('reports a failed export as an error and leaves nothing behind', async () => {
    const fake = await startFake();
    fakeExport(fake, { failIds: [9] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 9 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Export failed: disk full');
    expect(out.text).toContain('[FILE_MISSING]');
    expect(leftovers(fake.home)).toEqual([]);
  });

  it('refuses to read or delete a file outside its preview folder', async () => {
    const fake = await startFake();
    const outside = join(mkdtempSync(join(tmpdir(), 'clb-outside-')), 'photo.jpg');
    writeFileSync(outside, await jpeg(1, 2, 3));
    fake.handlers.export_previews = () => ({ previews: [{ id: 1, path: outside, source: 'render' }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 1 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('[PROTOCOL]');
    expect(existsSync(outside)).toBe(true);
  });
});

describe('get_contact_sheet', () => {
  it('builds a numbered sheet from ids and lists number → photo', async () => {
    const fake = await startFake();
    fakeExport(fake, { failIds: [3] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_contact_sheet', { ids: [1, 2, 3, 4, 5] });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain('Contact sheet: 5 photo(s), 3 × 2');
    expect(out.text).toContain('1. #1  DSC1.ARW');
    expect(out.text).toContain('3. #3  DSC3.ARW  — no preview: Export failed: disk full');
    expect(fake.names()).not.toContain('list_photos');
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [1, 2, 3, 4, 5], maxSize: 480 });
    expect(Buffer.from(out.images[0]?.data ?? '', 'base64').length).toBeLessThan(660_000);
    expect(leftovers(fake.home)).toEqual([]);
  });

  it('takes the photos from a list_photos source when no ids are given', async () => {
    const fake = await startFake();
    fakeExport(fake);
    fake.handlers.list_photos = (payload) => ({
      source: { kind: 'collection', id: 2, name: 'Best of' },
      sourceTotal: 80,
      total: 30,
      offset: 0,
      limit: payload.limit,
      photos: Array.from({ length: payload.limit as number }, (_, i) => ({ id: 100 + i, fileName: `DSC${100 + i}.ARW` }))
    });
    const client = await connectMcp(fake.home, { requestTimeoutMs: 5000 });
    const out = await callTool(client, 'get_contact_sheet', { source: 'collection', collectionId: 2, minRating: 3 });
    expect(fake.received.find((m) => m.name === 'list_photos')?.payload).toMatchObject({ collectionId: 2, minRating: 3, limit: 24 });
    expect(out.text).toContain('Contact sheet: 24 photo(s), 6 × 4');
    expect(out.text).toContain('(photos 1–24 of 30; use offset for the others)');
    expect(out.text).toContain('24. #123  DSC123.ARW');
  });

  it('explains when nothing is selected', async () => {
    const fake = await startFake();
    fake.handlers.list_photos = () => ({ source: { kind: 'selection' }, sourceTotal: 0, total: 0, offset: 0, limit: 24, photos: [] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_contact_sheet');
    expect(out.images).toHaveLength(0);
    expect(out.text).toContain('No photo is selected in Lightroom');
  });
});

describe('cleanupStalePreviews', () => {
  it('removes only request folders older than one hour', async () => {
    const home = mkdtempSync(join(tmpdir(), 'clb-previews-'));
    const root = previewsDir(home);
    const old = join(root, 'aaaaaaaa-old-request');
    const recent = join(root, 'bbbbbbbb-recent-request');
    const foreign = join(root, 'not a request folder');
    for (const dir of [old, recent, foreign]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'x.jpg'), 'x');
    }
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(old, twoHoursAgo, twoHoursAgo);
    utimesSync(foreign, twoHoursAgo, twoHoursAgo);
    expect(await cleanupStalePreviews(home)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(foreign)).toBe(true);
  });

  it('does nothing when the folder does not exist', async () => {
    expect(await cleanupStalePreviews(mkdtempSync(join(tmpdir(), 'clb-none-')))).toBe(0);
  });
});
