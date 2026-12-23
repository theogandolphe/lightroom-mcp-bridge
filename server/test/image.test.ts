import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { buildContactSheet, columnsFor, layoutFor } from '../src/image/contact-sheet.js';
import { fitJpeg, MAX_IMAGE_BYTES } from '../src/image/fit.js';
import { computeStats, statsText } from '../src/image/stats.js';

function flat(r: number, g: number, b: number, width = 200, height = 120): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r, g, b } } }).jpeg({ quality: 95 }).toBuffer();
}

/** Two flat halves side by side: left color, right color. */
async function halves(left: [number, number, number], right: [number, number, number]): Promise<Buffer> {
  const width = 200;
  const height = 100;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const color = x < width / 2 ? left : right;
      raw.set(color, (y * width + x) * 3);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

function noise(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = seed & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
}

describe('computeStats', () => {
  it('measures no cast on a neutral grey', async () => {
    const stats = await computeStats(await flat(128, 128, 128));
    expect(stats.neutrals?.sharePct).toBe(100);
    expect(Math.abs(stats.neutrals?.warmth ?? 99)).toBeLessThan(1);
    expect(Math.abs(stats.neutrals?.tint ?? 99)).toBeLessThan(1);
    expect(stats.luminance.mean).toBeGreaterThan(125);
    expect(stats.luminance.mean).toBeLessThan(131);
    expect(stats.clipping).toEqual({ shadowsPct: 0, highlightsPct: 0, channelPct: 0 });
    expect(stats.histogram.reduce((a, b) => a + b, 0)).toBeCloseTo(100, 0);
    expect(stats.histogram[8]).toBe(100);
  });

  it('measures a warm cast as positive warmth and a cool cast as negative', async () => {
    const warm = await computeStats(await flat(150, 128, 110));
    const cool = await computeStats(await flat(110, 128, 150));
    expect(warm.neutrals?.warmth).toBeGreaterThan(10);
    expect(cool.neutrals?.warmth).toBeLessThan(-10);
    expect(statsText(warm)).toContain('warm');
    expect(statsText(cool)).toContain('cool');
  });

  it('measures a green tint as positive tint', async () => {
    const stats = await computeStats(await flat(120, 140, 120));
    expect(stats.neutrals?.tint).toBeGreaterThan(5);
  });

  it('detects blown highlights, crushed shadows and single-channel clipping', async () => {
    const blown = await computeStats(await halves([255, 255, 255], [0, 0, 0]));
    expect(blown.clipping.highlightsPct).toBeCloseTo(50, 0);
    expect(blown.clipping.shadowsPct).toBeCloseTo(50, 0);
    const red = await computeStats(await halves([255, 120, 60], [128, 128, 128]));
    expect(red.clipping.channelPct).toBeCloseTo(50, 0);
    expect(red.clipping.highlightsPct).toBe(0);
  });

  it('reports no cast when the image has no near-neutral areas', async () => {
    const stats = await computeStats(await flat(230, 40, 20));
    expect(stats.neutrals).toBeNull();
    expect(statsText(stats)).toContain('Too few near-neutral areas');
  });
});

describe('fitJpeg', () => {
  it('returns a small JPEG untouched', async () => {
    const input = await flat(10, 20, 30);
    const out = await fitJpeg(input);
    expect(out.reencoded).toBe(false);
    expect(out.data).toBe(input);
    expect(out.width).toBe(200);
  });

  it('shrinks a heavy image under the limit', async () => {
    const input = await noise(2000, 1400);
    expect(input.length).toBeGreaterThan(MAX_IMAGE_BYTES);
    const out = await fitJpeg(input);
    expect(out.data.length).toBeLessThanOrEqual(MAX_IMAGE_BYTES);
    expect(out.reencoded).toBe(true);
    expect(out.width / out.height).toBeCloseTo(2000 / 1400, 1);
    const meta = await sharp(out.data).metadata();
    expect(meta.format).toBe('jpeg');
  });

  it('applies a maximum edge and converts other formats to JPEG', async () => {
    const png = await halves([10, 10, 10], [200, 200, 200]);
    const out = await fitJpeg(png, { maxEdge: 100 });
    expect(out.width).toBe(100);
    expect(out.height).toBe(50);
    expect((await sharp(out.data).metadata()).format).toBe('jpeg');
  });
});

describe('contact sheet', () => {
  it('chooses a grid for each photo count', () => {
    expect([1, 2, 3, 4, 6, 9, 12, 16, 17, 24].map(columnsFor)).toEqual([1, 2, 3, 2, 3, 3, 4, 4, 6, 6]);
    expect(layoutFor(24)).toMatchObject({ columns: 6, rows: 4 });
    expect(layoutFor(24).width).toBeLessThanOrEqual(1920);
  });

  it('composes 24 numbered thumbnails into one JPEG under the size limit', async () => {
    const items = await Promise.all(
      Array.from({ length: 24 }, async (_, i) => ({
        number: i + 1,
        image: i === 5 ? undefined : await flat(40 + i * 8, 120, 200 - i * 6, i % 2 ? 300 : 200, i % 2 ? 200 : 300)
      }))
    );
    const sheet = await buildContactSheet(items);
    const meta = await sharp(sheet.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.width).toBe(sheet.width);
    expect(meta.height).toBe(sheet.height);
    expect(sheet.columns).toBe(6);
    expect(sheet.rows).toBe(4);
    expect(sheet.data.length).toBeLessThan(MAX_IMAGE_BYTES);
  });

  it('draws a white number badge on the first thumbnail', async () => {
    const sheet = await buildContactSheet([{ number: 8, image: await flat(200, 30, 30, 480, 480) }]);
    const { data, info } = await sharp(sheet.data).raw().toBuffer({ resolveWithObject: true });
    let white = 0;
    for (let y = 14; y < 50; y++) {
      for (let x = 14; x < 50; x++) {
        const o = (y * info.width + x) * info.channels;
        if ((data[o] as number) > 200 && (data[o + 1] as number) > 200 && (data[o + 2] as number) > 200) white += 1;
      }
    }
    expect(white).toBeGreaterThan(50);
  });
});
