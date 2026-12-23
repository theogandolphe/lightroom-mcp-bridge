/**
 * Spot removal (Remove panel, Heal and Clone): the `RetouchAreas` list of the Develop settings.
 *
 * One spot, as Lightroom Classic 15.6 stores a heal spot (spots made by hand and by the bridge):
 *   SpotType / spotType "heal" | "clone", Method "gaussian", HealVersion 2, Opacity / opacity, Feather, Seed / seed,
 *   SourceState / sourceState "sourceAutoComputed", the source as SourceX / sourceX and OffsetY / sourceY, the spot
 *   as centerX, centerY, radius, and Masks = [Mask/Ellipse X, Y, SizeX = SizeY = radius, Alpha 0, CenterValue 1,
 *   PerimeterValue 0, MaskValue 1, ids].
 * Positions are camera-frame fractions of the uncropped photo, like masks (src/masks/geometry.ts); the radius is taken
 * as a fraction of the long side, like a brush radius. Content-Aware spots carry data only Lightroom computes and are
 * not written.
 */
import sharp from 'sharp';
import { type MaskFrame, maskToPreview, type Point, previewLengthToRadius, previewToMask, radiusToPreviewLength } from '../masks/geometry.js';
import { type Raw, syncId, uuid } from '../masks/model.js';

export const SPOT_TYPES = ['heal', 'clone'] as const;
export type SpotType = (typeof SPOT_TYPES)[number];

/** A spot as the tools speak of it: preview fractions, size = diameter as a fraction of the preview width. */
export interface PreviewSpot {
  at: Point;
  size: number;
  from: Point;
  type: string;
  opacity: number;
  feather: number;
}

const round6 = (v: number): number => Math.round(v * 1e6) / 1e6;

/** A new spot in Lightroom's format. `center`, `source` in camera fractions, `radius` a fraction of the long side. */
export function buildSpot(options: { type: SpotType; center: Point; source: Point; radius: number; opacity?: number; feather?: number }): Raw {
  const [cx, cy] = [round6(options.center[0]), round6(options.center[1])];
  const [sx, sy] = [round6(options.source[0]), round6(options.source[1])];
  const radius = round6(options.radius);
  const opacity = round6(options.opacity ?? 1);
  const feather = round6(options.feather ?? 0);
  return {
    HealVersion: 2,
    SpotType: options.type,
    spotType: options.type,
    Method: 'gaussian',
    Opacity: opacity,
    opacity,
    Feather: feather,
    Seed: 2,
    seed: 2,
    SourceState: 'sourceAutoComputed',
    sourceState: 'sourceAutoComputed',
    SourceX: sx,
    sourceX: sx,
    OffsetY: sy,
    sourceY: sy,
    centerX: cx,
    centerY: cy,
    radius,
    Masks: [
      {
        What: 'Mask/Ellipse',
        X: cx,
        Y: cy,
        SizeX: radius,
        SizeY: radius,
        Alpha: 0,
        CenterValue: 1,
        PerimeterValue: 0,
        MaskValue: 1,
        MaskActive: true,
        MaskBlendMode: 0,
        MaskInverted: false,
        MaskID: uuid(),
        MaskSyncID: syncId()
      }
    ]
  };
}

/** The spots of a `RetouchAreas` value (an empty Lua table arrives as [] or {}). */
export function readSpots(value: unknown): Raw[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Raw => item !== null && typeof item === 'object' && !Array.isArray(item));
}

const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** Where a stored spot shows on the preview. */
export function spotOnPreview(mf: MaskFrame, spot: Raw): PreviewSpot {
  const type = typeof spot.SpotType === 'string' ? spot.SpotType : typeof spot.spotType === 'string' ? spot.spotType : 'heal';
  const center: Point = [num(spot.centerX), num(spot.centerY)];
  const source: Point = [num(spot.SourceX ?? spot.sourceX), num(spot.OffsetY ?? spot.sourceY)];
  return {
    at: maskToPreview(mf, center),
    from: maskToPreview(mf, source),
    size: Math.round(radiusToPreviewLength(mf, num(spot.radius)) * 2 * 1e4) / 1e4,
    type,
    opacity: num(spot.Opacity ?? spot.opacity, 1),
    feather: num(spot.Feather, 0)
  };
}

/** A spot of the tools turned into Lightroom's terms. */
export function spotToCamera(mf: MaskFrame, spot: { at: Point; size: number; from: Point }): { center: Point; source: Point; radius: number } {
  return {
    center: previewToMask(mf, spot.at),
    source: previewToMask(mf, spot.from),
    radius: previewLengthToRadius(mf, spot.size / 2)
  };
}

const f2 = (v: number): string => v.toFixed(2);

