import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { changedAreas, group } from '../src/image/changes.js';

async function jpeg(width: number, height: number, draw: (x: number, y: number) => [number, number, number]): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = draw(x, y);
      const p = (y * width + x) * 3;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
}

const sky = (x: number, y: number): [number, number, number] => [150 + Math.round(y / 20), 190, 230];

describe('changedAreas', () => {
  it('finds a removed wire and a removed pole as two areas, largest first', async () => {
    const W = 1200, H = 800;
    const before = await jpeg(W, H, (x, y) => {
      const onWire = y > 100 && y < 400 && Math.abs(y - (100 + (x - 100) * 0.5)) < 2 && x > 100 && x < 700;
      const onPole = x >= 1000 && x < 1012 && y > 200 && y < 700;
      return onWire || onPole ? [30, 30, 30] : sky(x, y);
    });
    const after = await jpeg(W, H, sky);
    const out = await changedAreas(before, after);
    expect(out.areas.length).toBe(2);
    const pole = out.areas[0]!;
    const wire = out.areas[1]!;
    expect(pole.x).toBeGreaterThan(0.82);
    expect(pole.x).toBeLessThan(0.85);
    expect(pole.h).toBeGreaterThan(0.6);
    expect(wire.x).toBeLessThan(0.1);
    expect(wire.w).toBeGreaterThan(0.45);
    expect(out.sharePct).toBeGreaterThan(0.5);
    expect(out.sharePct).toBeLessThan(3);
  });

  it('finds nothing between two renders of the same image', async () => {
    const image = await jpeg(900, 600, sky);
    const again = await sharp(image).jpeg({ quality: 85 }).toBuffer();
    const out = await changedAreas(image, again);
    expect(out.areas).toEqual([]);
    expect(out.sharePct).toBe(0);
  });
});

describe('group', () => {
  it('drops specks smaller than minPixels', () => {
    const W = 50, H = 50;
    const changed = new Uint8Array(W * H);
    changed[10 * W + 10] = 1;
    for (let x = 20; x < 40; x++) changed[30 * W + x] = 1;
    const areas = group(changed, W, H, 4, 3);
    expect(areas.length).toBe(1);
    expect(areas[0]!.y).toBeCloseTo(28 / 50, 2);
  });
});
