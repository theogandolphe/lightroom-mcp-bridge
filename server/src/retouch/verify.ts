/**
 * Verified spots: after remove_spots, the render before and the render after are compared
 * (`changedAreas`), and each spot is matched to the change it made: where it landed against where it was aimed, and
 * how much of what was aimed at is still there. Only the doubtful fills go to the eye, as 1:1 crops.
 *
 * All positions are fractions of the preview (the cropped photo as get_preview shows it); a spot's `size` is its
 * diameter as a fraction of the preview width, as remove_spots takes it.
 */
import type { ChangedArea } from '../image/changes.js';
import type { Point } from '../masks/geometry.js';
import type { Pixels } from './spots.js';

export const SPOT_VERIFY = {
  /** Long edge of the two renders compared (the size of get_preview and of "preview": true, so a kept one serves). */
  edge: 1600,
  /** Changed areas whose center lies within this many spot radii of the aim, or that touch the spot, belong to it. */
  searchRadii: 4,
  /** A spot with nothing near it takes the nearest unclaimed change up to this fraction of the preview width away (Upright and lens offsets of 1–4 %). */
  farFraction: 0.06,
  /** The change landed off when its center is more than this many radii from the aim. */
  offRadii: 1,
  /** The change spread when its box is more than this many spot diameters across. */
  spreadDiameters: 3,
  /** Contrast of the aimed object against its ring (levels, 0–441) under which nothing is measured as "left". */
  minContrast: 12,
  /** More than this share of the object's contrast still there after the fill: flagged. */
  leftPct: 40,
  /** A spot radius is never taken under this many preview pixels (a dust speck still has a ring around it). */
  minRadiusPx: 2,
  /** Crops returned at 1:1, at most. */
  maxCrops: 4,
  /** A crop shows this many spot diameters around the spot (and its landing), at least `minCropFraction` of the width. */
  cropDiameters: 4,
  minCropFraction: 0.03
} as const;

export interface AimedSpot {
  at: Point;
  size: number;
}

export type SpotVerdict = 'ok' | 'off' | 'nothing' | 'spread' | 'shared' | 'left';

export interface SpotLanding {
  /** 1-based, in the order of the call. */
  spot: number;
  aimed: Point;
  /** Center of the change it made (fractions of the preview). */
  landed?: Point;
  /** Landing minus aim: fractions of the preview, pixels of the compared render, and spot radii. */
  offset?: { dx: number; dy: number; dxPx: number; dyPx: number; px: number; radii: number };
  /** The changed area it was matched to. */
  area?: ChangedArea;
  /** Other spots whose changes joined this one's into one area. */
  sharedWith?: number[];
  /** Contrast of the aimed object against its surroundings before and after, and the share left. */
  contrast?: ObjectContrast;
  verdict: SpotVerdict;
  flagged: boolean;
  note: string;
}

export interface SpotMatch {
  spots: SpotLanding[];
  /** Changes that belong to no spot. */
  unexplained: ChangedArea[];
}

const round4 = (v: number): number => Math.round(v * 1e4) / 1e4;

/** Distance in pixels from a point to a box (0 inside). */
function toBox(px: number, py: number, box: { x0: number; y0: number; x1: number; y1: number }): number {
  const dx = Math.max(box.x0 - px, 0, px - box.x1);
  const dy = Math.max(box.y0 - py, 0, py - box.y1);
  return Math.hypot(dx, dy);
}

/**
 * Matches each aimed spot to the change it made. A change belongs to the nearest spot within `searchRadii` radii (or
 * touching the spot); a change two spots touch is shared by both; a spot left without one takes the nearest unclaimed
 * change within `farFraction` of the width (a spot moved by the Upright warp). Pure: frame = the compared render's size.
 */
