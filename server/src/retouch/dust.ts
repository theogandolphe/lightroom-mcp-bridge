/**
 * remove_dust in Lightroom: aiming heal spots at dust found on a render.
 *
 * Spots live in the camera frame of the raw, before the lens profile's distortion correction, Upright and the manual
 * Transform warp the picture; the bridge maps preview positions through the crop and the orientation only
 * (src/masks/geometry.ts). On a warped photo a spot aimed on the render lands 1–4 % off (measured on a full run),
 * several times the size of a dust spot. So when a warp is on, the dust is searched on a render made with the warps
 * set to neutral for that one render (crop, angle and orientation kept), where the mapping is exact; the warps go back
 * in the same write as the spots.
 *
 * The spots the eye judges are found on the render as delivered (warps on). The two searches are paired by fitting a
 * smooth map from the unwarped render to the delivered one on the dust spots themselves (they are the same specks),
 * so `skip` and `area`, given on the delivered render, pick which aimed spots are written.
 */
import type { Point } from '../masks/geometry.js';

/** A warp setting: its neutral value, and whether it only counts with the lens profile on. */
interface WarpKey {
  key: string;
  neutral: number;
  label: string;
  needsProfile?: boolean;
}

export const WARP_KEYS: readonly WarpKey[] = [
  { key: 'PerspectiveUpright', neutral: 0, label: 'Upright' },
  { key: 'PerspectiveVertical', neutral: 0, label: 'Transform vertical' },
  { key: 'PerspectiveHorizontal', neutral: 0, label: 'Transform horizontal' },
  { key: 'PerspectiveRotate', neutral: 0, label: 'Transform rotate' },
  { key: 'PerspectiveScale', neutral: 100, label: 'Transform scale' },
  { key: 'PerspectiveAspect', neutral: 0, label: 'Transform aspect' },
  { key: 'PerspectiveX', neutral: 0, label: 'Transform X offset' },
  { key: 'PerspectiveY', neutral: 0, label: 'Transform Y offset' },
  { key: 'ReshapeAmount', neutral: 0, label: 'Upright projection' },
  { key: 'LensProfileDistortionScale', neutral: 0, label: 'lens profile distortion', needsProfile: true },
  { key: 'LensManualDistortionAmount', neutral: 0, label: 'manual distortion' }
];

/** Every key read to decide (the warp keys and the lens profile switch). */
export const WARP_READ_KEYS: readonly string[] = [...WARP_KEYS.map((k) => k.key), 'LensProfileEnable'];

/** Crop keys compared before and after the warps are set to neutral (Lightroom may refit a constrained crop). */
export const CROP_KEYS: readonly string[] = ['CropLeft', 'CropTop', 'CropRight', 'CropBottom', 'CropAngle', 'HasCrop', 'CropConstrainToWarp'];

export interface WarpState {
  /** The warps that move pixels on this photo. */
  active: string[];
  /** The values that turn them off. */
  neutral: Record<string, number>;
  /** Their current values, to put back. */
  saved: Record<string, number>;
}