/** "heal at (0.33, 0.57), size 0.04, from (0.37, 0.57)" */
export function spotText(s: PreviewSpot): string {
  const extra = [s.opacity < 1 ? `opacity ${Math.round(s.opacity * 100)}` : '', s.feather > 0 ? `feather ${Math.round(s.feather * 100)}` : '']
    .filter((t) => t !== '')
    .join(', ');
  return `${s.type} at (${f2(s.at[0])}, ${f2(s.at[1])}), size ${f2(s.size)}, from (${f2(s.from[0])}, ${f2(s.from[1])})${extra ? `, ${extra}` : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Choosing a source patch on the preview

/** A decoded preview: RGB pixels, upright. */
export interface Pixels {
  data: Buffer;
  width: number;
  height: number;
}

export async function decodePreview(jpeg: Buffer, maxEdge = 1024): Promise<Pixels> {
  const { data, info } = await sharp(jpeg)
    .rotate()
    .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

const inPicture = (px: Pixels, x: number, y: number): boolean => x >= 0 && y >= 0 && x <= px.width - 1 && y <= px.height - 1;

/** RGB at (x, y), nearest pixel. */
function rgbAt(px: Pixels, x: number, y: number): [number, number, number] {
  const xi = Math.min(px.width - 1, Math.max(0, Math.round(x)));
  const yi = Math.min(px.height - 1, Math.max(0, Math.round(y)));
  const i = (yi * px.width + xi) * 3;
  return [px.data[i] as number, px.data[i + 1] as number, px.data[i + 2] as number];
}

/** Color bin: 16 levels a channel. */
const binOf = (c: [number, number, number]): number => ((c[0] >> 4) << 8) | ((c[1] >> 4) << 4) | (c[2] >> 4);

export interface SourceCandidate {
  /** Preview fractions. */
  point: Point;
  score: number;
  /** Mean color difference between the spot's surroundings and the candidate's, capped at 80 per pixel. */
  error: number;
  /** Share of the candidate disc in colors its own surroundings do not have (an object of its own). */
  clutter: number;
}

/**
 * Ranks the source candidates of a spot, best first, the way content-aware fill picks a patch: the surroundings of
 * the spot (a ring 1.15 to 1.8 radii out) are compared pixel by pixel with the same ring around each candidate, so the
 * source is a place where the wall, the sky or the sand goes on the same way, in the same light, with its lines at the
 * same places. Each difference is capped, so a sign next to the spot weighs no more than a plain mismatch.
 * A candidate whose disc holds colors its own ring does not (a stone, a second spot: something a heal would copy in)
 * is marked down; a line that runs through the ring and the disc is not. Candidates lie 2.2 to 10 radii away, fully
 * inside the preview and clear of the spots to avoid, and the nearer of two equal candidates wins.
 * `at` in preview fractions, `size` = diameter as a fraction of the preview width.
 */
export function rankSources(px: Pixels, at: Point, size: number, avoid: ReadonlyArray<{ at: Point; size: number }> = []): SourceCandidate[] {
  const radius = Math.max(1, (size * px.width) / 2);
  const cx = at[0] * px.width;
  const cy = at[1] * px.height;
  const inner = radius * 1.15;
  const outer = radius * 1.8;
  const step = Math.max(1, radius / 6);
  const ring: Array<{ dx: number; dy: number; rgb: [number, number, number] }> = [];
  const disc: Array<[number, number]> = [];
  for (let dy = -outer; dy <= outer; dy += step) {
    for (let dx = -outer; dx <= outer; dx += step) {
      const d = Math.hypot(dx, dy);
      if (d <= radius) disc.push([dx, dy]);
      if (d < inner || d > outer || !inPicture(px, cx + dx, cy + dy)) continue;
      ring.push({ dx, dy, rgb: rgbAt(px, cx + dx, cy + dy) });
    }
  }
  const seen = new Uint32Array(4096);
  let stamp = 0;
  const far = radius * 10;
  const gridStep = Math.max(1, radius / 2);
  const out: SourceCandidate[] = [];
  for (let oy = -far; oy <= far; oy += gridStep) {
    for (let ox = -far; ox <= far; ox += gridStep) {
      const distance = Math.hypot(ox, oy);
      if (distance < radius * 2.2 || distance > far) continue;
      const sx = cx + ox;
      const sy = cy + oy;
      if (sx - radius < 0 || sy - radius < 0 || sx + radius > px.width || sy + radius > px.height) continue;
      if (avoid.some((o) => Math.hypot(sx - o.at[0] * px.width, sy - o.at[1] * px.height) < radius * 1.1 + (o.size * px.width) / 2)) continue;
      stamp += 1;
      let error = 0;
      let count = 0;
      for (const s of ring) {
        const x = sx + s.dx;
        const y = sy + s.dy;
        if (!inPicture(px, x, y)) continue;
        const c = rgbAt(px, x, y);
        error += Math.min(80, Math.hypot(c[0] - s.rgb[0], c[1] - s.rgb[1], c[2] - s.rgb[2]));
        count += 1;
        // the colors of the candidate's own ring, one bin of tolerance each way
        const [r, g, b] = [c[0] >> 4, c[1] >> 4, c[2] >> 4];
        for (let i = Math.max(0, r - 1); i <= Math.min(15, r + 1); i += 1) {
          for (let j = Math.max(0, g - 1); j <= Math.min(15, g + 1); j += 1) {
            for (let k = Math.max(0, b - 1); k <= Math.min(15, b + 1); k += 1) seen[(i << 8) | (j << 4) | k] = stamp;
          }
        }
      }
      if (count === 0 || count < ring.length / 2) continue;
      let foreign = 0;
      for (const [dx, dy] of disc) if (seen[binOf(rgbAt(px, sx + dx, sy + dy))] !== stamp) foreign += 1;
      const clutter = disc.length > 0 ? foreign / disc.length : 0;
      const mean = error / count;
      out.push({
        point: [Math.round((sx / px.width) * 1e4) / 1e4, Math.round((sy / px.height) * 1e4) / 1e4],
        score: mean + 60 * clutter + (distance / radius) * 0.8,
        error: mean,
        clutter
      });
    }
  }
  return out.sort((a, b) => a.score - b.score);
}

/** The best source of `rankSources`, or 2.4 radii to the side with the most room when nothing fits. */
export function chooseSource(px: Pixels, at: Point, size: number, avoid: ReadonlyArray<{ at: Point; size: number }> = []): Point {
  const [best] = rankSources(px, at, size, avoid);
  if (best) return best.point;
  const radius = Math.max(1, (size * px.width) / 2);
  const dx = at[0] * px.width < px.width / 2 ? 1 : -1;
  return [Math.min(1, Math.max(0, at[0] + (dx * 2.4 * radius) / px.width)), at[1]];
}
