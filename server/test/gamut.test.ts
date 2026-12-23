import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { apply, computeGamut, gamutOverlay, gamutText, PROPHOTO_TO_P3, PROPHOTO_TO_SRGB, prophotoLinear, readTiff16 } from '../src/image/gamut.js';

/** Inverse of a 3 × 3 matrix (row major). */
function invert(m: readonly number[]): number[] {
  const [a, b, c, d, e, f, g, h, i] = m as [number, number, number, number, number, number, number, number, number];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [e * i - f * h, c * h - b * i, b * f - c * e, f * g - d * i, a * i - c * g, c * d - a * f, d * h - e * g, b * g - a * h, a * e - b * d].map((v) => v / det);
}
/** Linear → ROMM encoded. */
const encode = (v: number): number => (v < 1 / 512 ? v * 16 : Math.pow(v, 1 / 1.8));

/** A 16-bit TIFF (8-bit values widened) whose pixels are the given ProPhoto encoded colors (0–1), in vertical bands. */
async function tiff(colors: Array<[number, number, number]>, bandWidth = 10, height = 10): Promise<Buffer> {
  const width = bandWidth * colors.length;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = colors[Math.floor(x / bandWidth)] as [number, number, number];
      for (let k = 0; k < 3; k++) raw[(y * width + x) * 3 + k] = Math.round((c[k] as number) * 255);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).toColourspace('rgb16').tiff().toBuffer();
}

describe('gamut', () => {
  it('maps ProPhoto white to sRGB and Display P3 white', () => {
    for (const m of [PROPHOTO_TO_SRGB, PROPHOTO_TO_P3]) {
      const white = apply(m, 1, 1, 1);
      for (const v of white) expect(v).toBeCloseTo(1, 2);
    }
    expect(prophotoLinear(1)).toBe(1);
    expect(prophotoLinear(0.5)).toBeCloseTo(Math.pow(0.5, 1.8), 6);
  });

  it('counts pixels outside sRGB and outside Display P3, by color and by place', async () => {
    const grey = encode(0.18);
    // A red that Display P3 holds but sRGB does not: P3 (0.75, 0, 0) linear is sRGB (0.92, −0.03, −0.01).
    const p3Red = apply(invert(PROPHOTO_TO_P3) as never, 0.75, 0.003, 0.003).map(encode) as [number, number, number];
    const green: [number, number, number] = [0, 1, 0]; // ProPhoto primary: outside both
    const g = await computeGamut(await tiff([[grey, grey, grey], p3Red, green, [grey, grey, grey]]));
    expect(g.width).toBe(40);
    expect(g.outsideSrgbPct).toBeCloseTo(50, 0);
    expect(g.outsideP3Pct).toBeCloseTo(25, 0);
    // the fixture blurs one pixel at each band edge
    expect(g.colors.slice(0, 2).map((c) => c.name).sort()).toEqual(['green', 'red']);
    expect(g.area).toMatchObject({ x: 0.25, y: 0, h: 1 }); // the blurred band edge may add a cell on the right
    expect(gamutText(g)).toContain('50 % of the pixels are outside sRGB, 25 % outside Display P3');
    expect(gamutText(g)).toContain('Check: over the 3 % limit for a finished sRGB file');
    expect(gamutText({ ...g, outsideSrgbPct: 1.1 })).toContain('Under the 3 % limit for an sRGB export');

    const preview = await sharp({ create: { width: 80, height: 20, channels: 3, background: { r: 120, g: 120, b: 120 } } }).jpeg().toBuffer();
    const marked = await sharp(await gamutOverlay(preview, g)).raw().toBuffer({ resolveWithObject: true });
    const at = (x: number): number[] => [...marked.data.subarray((10 * 80 + x) * 3, (10 * 80 + x) * 3 + 3)];
    expect(at(5)[0]).toBeLessThan(140); // grey stays grey
    expect(at(30)[0]).toBeGreaterThan(200); // magenta over the P3 red
    expect(at(30)[2]).toBeGreaterThan(150);
    expect(at(50)[0]).toBeGreaterThan(200); // red over the ProPhoto green
    expect(at(50)[2]).toBeLessThan(100);
  });

  it('reads an uncompressed 16-bit TIFF itself, as Lightroom writes it', async () => {
    // II, 42, IFD at 8: width 2, height 1, 3 × 16 bits, no compression, RGB, one strip at 200.
    const buf = Buffer.alloc(200 + 12);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    const entries: Array<[number, number, number, number]> = [
      [256, 3, 1, 2],
      [257, 3, 1, 1],
      [258, 3, 3, 150],
      [259, 3, 1, 1],
      [262, 3, 1, 2],
      [273, 4, 1, 200],
      [277, 3, 1, 3],
      [279, 4, 1, 12],
      [284, 3, 1, 1]
    ];
    buf.writeUInt16LE(entries.length, 8);
    entries.forEach(([tag, type, n, value], k) => {
      const e = 10 + k * 12;
      buf.writeUInt16LE(tag, e);
      buf.writeUInt16LE(type, e + 2);
      buf.writeUInt32LE(n, e + 4);
      if (type === 3 && n === 1) buf.writeUInt16LE(value, e + 8);
      else buf.writeUInt32LE(value, e + 8);
    });
    for (let k = 0; k < 3; k++) buf.writeUInt16LE(16, 150 + k * 2);
    [65535, 32768, 0, 0, 65535, 0].forEach((v, k) => buf.writeUInt16LE(v, 200 + k * 2));
    const t = readTiff16(buf);
    expect(t && [t.width, t.height, t.channels, ...t.data]).toEqual([2, 1, 3, 65535, 32768, 0, 0, 65535, 0]);
    const g = await computeGamut(buf);
    expect(g.outsideP3Pct).toBe(100);
    // anything else goes to sharp
    expect(readTiff16(Buffer.from('not a tiff'))).toBeNull();
  });

  it('says when everything fits in sRGB', async () => {
    const g = await computeGamut(await tiff([[0.5, 0.45, 0.4]]));
    expect(g.outsideSrgbPct).toBe(0);
    expect(gamutText(g)).toContain('every color fits in sRGB');
  });
});