/** Which settings warp the photo, from its Develop settings. */
export function warpState(settings: Record<string, unknown>): WarpState {
  const profileOn = settings.LensProfileEnable === 1 || settings.LensProfileEnable === true;
  const out: WarpState = { active: [], neutral: {}, saved: {} };
  for (const w of WARP_KEYS) {
    const value = settings[w.key];
    if (typeof value !== 'number' || Math.abs(value - w.neutral) < 1e-9) continue;
    if (w.needsProfile && !profileOn) continue;
    out.active.push(w.label);
    out.neutral[w.key] = w.neutral;
    out.saved[w.key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Pairing the two searches

/** A map from the unwarped render to the delivered one (fractions of each). */
export interface WarpFit {
  kind: 'cubic' | 'quadratic' | 'affine' | 'shift' | 'none';
  map: (p: Point) => Point;
  /** Spot pairs the map rests on. */
  pairs: number;
  /** Root mean square distance of those pairs after the map, fraction of the frame. */
  rms: number;
}

/** Candidate pairs farther apart than this (fraction of the frame) are not the same speck: warps move 1–4 %. */
export const PAIR_REACH = 0.06;
/** A pair agrees with a model when the mapped point lands this close (fraction of the frame). */
export const PAIR_TOLERANCE = 0.006;

const identity: WarpFit = { kind: 'none', map: (p) => p, pairs: 0, rms: 0 };

type Terms = (p: Point) => number[];
/** Terms of the models, on coordinates centered on the frame (a lens profile bends around the center: odd powers). */
const AFFINE: Terms = ([x, y]) => [1, x - 0.5, y - 0.5];
const QUADRATIC: Terms = ([x, y]) => {
  const u = x - 0.5;
  const v = y - 0.5;
  return [1, u, v, u * u, u * v, v * v];
};
const CUBIC: Terms = ([x, y]) => {
  const u = x - 0.5;
  const v = y - 0.5;
  return [1, u, v, u * u, u * v, v * v, u * u * u, u * u * v, u * v * v, v * v * v];
};
const REFINE: ReadonlyArray<{ terms: Terms; need: number; kind: WarpFit['kind'] }> = [
  { terms: AFFINE, need: 4, kind: 'affine' },
  { terms: QUADRATIC, need: 8, kind: 'quadratic' },
  { terms: CUBIC, need: 16, kind: 'cubic' }
];

/** Least squares of a linear model in `terms` for each coordinate; undefined when singular. */
function fitTerms(src: readonly Point[], dst: readonly Point[], terms: Terms): ((p: Point) => Point) | undefined {
  const n = terms([0, 0]).length;
  if (src.length < n) return undefined;
  const ata = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  const atx = new Array<number>(n).fill(0);
  const aty = new Array<number>(n).fill(0);
  src.forEach((p, i) => {
    const t = terms(p);
    const q = dst[i] as Point;
    for (let r = 0; r < n; r++) {
      atx[r] = (atx[r] as number) + (t[r] as number) * q[0];
      aty[r] = (aty[r] as number) + (t[r] as number) * q[1];
      for (let c = 0; c < n; c++) (ata[r] as number[])[c] = ((ata[r] as number[])[c] as number) + (t[r] as number) * (t[c] as number);
    }
  });
  const cx = solve(ata, atx);
  const cy = solve(ata, aty);
  if (!cx || !cy) return undefined;
  return (p) => {
    const t = terms(p);
    let x = 0;
    let y = 0;
    for (let r = 0; r < n; r++) {
      x += (cx[r] as number) * (t[r] as number);
      y += (cy[r] as number) * (t[r] as number);
    }
    return [x, y];
  };
}

/** Gaussian elimination with partial pivoting; undefined when the system is singular. */
function solve(matrix: number[][], rhs: number[]): number[] | undefined {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i] as number]);
  for (let c = 0; c < n; c++) {
    let pivot = c;
    for (let r = c + 1; r < n; r++) if (Math.abs((a[r] as number[])[c] as number) > Math.abs((a[pivot] as number[])[c] as number)) pivot = r;
    if (Math.abs((a[pivot] as number[])[c] as number) < 1e-12) return undefined;
    [a[c], a[pivot]] = [a[pivot] as number[], a[c] as number[]];
    const row = a[c] as number[];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const other = a[r] as number[];
      const f = (other[c] as number) / (row[c] as number);
      if (f === 0) continue;
      for (let k = c; k <= n; k++) other[k] = (other[k] as number) - f * (row[k] as number);
    }
  }
  return a.map((row, i) => (row[n] as number) / (row[i] as number));
}

const dist = (a: Point, b: Point): number => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** Seeded uniform numbers (mulberry32): the same search pairs the same way every time. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One to one pairs (src index, dst index) whose mapped distance is under `tolerance`, nearest first. */
function pairsUnder(src: readonly Point[], dst: readonly Point[], map: (p: Point) => Point, tolerance: number): Array<[number, number]> {
  const all: Array<[number, number, number]> = [];
  src.forEach((p, i) => {
    const m = map(p);
    dst.forEach((q, j) => {
      const d = dist(m, q);
      if (d < tolerance) all.push([i, j, d]);
    });
  });
  all.sort((a, b) => a[2] - b[2]);
  const usedI = new Set<number>();
  const usedJ = new Set<number>();
  const out: Array<[number, number]> = [];
  for (const [i, j] of all) {
    if (usedI.has(i) || usedJ.has(j)) continue;
    usedI.add(i);
    usedJ.add(j);
    out.push([i, j]);
  }
  return out;
}

