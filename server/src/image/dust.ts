/**
 * Sensor dust finder for ps_remove_dust. Built from the hand search on the first hero round trip:
 * dust is a soft, round, shallow darkening (2 to 14 levels, 10 to 70 px across at half resolution) on a smooth area
 * (sky, flat sea, a wall). It hides in the corners the vignette darkens and is easy to miss on a preview.
 *
 * - diff = wide blur − fine blur of the grey image, in floating point (8-bit blurs round the faint spots away): a dark
 *   spot is a compact blob where diff passes `threshold` levels.
 * - Shape: compact (fill, aspect) and small; shallow (a far bird, a buoy or the kite is deeper).
 * - Texture: the mean |diff| around the blob, other dust-like blobs left out, must stay low. On sea, hills or a face a
 *   dark spot is texture, and dust there does not show anyway.
 *
 * Every size here is in pixels of the image given (the tool renders at about half resolution, see `dustScale`).
 */

export interface DustOptions {
  /** Light blur radius (box, three passes): keeps the spot, removes the noise. */
  fine: number;
  /** Wide blur radius: the background without the spot. */
  wide: number;
  /** Levels (0–255) the spot must be darker than its background. */
  threshold: number;
  /** Blob size limits, pixels. */
  minArea: number;
  maxSize: number;
  /** Share of the blob's box it fills, and longest over shortest side: dust is round. */
  minFill: number;
  maxAspect: number;
  /** Deeper than this (levels) is an object, not dust. */
  maxDepth: number;
  /**
   * Dust takes a share of the light, so it is shallow on dark areas: below minBackground (levels) a dark blob is a fold
   * or a shadow, and dust would not show anyway; deeper than maxRelativeDepth of its background is not dust either.
   */
  minBackground: number;
  maxRelativeDepth: number;
  /** Mean |diff| around the blob (levels) above which the area is texture. */
  maxRoughness: number;
  /** Radius of the area the roughness is measured on. */
  roughRadius: number;
  /** A blob with more than maxNeighbours other dust-like blobs within crowdRadius is texture (spray, a ridge of trees). */
  crowdRadius: number;
  maxNeighbours: number;
}

export const DUST_DEFAULTS: DustOptions = {
  fine: 3,
  wide: 20,
  threshold: 1.6,
  minArea: 80,
  maxSize: 70,
  minFill: 0.35,
  maxAspect: 2.5,
  maxDepth: 25,
  minBackground: 60,
  maxRelativeDepth: 0.1,
  maxRoughness: 0.9,
  roughRadius: 40,
  crowdRadius: 60,
  maxNeighbours: 2
};

/** A dust spot in the pixels of the image searched. */
export interface DustSpot {
  /** Centroid. */
  x: number;
  y: number;
  /** Longest side of the blob. */
  d: number;
  /** How much darker than its surroundings, levels. */
  depth: number;
  /** Pixels in the blob. */
  n: number;
  /** Mean |diff| around it, levels. */
  roughness: number;
  /** Level of its background (the wide blur at its center). */
  background: number;
}

export interface DustSearch {
  spots: DustSpot[];
  /** Blobs left out, by reason. */
  rejected: { shape: number; deep: number; dark: number; texture: number; crowd: number };
}

/** Index k mirrored into 0…n−1. */
function mirror(k: number, n: number): number {
  const m = k < 0 ? -k - 1 : k >= n ? 2 * n - k - 1 : k;
  return Math.min(n - 1, Math.max(0, m));
}

/** Least-squares line v = c + s·i through `count` samples of a line from index `first`; returns [c, s]. */
function fitLine(arr: Float32Array, start: number, stride: number, first: number, count: number): [number, number] {
  let si = 0;
  let sv = 0;
  let sii = 0;
  let siv = 0;
  for (let k = 0; k < count; k++) {
    const i = first + k;
    const v = arr[start + i * stride] as number;
    si += i;
    sv += v;
    sii += i * i;
    siv += i * v;
  }
  const den = count * sii - si * si;
  const s = den === 0 ? 0 : (count * siv - si * sv) / den;
  return [(sv - s * si) / count, s];
}

/**
 * One line of a box blur (radius r) from `src` into `dst`. Beyond its ends the line is mirrored around the straight
 * line fitted to its first (last) 2r + 1 samples: a gradient goes on as it is (a clamped or plainly mirrored edge
 * makes the darker end of a vignetted sky look like a row of dust) and the noise keeps its size.
 */
function blurLine(src: Float32Array, dst: Float32Array, start: number, stride: number, n: number, r: number): void {
  const m = Math.min(n, 2 * r + 1);
  const [c0, s0] = fitLine(src, start, stride, 0, m);
  const [c1, s1] = fitLine(src, start, stride, n - m, m);
  const low = 2 * (c0 - 0.5 * s0);
  const high = 2 * (c1 + (n - 0.5) * s1);
  const at = (k: number): number => {
    const v = src[start + mirror(k, n) * stride] as number;
    return k < 0 ? low - v : k >= n ? high - v : v;
  };
  const span = 2 * r + 1;
  let sum = 0;
  for (let k = -r; k <= r; k++) sum += at(k);
  for (let i = 0; i < n; i++) {
    dst[start + i * stride] = sum / span;
    sum += at(i + r + 1) - at(i - r);
  }
}

