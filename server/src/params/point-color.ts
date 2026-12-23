/**
 * Global Point Color (Color Mixer > Point Color): the `PointColors` entry of the Develop settings.
 *
 * One swatch is a table, as Lightroom Classic 15.6 stores it (checked through LrDevelopController.addPointColorSwatch
 * and by writing the table with photo:applyDevelopSettings):
 *   SrcHue (radians, 0 = red, 2π/3 = green), SrcSat (0–1), SrcLum (0–1, linear light),
 *   HueShift, SatScale, LumScale (sliders / 100), Variance, RangeAmount (slider / 100),
 *   HueRange, SatRange, LumRange = { LowerNone, LowerFull, UpperFull, UpperNone }.
 * The ranges Lightroom derives from the source color:
 *   hue: always 0, 0.33, 0.67, 1 (a window centered on the source hue);
 *   saturation: full within ± 0.18 of SrcSat, fading out at ± 0.73, cut to 0–1;
 *   luminance: the same widths around the sRGB-encoded SrcLum.
 * A swatch whose ranges do not contain its own source color changes nothing.
 */

export type RawSwatch = Record<string, unknown>;

export const MAX_SWATCHES = 8;
const FULL = 0.18;
const NONE = 0.73;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));
const round2 = (value: number): number => Math.round(value * 100) / 100;
const round4 = (value: number): number => Math.round(value * 10000) / 10000;

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
  const v = clamp01(value);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

export interface SourceColor {
  /** Degrees, 0 = red, 120 = green, 240 = blue. */
  hue: number;
  /** 0–100, measured in linear light. */
  saturation: number;
  /** 0–100, linear light. */
  luminance: number;
}

/** The source color of a swatch from an sRGB color as seen on a preview. */
export function sourceFromRgb(r: number, g: number, b: number): SourceColor {
  const max8 = Math.max(r, g, b);
  const min8 = Math.min(r, g, b);
  const d = max8 - min8;
  let hue = 0;
  if (d > 0) {
    if (max8 === r) hue = ((g - b) / d) % 6;
    else if (max8 === g) hue = (b - r) / d + 2;
    else hue = (r - g) / d + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const max = Math.max(lr, lg, lb);
  const min = Math.min(lr, lg, lb);
  return {
    hue: Math.round(hue * 10) / 10,
    saturation: Math.round((max === 0 ? 0 : (max - min) / max) * 1000) / 10,
    luminance: Math.round((0.2126 * lr + 0.7152 * lg + 0.0722 * lb) * 1000) / 10
  };
}

export interface SwatchShifts {
  /** −100…100 each. */
  hueShift?: number;
  satShift?: number;
  lumShift?: number;
  /** 0–100, 50 = Lightroom's default reach. */
  range?: number;
}

function window(center: number): Record<string, number> {
  return {
    LowerNone: round2(clamp01(center - NONE)),
    LowerFull: round2(clamp01(center - FULL)),
    UpperFull: round2(clamp01(center + FULL)),
    UpperNone: round2(clamp01(center + NONE))
  };
}

/** A new swatch for a source color, with the ranges Lightroom gives it. */
export function buildSwatch(source: SourceColor, shifts: SwatchShifts = {}): RawSwatch {
  const sat = clamp01(source.saturation / 100);
  const lum = clamp01(source.luminance / 100);
  const slider = (value: number | undefined): number => round4(Math.min(100, Math.max(-100, value ?? 0)) / 100);
  return {
    SrcHue: round4((((source.hue % 360) + 360) % 360) * (Math.PI / 180)),
    SrcSat: round4(sat),
    SrcLum: round4(lum),
    HueShift: slider(shifts.hueShift),
    SatScale: slider(shifts.satShift),
    LumScale: slider(shifts.lumShift),
    Variance: 0,
    RangeAmount: round4(Math.min(100, Math.max(0, shifts.range ?? 50)) / 100),
    HueRange: { LowerNone: 0, LowerFull: 0.33, UpperFull: 0.67, UpperNone: 1 },
    SatRange: window(sat),
    LumRange: window(linearToSrgb(lum))
  };
}

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

/** The swatches of a `PointColors` value (an empty Lua table arrives as [] or {}). */
export function readSwatches(value: unknown): RawSwatch[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is RawSwatch => item !== null && typeof item === 'object' && !Array.isArray(item) && 'SrcHue' in item);
}

const HUE_WORDS: ReadonlyArray<readonly [number, string]> = [
  [15, 'red'],
  [45, 'orange'],
  [75, 'yellow'],
  [160, 'green'],
  [200, 'aqua'],
  [260, 'blue'],
  [295, 'purple'],
  [345, 'magenta'],
  [361, 'red']
];

function signed(value: number): string {
  const rounded = Math.round(value);
  return `${rounded > 0 ? '+' : ''}${rounded}`;
}

/** "blue (hue 203°, sat 39, lum 72): saturation -40, range 50" */
export function swatchText(swatch: RawSwatch): string {
  const hue = (((num(swatch.SrcHue) * 180) / Math.PI) % 360 + 360) % 360;
  const word = HUE_WORDS.find(([limit]) => hue < limit)?.[1] ?? 'red';
  const moved: string[] = [];
  if (num(swatch.HueShift) !== 0) moved.push(`hue ${signed(num(swatch.HueShift) * 100)}`);
  if (num(swatch.SatScale) !== 0) moved.push(`saturation ${signed(num(swatch.SatScale) * 100)}`);
  if (num(swatch.LumScale) !== 0) moved.push(`luminance ${signed(num(swatch.LumScale) * 100)}`);
  const range = Math.round(num(swatch.RangeAmount) * 100);
  return (
    `${word} (hue ${Math.round(hue)}°, sat ${Math.round(num(swatch.SrcSat) * 100)}, lum ${Math.round(num(swatch.SrcLum) * 100)}): ` +
    `${moved.length > 0 ? moved.join(', ') : 'no shift'}, range ${range}`
  );
}

/** "2 swatch(es): blue (…): saturation -40, range 50; orange (…): …" */
export function swatchesText(value: unknown): string {
  const list = readSwatches(value);
  if (list.length === 0) return 'none';
  return `${list.length} swatch(es) — ${list.map(swatchText).join('; ')}`;
}