export function matchSpots(spots: readonly AimedSpot[], areas: readonly ChangedArea[], frame: { width: number; height: number }, options = SPOT_VERIFY): SpotMatch {
  const W = frame.width;
  const H = frame.height;
  const geo = spots.map((s) => ({ x: s.at[0] * W, y: s.at[1] * H, r: Math.max(options.minRadiusPx, (s.size * W) / 2) }));
  const boxes = areas.map((a) => ({ x0: a.x * W, y0: a.y * H, x1: (a.x + a.w) * W, y1: (a.y + a.h) * H, cx: a.cx * W, cy: a.cy * H }));
  const touches = (s: number, a: number): boolean => {
    const g = geo[s] as (typeof geo)[number];
    return toBox(g.x, g.y, boxes[a] as (typeof boxes)[number]) <= g.r;
  };
  const distance = (s: number, a: number): number => {
    const g = geo[s] as (typeof geo)[number];
    const b = boxes[a] as (typeof boxes)[number];
    return Math.hypot(b.cx - g.x, b.cy - g.y);
  };

  // Nearest first: a spot takes a free change near it, or one it touches even if another spot has it.
  const pairs: Array<{ s: number; a: number; d: number }> = [];
  spots.forEach((_, s) => {
    areas.forEach((_, a) => {
      const d = distance(s, a);
      if (d <= options.searchRadii * (geo[s] as (typeof geo)[number]).r || touches(s, a)) pairs.push({ s, a, d });
    });
  });
  pairs.sort((p, q) => p.d - q.d);
  const of = new Map<number, number>();
  const holders = new Map<number, number[]>();
  const far = new Set<number>();
  const claim = (s: number, a: number): void => {
    of.set(s, a);
    holders.set(a, [...(holders.get(a) ?? []), s]);
  };
  for (const { s, a } of pairs) {
    if (of.has(s)) continue;
    if (!holders.has(a) || touches(s, a)) claim(s, a);
  }
  // A spot with nothing near: the nearest change nobody claimed, not too far.
  spots.forEach((_, s) => {
    if (of.has(s)) return;
    let best: { a: number; d: number } | undefined;
    areas.forEach((_, a) => {
      if (holders.has(a)) return;
      const d = distance(s, a);
      if (d <= options.farFraction * W && (!best || d < best.d)) best = { a, d };
    });
    if (best) {
      claim(s, best.a);
      far.add(s);
    }
  });

  const out: SpotLanding[] = spots.map((spot, s) => {
    const g = geo[s] as (typeof geo)[number];
    const a = of.get(s);
    const base = { spot: s + 1, aimed: [round4(spot.at[0]), round4(spot.at[1])] as Point };
    if (a === undefined) {
      return { ...base, verdict: 'nothing', flagged: true, note: 'no change found at or near the spot: it did not apply there, the object was too faint to measure, or the fill matched what was there' };
    }
    const area = areas[a] as ChangedArea;
    const b = boxes[a] as (typeof boxes)[number];
    const others = (holders.get(a) ?? []).filter((o) => o !== s).map((o) => o + 1);
    if (others.length > 0) {
      const flagged = !touches(s, a);
      return {
        ...base,
        area,
        sharedWith: others,
        verdict: 'shared',
        flagged,
        note: flagged
          ? `its change joined those of spot ${others.join(', ')} and does not reach the aimed spot`
          : `its change joined those of spot ${others.join(', ')} into one area: not measured on its own`
      };
    }
    const dxPx = b.cx - g.x;
    const dyPx = b.cy - g.y;
    const px = Math.hypot(dxPx, dyPx);
    const radii = px / g.r;
    const landing = {
      ...base,
      area,
      landed: [area.cx, area.cy] as Point,
      offset: { dx: round4(dxPx / W), dy: round4(dyPx / H), dxPx: Math.round(dxPx), dyPx: Math.round(dyPx), px: Math.round(px * 10) / 10, radii: Math.round(radii * 100) / 100 }
    };
    if (radii > options.offRadii) {
      return {
        ...landing,
        verdict: 'off',
        flagged: true,
        note: `landed ${landing.offset.radii} radii from the aim${far.has(s) ? ' (the nearest change, outside the search radius)' : ''}`
      };
    }
    const across = Math.max(b.x1 - b.x0, b.y1 - b.y0);
    if (across > options.spreadDiameters * 2 * g.r) {
      return { ...landing, verdict: 'spread', flagged: true, note: `the change spreads over ${Math.round(across / (2 * g.r))} spot diameters` };
    }
    return { ...landing, verdict: 'ok', flagged: false, note: 'landed on the aim' };
  });
  const used = new Set(of.values());
  return { spots: out, unexplained: areas.filter((_, a) => !used.has(a)) };
}

export interface ObjectContrast {
  /** How much the aimed disc stands out from its ring, before and after (RGB distance, levels). */
  before: number;
  after: number;
  /** Share of the contrast left after the fill; absent when the object was too faint to measure. */
  leftPct?: number;
}

/** How much a disc stands out from the ring around it: the 95th percentile of its distance to the ring's median color, less the ring's own spread. */
export function discContrast(px: Pixels, at: Point, size: number, minRadiusPx: number = SPOT_VERIFY.minRadiusPx): number {
  const r = Math.max(minRadiusPx, (size * px.width) / 2);
  const cx = at[0] * px.width;
  const cy = at[1] * px.height;
  const inner = r * 1.4;
  const outer = r * 2.2;
  const ring: Array<[number, number, number]> = [];
  const disc: Array<[number, number, number]> = [];
  const x0 = Math.max(0, Math.floor(cx - outer));
  const x1 = Math.min(px.width - 1, Math.ceil(cx + outer));
  const y0 = Math.max(0, Math.floor(cy - outer));
  const y1 = Math.min(px.height - 1, Math.ceil(cy + outer));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      const i = (y * px.width + x) * 3;
      const c: [number, number, number] = [px.data[i] ?? 0, px.data[i + 1] ?? 0, px.data[i + 2] ?? 0];
      if (d <= r) disc.push(c);
      else if (d >= inner && d <= outer) ring.push(c);
    }
  }
  if (disc.length === 0 || ring.length === 0) return 0;
  const median = (k: 0 | 1 | 2): number => {
    const values = ring.map((c) => c[k]).sort((p, q) => p - q);
    return values[Math.floor(values.length / 2)] ?? 0;
  };
  const m: [number, number, number] = [median(0), median(1), median(2)];
  const dist = (c: [number, number, number]): number => Math.hypot(c[0] - m[0], c[1] - m[1], c[2] - m[2]);
  const p95 = (list: Array<[number, number, number]>): number => {
    const values = list.map(dist).sort((p, q) => p - q);
    return values[Math.min(values.length - 1, Math.floor(values.length * 0.95))] ?? 0;
  };
  return Math.max(0, p95(disc) - p95(ring));
}

