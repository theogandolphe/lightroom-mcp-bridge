/**
 * Out-of-gamut figures: which pixels of a 16-bit ProPhoto RGB render fall outside sRGB (the web, most phones) and
 * outside Display P3 (recent phones, Macs, wide-gamut screens). The preview is an sRGB JPEG, so a saturated sunset
 * can look fine there and still be clipped on the way out: this says how much and where.
 *
 * ProPhoto RGB (ROMM): D50 white, gamma 1.8 with a linear toe below 1/512 linear. Its pixels are taken to XYZ D50,
 * adapted to D65 (Bradford) and expressed in linear sRGB and linear Display P3; a pixel is outside a space when a
 * channel is below 0 or above 1 by more than TOLERANCE.
 */
import sharp from 'sharp';
import { hueName, hueOf, type HueName } from './stats.js';

/** Margin for rounding (16-bit steps, matrix precision): 1 % of the range. */
const TOLERANCE = 0.01;

type Matrix = readonly [number, number, number, number, number, number, number, number, number];

const multiply = (a: Matrix, b: Matrix): Matrix => {
  const m: number[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) m.push(a[r * 3]! * b[c]! + a[r * 3 + 1]! * b[3 + c]! + a[r * 3 + 2]! * b[6 + c]!);
  return m as unknown as Matrix;
};

const PROPHOTO_TO_XYZ_D50: Matrix = [0.7976749, 0.1351917, 0.0313534, 0.2880402, 0.7118741, 0.0000857, 0, 0, 0.82521];
const BRADFORD_D50_TO_D65: Matrix = [0.9555766, -0.0230393, 0.0631636, -0.0282895, 1.0099416, 0.0210077, 0.0122982, -0.020483, 1.3299098];
const XYZ_D65_TO_SRGB: Matrix = [3.2404542, -1.5371385, -0.4985314, -0.969266, 1.8760108, 0.041556, 0.0556434, -0.2040259, 1.0572252];
const XYZ_D65_TO_P3: Matrix = [2.4934969, -0.9313836, -0.4027108, -0.829489, 1.7626641, 0.0236247, 0.0358458, -0.0761724, 0.9568845];

/** Linear ProPhoto → linear sRGB and linear Display P3. */
export const PROPHOTO_TO_SRGB = multiply(XYZ_D65_TO_SRGB, multiply(BRADFORD_D50_TO_D65, PROPHOTO_TO_XYZ_D50));
export const PROPHOTO_TO_P3 = multiply(XYZ_D65_TO_P3, multiply(BRADFORD_D50_TO_D65, PROPHOTO_TO_XYZ_D50));

/** ROMM decoding: encoded 0–1 → linear. */
export function prophotoLinear(v: number): number {
  return v < 16 / 512 ? v / 16 : Math.pow(v, 1.8);
}

export function apply(m: Matrix, r: number, g: number, b: number): [number, number, number] {
  return [m[0] * r + m[1] * g + m[2] * b, m[3] * r + m[4] * g + m[5] * b, m[6] * r + m[7] * g + m[8] * b];
}

const outside = (c: [number, number, number]): boolean => c.some((v) => v < -TOLERANCE || v > 1 + TOLERANCE);

export interface GamutStats {
  width: number;
  height: number;
  /** Share of pixels outside sRGB, in percent. */
  outsideSrgbPct: number;
  /** Share of pixels outside Display P3 (also outside sRGB), in percent. */
  outsideP3Pct: number;
  /** Color families of the pixels outside sRGB, largest first (share of the image, percent). */
  colors: Array<{ name: HueName; sharePct: number }>;
  /** Where they are: the box around the cells of an 8 × 8 grid where at least 5 % of the pixels are outside sRGB (fractions of the image). */
  area: { x: number; y: number; w: number; h: number } | null;
  /** One byte per pixel: 0 inside sRGB, 1 outside sRGB only, 2 outside Display P3. */
  map: Uint8Array;
}

const GRID = 8;
const round1 = (v: number): number => Math.round(v * 10) / 10;

/**
 * Reads an uncompressed, interleaved 16-bit RGB TIFF (what Lightroom's TIFF export writes) without libvips: libvips
 * stops on one of the extra directories Lightroom adds ("missing required ImageLength", observed on 15.6).
 * Returns null for any other layout.
 */