/** Box blur of radius r, `passes` times, rows then columns (three passes are close to a Gaussian). */
export function boxBlur(src: Float32Array, width: number, height: number, r: number, passes = 3): Float32Array {
  const a = Float32Array.from(src);
  const b = new Float32Array(src.length);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < height; y++) blurLine(a, b, y * width, 1, width, r);
    for (let x = 0; x < width; x++) blurLine(b, a, x, width, height, r);
  }
  return a;
}

interface Blob {
  pixels: number[];
  x: number;
  y: number;
  w: number;
  h: number;
  depth: number;
}

/** Finds dust spots in a grey image (0–255 floats, row by row). */
export function findDust(grey: Float32Array, width: number, height: number, options: Partial<DustOptions> = {}): DustSearch {
  const o = { ...DUST_DEFAULTS, ...options };
  const size = width * height;
  if (grey.length !== size) throw new Error(`findDust: ${grey.length} values for ${width} × ${height}.`);
  const fine = boxBlur(grey, width, height, o.fine);
  const wide = boxBlur(grey, width, height, o.wide);
  const diff = new Float32Array(size);
  for (let i = 0; i < size; i++) diff[i] = (wide[i] as number) - (fine[i] as number);

  // Blobs of pixels darker than their background by more than the threshold (4-connected).
  const seen = new Uint8Array(size);
  const stack = new Int32Array(size);
  const compact: Blob[] = [];
  const rejected = { shape: 0, deep: 0, dark: 0, texture: 0, crowd: 0 };
  for (let start = 0; start < size; start++) {
    if (seen[start] || (diff[start] as number) <= o.threshold) continue;
    let top = 0;
    stack[top++] = start;
    seen[start] = 1;
    const pixels: number[] = [];
    let sx = 0;
    let sy = 0;
    let x0 = width;
    let x1 = 0;
    let y0 = height;
    let y1 = 0;
    let depth = 0;
    while (top > 0) {
      const i = stack[--top] as number;
      const x = i % width;
      const y = (i - x) / width;
      pixels.push(i);
      sx += x;
      sy += y;
      depth = Math.max(depth, diff[i] as number);
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0) top = visit(i - 1, top);
      if (x < width - 1) top = visit(i + 1, top);
      if (y > 0) top = visit(i - width, top);
      if (y < height - 1) top = visit(i + width, top);
    }
    const n = pixels.length;
    if (n < o.minArea) continue;
    const w = x1 - x0 + 1;
    const h = y1 - y0 + 1;
    if (w > o.maxSize || h > o.maxSize || n / (w * h) < o.minFill || Math.max(w, h) / Math.min(w, h) > o.maxAspect) {
      rejected.shape++;
      continue;
    }
    compact.push({ pixels, x: sx / n, y: sy / n, w, h, depth });
  }

  function visit(j: number, top: number): number {
    if (!seen[j] && (diff[j] as number) > o.threshold) {
      seen[j] = 1;
      stack[top++] = j;
    }
    return top;
  }

  // Roughness around each compact blob: mean |diff| with every compact blob left out (normalized box filter, read at
  // the centroid only). Shape-rejected blobs (ridges, waves, a line) stay in: they are the texture.
  const weight = new Float32Array(size).fill(1);
  for (const blob of compact) for (const i of blob.pixels) weight[i] = 0;
  const weighted = new Float32Array(size);
  for (let i = 0; i < size; i++) weighted[i] = Math.abs(diff[i] as number) * (weight[i] as number);
  const num = boxBlur(weighted, width, height, o.roughRadius, 1);
  const den = boxBlur(weight, width, height, o.roughRadius, 1);

  // Dust spots stand apart; dark blobs in a crowd are texture the roughness does not see (it leaves them out).
  const crowd2 = o.crowdRadius * o.crowdRadius;
  const byX = [...compact].sort((a, b) => a.x - b.x);
  const neighbours = new Map<Blob, number>();
  for (let a = 0; a < byX.length; a++) {
    const p = byX[a] as Blob;
    for (let b = a + 1; b < byX.length; b++) {
      const q = byX[b] as Blob;
      if (q.x - p.x > o.crowdRadius) break;
      if ((q.x - p.x) ** 2 + (q.y - p.y) ** 2 <= crowd2) {
        neighbours.set(p, (neighbours.get(p) ?? 0) + 1);
        neighbours.set(q, (neighbours.get(q) ?? 0) + 1);
      }
    }
  }

  const spots: DustSpot[] = [];
  for (const blob of compact) {
    const i = Math.round(blob.y) * width + Math.round(blob.x);
    const share = den[i] as number;
    const roughness = share < 0.2 ? Number.POSITIVE_INFINITY : (num[i] as number) / share;
    if (blob.depth > o.maxDepth) {
      rejected.deep++;
      continue;
    }
    const background = wide[i] as number;
    if (background < o.minBackground || blob.depth > o.maxRelativeDepth * background) {
      rejected.dark++;
      continue;
    }
    if (roughness > o.maxRoughness) {
      rejected.texture++;
      continue;
    }
    if ((neighbours.get(blob) ?? 0) > o.maxNeighbours) {
      rejected.crowd++;
      continue;
    }
    spots.push({
      x: blob.x,
      y: blob.y,
      d: Math.max(blob.w, blob.h),
      depth: Math.round(blob.depth * 10) / 10,
      n: blob.pixels.length,
      roughness: Math.round(roughness * 100) / 100,
      background: Math.round(background)
    });
  }
  return { spots, rejected };
}