function rmsOf(src: readonly Point[], dst: readonly Point[], map: (p: Point) => Point, pairs: ReadonlyArray<[number, number]>): number {
  if (pairs.length === 0) return 0;
  const sq = pairs.reduce((sum, [i, j]) => sum + dist(map(src[i] as Point), dst[j] as Point) ** 2, 0);
  return Math.sqrt(sq / pairs.length);
}

/**
 * Fits the map from the unwarped render (`src`, fractions) to the delivered one (`dst`): the same dust specks seen
 * twice. Three candidate pairs (closer than PAIR_REACH) at a time propose an affine map, the one most pairs agree with
 * wins (seeded, so the result does not change between calls), then it is refitted on its pairs: affine from four,
 * quadratic from eight, cubic from sixteen (a lens profile bends the frame; Upright tilts it). One or two specks give
 * a shift.
 */
export function fitWarp(src: readonly Point[], dst: readonly Point[]): WarpFit {
  const candidates: Array<[number, number]> = [];
  src.forEach((p, i) => dst.forEach((q, j) => (dist(p, q) < PAIR_REACH ? candidates.push([i, j]) : undefined)));
  if (candidates.length === 0) return identity;

  let best: { map: (p: Point) => Point; pairs: Array<[number, number]> } | undefined;
  const consider = (map: ((p: Point) => Point) | undefined): void => {
    if (!map) return;
    const pairs = pairsUnder(src, dst, map, PAIR_TOLERANCE * 1.5);
    if (!best || pairs.length > best.pairs.length || (pairs.length === best.pairs.length && rmsOf(src, dst, map, pairs) < rmsOf(src, dst, best.map, best.pairs))) {
      best = { map, pairs };
    }
  };

  // Shifts from single pairs (enough for one or two specks, and a fallback).
  for (const [i, j] of candidates) {
    const dx = (dst[j] as Point)[0] - (src[i] as Point)[0];
    const dy = (dst[j] as Point)[1] - (src[i] as Point)[1];
    consider((p) => [p[0] + dx, p[1] + dy]);
  }
  const shift = best;
  // Affine maps from three pairs.
  if (candidates.length >= 3) {
    const next = random(candidates.length * 7919 + src.length);
    const tries = Math.min(600, candidates.length ** 3);
    for (let t = 0; t < tries; t++) {
      const pick = [0, 0, 0].map(() => candidates[Math.floor(next() * candidates.length)] as [number, number]);
      const [a, b, c] = pick as [[number, number], [number, number], [number, number]];
      if (new Set([a[0], b[0], c[0]]).size < 3 || new Set([a[1], b[1], c[1]]).size < 3) continue;
      consider(fitTerms(pick.map(([i]) => src[i] as Point), pick.map(([, j]) => dst[j] as Point), AFFINE));
    }
  }
  if (!best) return identity;

  let kind: WarpFit['kind'] = best === shift ? 'shift' : 'affine';
  let map = best.map;
  let pairs = best.pairs;
  // Refine on the agreeing pairs: affine by least squares, then quadratic and cubic when there are enough.
  for (const step of REFINE) {
    if (pairs.length < step.need) break;
    const refined = fitTerms(pairs.map(([i]) => src[i] as Point), pairs.map(([, j]) => dst[j] as Point), step.terms);
    if (!refined) break;
    const again = pairsUnder(src, dst, refined, PAIR_TOLERANCE);
    if (again.length < pairs.length * 0.8) break;
    map = refined;
    pairs = again;
    kind = step.kind;
  }
  return { kind, map, pairs: pairs.length, rms: rmsOf(src, dst, map, pairs) };
}

/**
 * For each spot of the delivered render (`wanted`), the spot of the unwarped render that is the same speck, through
 * `fit` (undefined when none lands within `tolerance` of it).
 */
export function pairSpots(wanted: readonly Point[], unwarped: readonly Point[], fit: WarpFit, tolerance = PAIR_TOLERANCE * 1.5): Array<number | undefined> {
  const pairs = pairsUnder(unwarped, wanted, fit.map, tolerance);
  const out: Array<number | undefined> = wanted.map(() => undefined);
  for (const [i, j] of pairs) out[j] = i;
  return out;
}