export function readTiff16(buf: Buffer): { width: number; height: number; channels: number; data: Uint16Array } | null {
  if (buf.length < 8) return null;
  const little = buf.toString('latin1', 0, 2) === 'II';
  if (!little && buf.toString('latin1', 0, 2) !== 'MM') return null;
  const u16 = (o: number): number => (little ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number): number => (little ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(2) !== 42) return null;
  const ifd = u32(4);
  const count = u16(ifd);
  const tags = new Map<number, number[]>();
  const SIZES: Record<number, number> = { 3: 2, 4: 4 };
  for (let k = 0; k < count; k++) {
    const e = ifd + 2 + k * 12;
    const tag = u16(e);
    const type = u16(e + 2);
    const n = u32(e + 4);
    const size = SIZES[type];
    if (size === undefined) continue;
    const at = n * size <= 4 ? e + 8 : u32(e + 8);
    const values: number[] = [];
    for (let v = 0; v < n; v++) values.push(size === 2 ? u16(at + v * 2) : u32(at + v * 4));
    tags.set(tag, values);
  }
  const one = (tag: number, fallback?: number): number | undefined => tags.get(tag)?.[0] ?? fallback;
  const width = one(256);
  const height = one(257);
  const channels = one(277, 1) as number;
  const bits = tags.get(258) ?? [1];
  const offsets = tags.get(273);
  const counts = tags.get(279);
  if (!width || !height || !offsets || !counts || one(259, 1) !== 1 || one(284, 1) !== 1 || bits.some((b) => b !== 16) || channels < 3) return null;
  const data = new Uint16Array(width * height * channels);
  let w = 0;
  for (let s = 0; s < offsets.length && w < data.length; s++) {
    const start = offsets[s] as number;
    const end = Math.min(buf.length, start + (counts[s] as number));
    for (let o = start; o + 1 < end && w < data.length; o += 2) data[w++] = u16(o);
  }
  return w === data.length ? { width, height, channels, data } : null;
}

/** The pixels of a 16-bit ProPhoto TIFF as 16-bit values, through readTiff16 or else sharp (embedded profile ignored). */
async function tiffPixels(tiff: Buffer): Promise<{ width: number; height: number; channels: number; data: Uint16Array }> {
  const own = readTiff16(tiff);
  if (own) return own;
  // rgb16 keeps the file's values at 16 bits (an 8-bit file is widened, ×257); ignoreIcc keeps them ProPhoto numbers.
  const { data, info } = await sharp(tiff, { ignoreIcc: true })
    .rotate()
    .removeAlpha()
    .toColourspace('rgb16')
    .raw({ depth: 'ushort' })
    .toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, channels: info.channels, data: new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2) };
}

/** Gamut figures of a 16-bit ProPhoto RGB TIFF (the embedded profile is ignored: the numbers are ProPhoto values). */
export async function computeGamut(tiff: Buffer): Promise<GamutStats> {
  const info = await tiffPixels(tiff);
  const values = info.data;
  const max = 65535;
  const pixels = info.width * info.height;
  const channels = info.channels;
  const map = new Uint8Array(pixels);
  let outS = 0;
  let outP = 0;
  const hues = new Map<HueName, number>();
  const cells = new Array<number>(GRID * GRID).fill(0);
  const cellOf = (i: number): number =>
    Math.min(GRID - 1, Math.floor((Math.floor(i / info.width) / info.height) * GRID)) * GRID + Math.min(GRID - 1, Math.floor(((i % info.width) / info.width) * GRID));
  const cellSizes = new Array<number>(GRID * GRID).fill(0);
  for (let i = 0; i < pixels; i++) cellSizes[cellOf(i)]! += 1;
  for (let i = 0; i < pixels; i++) {
    const o = i * channels;
    const r = prophotoLinear((values[o] as number) / max);
    const g = prophotoLinear((values[o + (channels >= 3 ? 1 : 0)] as number) / max);
    const b = prophotoLinear((values[o + (channels >= 3 ? 2 : 0)] as number) / max);
    const s = apply(PROPHOTO_TO_SRGB, r, g, b);
    if (!outside(s)) continue;
    outS += 1;
    map[i] = 1;
    if (outside(apply(PROPHOTO_TO_P3, r, g, b))) {
      outP += 1;
      map[i] = 2;
    }
    const name = hueName(hueOf(Math.max(0, s[0]), Math.max(0, s[1]), Math.max(0, s[2])));
    hues.set(name, (hues.get(name) ?? 0) + 1);
    cells[cellOf(i)]! += 1;
  }
  const pct = (n: number): number => round1((n / pixels) * 100);
  const colors = [...hues.entries()]
    .map(([name, n]) => ({ name, sharePct: pct(n) }))
    .filter((c) => c.sharePct >= 0.1)
    .sort((a, b) => b.sharePct - a.sharePct)
    .slice(0, 4);
  let box: { x0: number; y0: number; x1: number; y1: number } | null = null;
  cells.forEach((n, k) => {
    if (n === 0 || n < (cellSizes[k] as number) * 0.05) return;
    const cx = k % GRID;
    const cy = Math.floor(k / GRID);
    box = box ? { x0: Math.min(box.x0, cx), y0: Math.min(box.y0, cy), x1: Math.max(box.x1, cx + 1), y1: Math.max(box.y1, cy + 1) } : { x0: cx, y0: cy, x1: cx + 1, y1: cy + 1 };
  });
  const b = box as { x0: number; y0: number; x1: number; y1: number } | null;
  const area = b ? { x: b.x0 / GRID, y: b.y0 / GRID, w: (b.x1 - b.x0) / GRID, h: (b.y1 - b.y0) / GRID } : null;
  return { width: info.width, height: info.height, outsideSrgbPct: pct(outS), outsideP3Pct: pct(outP), colors, area, map };
}

