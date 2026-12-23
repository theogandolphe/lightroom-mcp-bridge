/**
 * Where two renders of the same document differ: the areas a removal layer changed (Photoshop's Find Distractions
 * removes wires and cables without saying where), or where a Lightroom spot really landed (remove_spots verify), as
 * boxes to zoom on and judge at 1:1.
 */
import sharp from 'sharp';

/** A changed area, in fractions of the image (origin top left). */
export interface ChangedArea {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Center of the changed pixels (weighted by how many changed in each cell), fractions of the image. */
  cx: number;
  cy: number;
  /** Share of the frame whose pixels changed inside this area. */
  sharePct: number;
  /** Changed pixels of the analysis inside this area. */
  pixels: number;
}

export interface Changes {
  /** Share of the whole frame that changed. */
  sharePct: number;
  /** Largest first. */
  areas: ChangedArea[];
  /** Size of the analysis, pixels. */
  width: number;
  height: number;
}

export const CHANGES = {
  /** A pixel changed when one channel moved by more than this (JPEG noise between two renders stays under ~6). */
  threshold: 12,
  /** Changed pixels closer than this (in analysis pixels) join one area: a wire removed in pieces stays one area. */
  join: 6,
  /** Areas smaller than this many changed analysis pixels are noise. */
  minPixels: 6,
  /** Long edge of the analysis. */
  edge: 800
};

async function rgb(image: Buffer, width: number, height: number): Promise<Buffer> {
  return sharp(image).rotate().removeAlpha().resize({ width, height, fit: 'fill' }).raw().toBuffer();
}

/** Areas where `after` differs from `before` (two renders of one document, any size, same framing). */
export async function changedAreas(before: Buffer, after: Buffer, options: Partial<typeof CHANGES> = {}): Promise<Changes> {
  const o = { ...CHANGES, ...options };
  const meta = await sharp(after).rotate().metadata();
  const sw = meta.autoOrient?.width ?? meta.width ?? o.edge;
  const sh = meta.autoOrient?.height ?? meta.height ?? o.edge;
  const scale = Math.min(1, o.edge / Math.max(sw, sh));
  const W = Math.max(1, Math.round(sw * scale));
  const H = Math.max(1, Math.round(sh * scale));
  const a = await rgb(before, W, H);
  const b = await rgb(after, W, H);
  const changed = new Uint8Array(W * H);
  let total = 0;
  for (let i = 0, p = 0; i < W * H; i++, p += 3) {
    const d = Math.max(Math.abs((a[p] ?? 0) - (b[p] ?? 0)), Math.abs((a[p + 1] ?? 0) - (b[p + 1] ?? 0)), Math.abs((a[p + 2] ?? 0) - (b[p + 2] ?? 0)));
    if (d > o.threshold) {
      changed[i] = 1;
      total++;
    }
  }
  return { sharePct: round((total / (W * H)) * 100), areas: group(changed, W, H, o.join, o.minPixels), width: W, height: H };
}

/** Groups changed pixels into areas: cells of `join` pixels, joined when they touch (8 neighbours). */
export function group(changed: Uint8Array, W: number, H: number, join: number, minPixels: number): ChangedArea[] {
  const cw = Math.ceil(W / join);
  const ch = Math.ceil(H / join);
  const count = new Int32Array(cw * ch);
  // Sums of the changed pixels' coordinates per cell, for the center of each area.
  const sumX = new Float64Array(cw * ch);
  const sumY = new Float64Array(cw * ch);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (!changed[y * W + x]) continue;
      const cell = Math.floor(y / join) * cw + Math.floor(x / join);
      count[cell] = (count[cell] ?? 0) + 1;
      sumX[cell] = (sumX[cell] ?? 0) + x + 0.5;
      sumY[cell] = (sumY[cell] ?? 0) + y + 0.5;
    }
  }
  const label = new Int32Array(cw * ch).fill(-1);
  const areas: ChangedArea[] = [];
  const stack: number[] = [];
  for (let start = 0; start < cw * ch; start++) {
    if (count[start] === 0 || label[start] !== -1) continue;
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, pixels = 0, sx = 0, sy = 0;
    label[start] = areas.length;
    stack.push(start);
    while (stack.length > 0) {
      const c = stack.pop() as number;
      const cx = c % cw;
      const cy = Math.floor(c / cw);
      pixels += count[c] ?? 0;
      sx += sumX[c] ?? 0;
      sy += sumY[c] ?? 0;
      x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= cw || ny >= ch) continue;
          const n = ny * cw + nx;
          if ((count[n] ?? 0) > 0 && label[n] === -1) {
            label[n] = areas.length;
            stack.push(n);
          }
        }
      }
    }
    const left = x0 * join, top = y0 * join;
    const right = Math.min(W, (x1 + 1) * join), bottom = Math.min(H, (y1 + 1) * join);
    areas.push({
      x: left / W,
      y: top / H,
      w: (right - left) / W,
      h: (bottom - top) / H,
      cx: pixels > 0 ? sx / pixels / W : (left + right) / 2 / W,
      cy: pixels > 0 ? sy / pixels / H : (top + bottom) / 2 / H,
      sharePct: pixels < minPixels ? -1 : round((pixels / (W * H)) * 100),
      pixels
    });
  }
  return areas
    .filter((a) => a.sharePct >= 0)
    .map((a) => ({ x: round4(a.x), y: round4(a.y), w: round4(a.w), h: round4(a.h), cx: round4(a.cx), cy: round4(a.cy), sharePct: a.sharePct, pixels: a.pixels }))
    .sort((p, q) => q.pixels - p.pixels);
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}
