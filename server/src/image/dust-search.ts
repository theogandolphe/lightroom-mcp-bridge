/**
 * The dust search shared by ps_remove_dust (Photoshop) and remove_dust (Lightroom): the finder of src/image/dust.ts
 * run over a whole photo in tiles at the scale it was calibrated at, and the two views that let the eye check it (the
 * spots circled on the photo, and a grey local-contrast zoom where they are densest).
 *
 * - Scale: the finder was calibrated on a 33 MP photo at half size (short edge 2336 px); a photo is reduced to that
 *   short edge (never enlarged, never more than four times).
 * - Tiles of at most 4096 photo pixels, each with a margin of context, share the area out: a spot counts once, in the
 *   tile whose core holds its centre.
 */
import sharp from 'sharp';
import { findDust, type DustOptions } from './dust.js';
import type { Bounds } from './selection.js';

/** At most this many photo pixels a side per tile (the Photoshop plugin's render limit). */
export const TILE_MAX = 4096;
/** The short edge, in finder pixels, the finder was calibrated at (a 33 MP photo at half size). */
export const FINDER_EDGE = 2336;
/** Finder pixels of context kept around each tile's own part. */
const MARGIN = 96;
/** Smallest removal, in finder pixels across. */
export const MIN_ELLIPSE = 45;

export const DUST_SENSITIVITY: Record<'normal' | 'high', Partial<DustOptions>> = {
  normal: { threshold: 1.6, maxRoughness: 0.9 },
  high: { threshold: 1.3, maxRoughness: 1.2, minBackground: 50 }
};
export type DustSensitivity = keyof typeof DUST_SENSITIVITY;

export type Size = { width: number; height: number };

/** Photo pixels per finder pixel. */
export function dustScale(size: Size): number {
  return Math.max(1, Math.min(4, Math.min(size.width, size.height) / FINDER_EDGE));
}

export interface DustTile {
  /** What is searched. */
  region: Bounds;
  /** The part whose spots this tile reports (the tiles' cores share the area out). */
  core: Bounds;
}

/** Tiles over `area` (photo pixels), each with a margin of context, at most TILE_MAX a side. */
export function planDustTiles(area: Bounds, size: Size, scale: number): DustTile[] {
  const margin = Math.round(MARGIN * scale);
  const coreMax = TILE_MAX - 2 * margin;
  const aw = area.right - area.left;
  const ah = area.bottom - area.top;
  const cols = Math.max(1, Math.ceil(aw / coreMax));
  const rows = Math.max(1, Math.ceil(ah / coreMax));
  const tiles: DustTile[] = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const core = {
        left: area.left + Math.round((c * aw) / cols),
        right: area.left + Math.round(((c + 1) * aw) / cols),
        top: area.top + Math.round((r * ah) / rows),
        bottom: area.top + Math.round(((r + 1) * ah) / rows)
      };
      const region = {
        left: Math.max(0, core.left - margin),
        top: Math.max(0, core.top - margin),
        right: Math.min(size.width, core.right + margin),
        bottom: Math.min(size.height, core.bottom + margin)
      };
      tiles.push({ region, core });
    }
  }
  return tiles;
}

/** A spot in photo pixels. */
export interface FoundSpot {
  x: number;
  y: number;
  /** Across, photo pixels. */
  d: number;
  depth: number;
  roughness: number;
}

export type Rejected = { shape: number; deep: number; dark: number; texture: number; crowd: number };

export function noneRejected(): Rejected {
  return { shape: 0, deep: 0, dark: 0, texture: 0, crowd: 0 };
}

/** The finder on one tile's grey pixels (already at the finder's scale), spots kept in the tile's core, in photo pixels. */
export function spotsOfTile(
  grey: Float32Array,
  width: number,
  height: number,
  tile: DustTile,
  options: Partial<DustOptions>,
  rejected: Rejected
): FoundSpot[] {
  const rw = tile.region.right - tile.region.left;
  const rh = tile.region.bottom - tile.region.top;
  const found = findDust(grey, width, height, options);
  for (const key of Object.keys(found.rejected) as Array<keyof Rejected>) rejected[key] += found.rejected[key];
  const sx = rw / width;
  const sy = rh / height;
  const out: FoundSpot[] = [];
  for (const s of found.spots) {
    const x = tile.region.left + (s.x + 0.5) * sx;
    const y = tile.region.top + (s.y + 0.5) * sy;
    if (x < tile.core.left || x >= tile.core.right || y < tile.core.top || y >= tile.core.bottom) continue;
    out.push({ x: Math.round(x), y: Math.round(y), d: Math.round(s.d * Math.max(sx, sy)), depth: s.depth, roughness: s.roughness });
  }
  return out;
}

export function sortSpots<T extends { x: number; y: number }>(spots: T[]): T[] {
  return spots.sort((a, b) => a.y - b.y || a.x - b.x);
}

export interface ImageSearch {
  spots: FoundSpot[];
  rejected: Rejected;
  /** Size of the image searched (upright). */
  width: number;
  height: number;
  scale: number;
  tiles: number;
}