/** Short text for the model. */
export function gamutText(g: GamutStats): string {
  if (g.outsideSrgbPct < 0.1) return 'Gamut (16-bit ProPhoto render): every color fits in sRGB; nothing is clipped for the web or a print in sRGB.';
  const f = (v: number): string => String(Math.round(v * 1000) / 1000);
  const where = g.area ? ` They lie within x ${f(g.area.x)}–${f(g.area.x + g.area.w)}, y ${f(g.area.y)}–${f(g.area.y + g.area.h)}.` : '';
  return (
    `Gamut (16-bit ProPhoto render): ${g.outsideSrgbPct} % of the pixels are outside sRGB, ${g.outsideP3Pct} % outside Display P3` +
    (g.colors.length > 0 ? `, mostly ${g.colors.map((c) => `${c.name} ${c.sharePct} %`).join(', ')}` : '') +
    `.${where} Marked on the image: magenta = outside sRGB only (fine on a wide-gamut screen), ` +
    'red = outside Display P3 too. In an sRGB export those colors are clipped (flat, posterized patches): lower their ' +
    'saturation or luminance with the color mixer or a mask if the detail matters. ' +
    gamutCheck(g)
  );
}

/** The verdict against the sRGB limit, also given in the structured result (the Claude app shows only that part). */
export function gamutCheck(g: Pick<GamutStats, 'outsideSrgbPct'>): string {
  return g.outsideSrgbPct > GAMUT_LIMIT_PCT
    ? `Check: over the ${GAMUT_LIMIT_PCT} % limit for a finished sRGB file: fix it before an sRGB export (web, Instagram), or deliver in Display P3.`
    : `Under the ${GAMUT_LIMIT_PCT} % limit for an sRGB export: acceptable unless the marked colors sit on the subject.`;
}

/** Share of pixels outside sRGB above which a finished sRGB export needs a fix. */
export const GAMUT_LIMIT_PCT = 3;

/** Paints the out-of-gamut pixels over a preview of the same image (any size): magenta outside sRGB, red outside P3. */
export async function gamutOverlay(preview: Buffer, g: GamutStats): Promise<Buffer> {
  const rgba = Buffer.alloc(g.width * g.height * 4);
  for (let i = 0; i < g.map.length; i++) {
    const v = g.map[i];
    if (!v) continue;
    const o = i * 4;
    if (v === 2) {
      rgba[o] = 255;
      rgba[o + 3] = 230;
    } else {
      rgba[o] = 255;
      rgba[o + 2] = 255;
      rgba[o + 3] = 170;
    }
  }
  const meta = await sharp(preview).metadata();
  const layer = await sharp(rgba, { raw: { width: g.width, height: g.height, channels: 4 } })
    .resize({ width: meta.width, height: meta.height, fit: 'fill', kernel: 'nearest' })
    .png()
    .toBuffer();
  return sharp(preview).composite([{ input: layer }]).jpeg({ quality: 88 }).toBuffer();
}