/** The aimed object's contrast before and after the fill, and the share of it left. */
export function objectLeft(before: Pixels, after: Pixels, spot: AimedSpot, options = SPOT_VERIFY): ObjectContrast {
  const b = discContrast(before, spot.at, spot.size, options.minRadiusPx);
  const a = discContrast(after, spot.at, spot.size, options.minRadiusPx);
  const out: ObjectContrast = { before: Math.round(b), after: Math.round(a) };
  if (b >= options.minContrast) out.leftPct = Math.min(100, Math.round((100 * a) / b));
  return out;
}

/** Adds the "left" measure to a landing: a fill that left more than `leftPct` of the object is flagged. */
export function withContrast(landing: SpotLanding, contrast: ObjectContrast, options = SPOT_VERIFY): SpotLanding {
  const out = { ...landing, contrast };
  if (contrast.leftPct !== undefined && contrast.leftPct > options.leftPct && (landing.verdict === 'ok' || (landing.verdict === 'shared' && !landing.flagged))) {
    return { ...out, verdict: 'left', flagged: true, note: `${contrast.leftPct} % of the object's contrast is still there` };
  }
  return out;
}

/** The order the doubtful spots are shown in: nothing changed, object left, landed off, spread, shared. */
const SEVERITY: Record<SpotVerdict, number> = { nothing: 0, left: 1, off: 2, spread: 3, shared: 4, ok: 5 };

/** The flagged spots to zoom on, most doubtful first, at most `maxCrops`. */
export function cropsToShow(landings: readonly SpotLanding[], options = SPOT_VERIFY): SpotLanding[] {
  return landings
    .filter((l) => l.flagged)
    .sort((p, q) => SEVERITY[p.verdict] - SEVERITY[q.verdict] || p.spot - q.spot)
    .slice(0, options.maxCrops);
}

/** The rectangle (fractions of the preview) of a spot's crop: the spot and where it landed, with room around. */
export function cropRegion(landing: SpotLanding, size: number, frame: { width: number; height: number }, options = SPOT_VERIFY): { name: string; x: number; y: number; w: number; h: number } {
  const aspect = frame.width / frame.height;
  const points: Point[] = [landing.aimed];
  if (landing.landed) points.push(landing.landed);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const side = Math.max(options.minCropFraction, size * options.cropDiameters);
  const w = Math.min(1, Math.max(side, Math.max(...xs) - Math.min(...xs) + side));
  const h = Math.min(1, Math.max(side * aspect, Math.max(...ys) - Math.min(...ys) + side * aspect));
  const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
  const cy = (Math.max(...ys) + Math.min(...ys)) / 2;
  const x = Math.min(1 - w, Math.max(0, cx - w / 2));
  const y = Math.min(1 - h, Math.max(0, cy - h / 2));
  return { name: `spot ${landing.spot}`, x: round4(x), y: round4(y), w: round4(w), h: round4(h) };
}

const f3 = (v: number): string => v.toFixed(3);

/** One line per spot. */
export function landingText(l: SpotLanding, size: number, frame: { width: number; height: number }): string {
  const r = Math.max(SPOT_VERIFY.minRadiusPx, (size * frame.width) / 2);
  const head = `  ${l.flagged ? 'CHECK' : 'ok   '} spot ${l.spot} aimed at (${f3(l.aimed[0])}, ${f3(l.aimed[1])}), radius ${Math.round(r)} px`;
  const where = l.landed && l.offset
    ? `: change centered at (${f3(l.landed[0])}, ${f3(l.landed[1])}), offset ${l.offset.dx >= 0 ? '+' : ''}${f3(l.offset.dx)}, ${l.offset.dy >= 0 ? '+' : ''}${f3(l.offset.dy)} ` +
      `(${l.offset.dxPx >= 0 ? '+' : ''}${l.offset.dxPx}, ${l.offset.dyPx >= 0 ? '+' : ''}${l.offset.dyPx} px, ${l.offset.radii} radii)`
    : '';
  const left = l.contrast
    ? l.contrast.leftPct !== undefined
      ? `; object contrast ${l.contrast.before} → ${l.contrast.after} (${l.contrast.leftPct} % left)`
      : `; object too faint to measure what is left (contrast ${l.contrast.before})`
    : '';
  return `${head}${where}${left} — ${l.note}.`;
}