/**
 * Searches a whole rendered image (a JPEG, at full size for the finder's calibration to hold) for dust, in `area`
 * (image pixels; default the whole image). Decoded once to grey; each tile is reduced to the finder's scale: by
 * default set from the image's short edge, or `scale` (image pixels per finder pixel) when the caller knows the
 * sensor's (a crop of a raw is searched at the scale of the whole frame: dust has one size on the sensor).
 */
export async function searchImage(jpeg: Buffer, options: Partial<DustOptions>, area?: Bounds, scale?: number): Promise<ImageSearch> {
  const { data, info } = await sharp(jpeg).rotate().removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const size = { width: info.width, height: info.height };
  let grey = data;
  if (info.channels !== 1) {
    grey = Buffer.alloc(size.width * size.height);
    for (let i = 0; i < grey.length; i++) grey[i] = data[i * info.channels] as number;
  }
  const used = scale !== undefined && Number.isFinite(scale) ? Math.max(1, Math.min(4, scale)) : dustScale(size);
  const tiles = planDustTiles(area ?? { left: 0, top: 0, right: size.width, bottom: size.height }, size, used);
  const rejected = noneRejected();
  const spots: FoundSpot[] = [];
  for (const tile of tiles) {
    const rw = tile.region.right - tile.region.left;
    const rh = tile.region.bottom - tile.region.top;
    const tw = Math.max(1, Math.round(rw / used));
    const th = Math.max(1, Math.round(rh / used));
    const small = await sharp(grey, { raw: { width: size.width, height: size.height, channels: 1 } })
      .extract({ left: tile.region.left, top: tile.region.top, width: rw, height: rh })
      .resize(tw, th, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const values = new Float32Array(small.info.width * small.info.height);
    for (let i = 0; i < values.length; i++) values[i] = small.data[i * small.info.channels] as number;
    spots.push(...spotsOfTile(values, small.info.width, small.info.height, tile, options, rejected));
  }
  return { spots: sortSpots(spots), rejected, width: size.width, height: size.height, scale: used, tiles: tiles.length };
}

/** The ellipse removed around a spot: twice its size, at least MIN_ELLIPSE finder pixels, inside the frame. */
export function spotEllipse(spot: FoundSpot, size: Size, scale: number): Bounds {
  const half = Math.max(2 * spot.d, MIN_ELLIPSE * scale) / 2;
  return {
    left: Math.max(0, Math.round(spot.x - half)),
    top: Math.max(0, Math.round(spot.y - half)),
    right: Math.min(size.width, Math.round(spot.x + half)),
    bottom: Math.min(size.height, Math.round(spot.y + half))
  };
}

/** The square of `side` px (inside the frame) holding the most spots: where the zoom looks. */
export function densestWindow(spots: ReadonlyArray<{ x: number; y: number }>, size: Size, side: number): Bounds {
  const s = Math.min(side, size.width, size.height);
  const place = (cx: number, cy: number): Bounds => {
    const left = Math.max(0, Math.min(size.width - s, Math.round(cx - s / 2)));
    const top = Math.max(0, Math.min(size.height - s, Math.round(cy - s / 2)));
    return { left, top, right: left + s, bottom: top + s };
  };
  let best = place(size.width / 2, size.height / 2);
  let most = -1;
  for (const spot of spots) {
    const box = place(spot.x, spot.y);
    const inside = spots.filter((o) => o.x >= box.left && o.x < box.right && o.y >= box.top && o.y < box.bottom).length;
    if (inside > most) {
      most = inside;
      best = box;
    }
  }
  return best;
}

/** A circle drawn on a view: an ellipse's box in photo pixels, and its color. */
export interface Mark {
  box: Bounds;
  color?: string;
  /** A number written beside it. */
  label?: string;
}

/** Circles on a render (`k` = render pixels per photo pixel, `origin` = the photo pixel at the render's top left). */
export async function circled(jpeg: Buffer, marks: ReadonlyArray<Bounds | Mark>, origin: { left: number; top: number }, k: number): Promise<Buffer> {
  const meta = await sharp(jpeg).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  const svg = marks
    .map((m) => {
      const mark: Mark = 'box' in m ? m : { box: m };
      const e = mark.box;
      const cx = ((e.left + e.right) / 2 - origin.left) * k;
      const cy = ((e.top + e.bottom) / 2 - origin.top) * k;
      const r = Math.max(5, ((e.right - e.left) / 2) * k);
      const color = mark.color ?? '#00ff66';
      const label = mark.label
        ? `<text x="${(cx + r + 2).toFixed(1)}" y="${(cy - r).toFixed(1)}" font-family="Arial" font-size="13" fill="${color}" stroke="#000" stroke-width="0.6">${mark.label}</text>`
        : '';
      return `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="none" stroke="${color}" stroke-width="2"/>${label}`;
    })
    .join('');
  const overlay = Buffer.from(`<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`);
  return sharp(jpeg).composite([{ input: overlay }]).jpeg({ quality: 85 }).toBuffer();
}

/** Grey local-contrast view (CLAHE): faint dust shows as it does at 100 % on a calibrated screen, and better. */
export async function localContrast(jpeg: Buffer): Promise<Buffer> {
  return sharp(jpeg).greyscale().blur(0.8).clahe({ width: 64, height: 64, maxSlope: 12 }).jpeg({ quality: 88 }).toBuffer();
}
