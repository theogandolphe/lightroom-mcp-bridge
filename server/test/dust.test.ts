/**
 * The dust finder (ps_remove_dust) on synthetic skies: soft faint spots are found where they are, and what is not dust
 * is left alone (a line, a bird, texture, a crowd of dark blobs). Noise and spot sizes are those measured on the hero
 * round trip at half resolution (sky roughness about 0.45 levels, dust 2 to 7 levels deep, 20 to 70 px across).
 */
import { describe, expect, it } from 'vitest';
import { boxBlur, findDust } from '../src/image/dust.js';

const W = 640;
const H = 420;

/** Seeded uniform numbers (mulberry32), so every run sees the same noise. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A sky: a soft vertical gradient (a vignette-like fall-off) with Gaussian noise of `sigma` levels. */
function sky(sigma = 6, seed = 7): Float32Array {
  const next = random(seed);
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const u = Math.max(1e-9, next());
      const v = next();
      const gauss = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
      out[y * W + x] = 120 + (40 * y) / H + sigma * gauss;
    }
  }
  return out;
}

/** Darkens a soft round spot: `depth` levels at the center, Gaussian of `radius` px. */
function spot(image: Float32Array, cx: number, cy: number, depth: number, radius: number): void {
  const reach = Math.ceil(radius * 4);
  for (let y = Math.max(0, cy - reach); y < Math.min(H, cy + reach); y++) {
    for (let x = Math.max(0, cx - reach); x < Math.min(W, cx + reach); x++) {
      const r2 = (x - cx) ** 2 + (y - cy) ** 2;
      image[y * W + x] = (image[y * W + x] as number) - depth * Math.exp(-r2 / (2 * radius * radius));
    }
  }
}

/** Adds texture (waves, leaves): noise with structures a few pixels across, `strength` levels (standard deviation). */
function texture(image: Float32Array, x0: number, y0: number, x1: number, y1: number, strength: number, seed: number): void {
  const w = x1 - x0;
  const h = y1 - y0;
  const next = random(seed);
  const raw = new Float32Array(w * h).map(() => next() - 0.5);
  const waves = boxBlur(raw, w, h, 3, 2);
  let sq = 0;
  for (const v of waves) sq += v * v;
  const k = strength / Math.sqrt(sq / waves.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) image[(y0 + y) * W + x0 + x] = (image[(y0 + y) * W + x0 + x] as number) + k * (waves[y * w + x] as number);
}

const DUST: Array<[number, number, number, number]> = [
  [80, 70, 6, 8],
  [300, 60, 4, 10],
  [520, 120, 8, 6],
  [150, 330, 5, 12]
];

describe('dust finder', () => {
  it('keeps a flat image flat and its mean when blurring', () => {
    const flat = new Float32Array(50 * 30).fill(97);
    expect(Array.from(boxBlur(flat, 50, 30, 4)).every((v) => Math.abs(v - 97) < 1e-3)).toBe(true);
  });

  it('finds faint soft spots on a noisy sky where they are, and nothing else', () => {
    const image = sky();
    for (const [x, y, depth, radius] of DUST) spot(image, x, y, depth, radius);
    const found = findDust(image, W, H);
    expect(found.spots).toHaveLength(DUST.length);
    for (const [x, y] of DUST) {
      const hit = found.spots.find((s) => Math.hypot(s.x - x, s.y - y) < 3);
      expect(hit, `spot at ${x}, ${y}`).toBeDefined();
      expect(hit?.roughness).toBeLessThan(1);
      expect(hit?.depth).toBeGreaterThan(1.6);
    }
  });

  it('finds nothing on a clean sky', () => {
    expect(findDust(sky(6, 99), W, H).spots).toEqual([]);
  });

  it('leaves a line, a bird, texture and a crowd of dark blobs alone', () => {
    const image = sky();
    // A kite line: two pixels wide, 30 levels dark, corner to corner.
    for (let x = 0; x < W; x++) {
      const y = Math.round((x * H) / W);
      for (const dy of [0, 1]) if (y + dy < H) image[(y + dy) * W + x] = (image[(y + dy) * W + x] as number) - 30;
    }
    // A far bird: small and deep.
    spot(image, 560, 330, 90, 3);
    // Sea: strong texture in the bottom right, with a dust-like spot inside it.
    texture(image, 360, 260, 520, H, 12, 3);
    spot(image, 440, 340, 6, 8);
    // Spray: five spots close together.
    for (const [dx, dy] of [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40]] as const) spot(image, 120 + dx, 200 + dy, 6, 6);
    const found = findDust(image, W, H);
    expect(found.spots).toEqual([]);
    expect(found.rejected.shape).toBeGreaterThan(0);
    expect(found.rejected.deep).toBeGreaterThan(0);
    expect(found.rejected.crowd).toBe(5);
  });

  it('leaves dark blobs on a dark area alone (a fold, a shadow: dust would not show there)', () => {
    const image = sky();
    for (let y = 200; y < H; y++) for (let x = 0; x < 300; x++) image[y * W + x] = (image[y * W + x] as number) - 100;
    spot(image, 150, 320, 5, 9);
    const found = findDust(image, W, H);
    expect(found.spots).toEqual([]);
    expect(found.rejected.dark).toBe(1);
    expect(findDust(image, W, H, { minBackground: 0 }).spots.some((s) => Math.hypot(s.x - 150, s.y - 320) < 3)).toBe(true);
  });

  it('reads its limits from the options', () => {
    const image = sky();
    texture(image, 0, 0, W, H, 3, 8);
    spot(image, 320, 200, 12, 9);
    expect(findDust(image, W, H).spots.some((s) => Math.hypot(s.x - 320, s.y - 200) < 4)).toBe(false);
    const loose = findDust(image, W, H, { maxRoughness: 10, maxNeighbours: 99, maxSize: 200, minFill: 0, maxAspect: 99 });
    expect(loose.spots.some((s) => Math.hypot(s.x - 320, s.y - 200) < 4)).toBe(true);
  });
});
