/**
 * Masks as Lightroom Classic 15.6 stores them in the settings table `MaskGroupBasedCorrections`
 * (captured on virtual copies):
 *
 * - the table is an array of corrections (= masks, creation order); each has a name, an id (UUID), an amount,
 *   the `Local*` adjustments and its components (`CorrectionMasks`);
 * - a component is an AI selection (`Mask/Image`), a linear or radial gradient, a brush or a range mask, combined
 *   with the previous ones: add = blend 0 / value 1, subtract = blend 1 / value 0, intersect = subtract of the
 *   inverted component.
 *
 * All the mask logic lives here (tested); the plugin only reads and writes whole tables.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { LrError } from '../lr/errors.js';

export type Raw = Record<string, unknown>;

/** People kinds: parts of the people Lightroom detects (Masking > People), all people of the photo together. */
export const PEOPLE_KINDS = ['person', 'face_skin', 'body_skin', 'hair', 'lips', 'eyebrows', 'iris', 'eye_whites', 'clothes'] as const;
/** Landscape kinds (Masking > Landscape): about a minute per photo on Lightroom 15.6, against a few seconds for the others. */
export const LANDSCAPE_KINDS = ['water', 'architecture', 'vegetation', 'ground'] as const;
export const AI_KINDS = ['subject', 'sky', 'background', ...PEOPLE_KINDS, ...LANDSCAPE_KINDS] as const;
export type AiKind = (typeof AI_KINDS)[number];

export type MaskKind =
  | AiKind
  | 'landscape'
  | 'people'
  | 'ai'
  | 'linear'
  | 'radial'
  | 'brush'
  | 'object'
  | 'luminance'
  | 'color'
  | 'depth'
  | 'range'
  | 'other';

export const MASK_OPS = ['add', 'subtract', 'intersect'] as const;
export type MaskOp = (typeof MASK_OPS)[number];

/**
 * `Mask/Image` codes, each found by writing the component on a virtual copy and looking at the area Lightroom 15.6
 * computed for it. People parts are sub type 3; Landscape parts are sub type 0 with a
 * category from 50001. iris and eye_whites were told apart on one portrait with half-closed eyes only.
 * Not identified: people categories 7, 10, 12 (nothing on a closed mouth and a shaved face: teeth, facial hair?),
 * landscape 50002, 50004, 50008 (nothing in a village street: mountains, natural ground?).
 */
export const AI_CODES: Record<AiKind, { subType: number; category?: number; label: string }> = {
  subject: { subType: 1, label: 'Subject' },
  sky: { subType: 2, label: 'Sky' },
  background: { subType: 0, category: 22, label: 'Background' },
  person: { subType: 3, category: 13, label: 'Person' },
  face_skin: { subType: 3, category: 2, label: 'Face Skin' },
  body_skin: { subType: 3, category: 4, label: 'Body Skin' },
  hair: { subType: 3, category: 5, label: 'Hair' },
  lips: { subType: 3, category: 6, label: 'Lips' },
  eyebrows: { subType: 3, category: 9, label: 'Eyebrows' },
  iris: { subType: 3, category: 3, label: 'Iris and Pupil' },
  eye_whites: { subType: 3, category: 8, label: 'Eye Sclera' },
  clothes: { subType: 3, category: 11, label: 'Clothes' },
  water: { subType: 0, category: 50007, label: 'Water' },
  architecture: { subType: 0, category: 50001, label: 'Architecture' },
  vegetation: { subType: 0, category: 50005, label: 'Vegetation' },
  ground: { subType: 0, category: 50003, label: 'Artificial Ground' }
};

export const isPeopleKind = (kind: string): boolean => (PEOPLE_KINDS as readonly string[]).includes(kind);
export const isLandscapeKind = (kind: string): boolean => (LANDSCAPE_KINDS as readonly string[]).includes(kind);

// ---------------------------------------------------------------------------------------------------------------
// Local adjustments

export interface LocalParam {
  /** Name used by the tools (camelCase, as on the mask panel). */
  name: string;
  label: string;
  /** Key in the settings table. */
  key: string;
  /** Stored value = slider value / scale. */
  scale: number;
  min: number;
  max: number;
  defaultValue: number;
  unit?: 'EV' | '°';
  aliases: string[];
}

function local(
  name: string,
  label: string,
  key: string,
  options: Partial<Pick<LocalParam, 'scale' | 'min' | 'max' | 'defaultValue' | 'unit' | 'aliases'>> = {}
): LocalParam {
  return {
    name,
    label,
    key,
    scale: options.scale ?? 100,
    min: options.min ?? -100,
    max: options.max ?? 100,
    defaultValue: options.defaultValue ?? 0,
    unit: options.unit,
    aliases: options.aliases ?? []
  };
}

/** Ranges from LrDevelopController.getRange('local_…') on 15.6 and 16.0.1; scales from setValue → table readings. */
export const LOCAL_PARAMS: readonly LocalParam[] = [
  local('temperature', 'Temp', 'LocalTemperature', { aliases: ['temp'] }),
  local('tint', 'Tint', 'LocalTint'),
  local('exposure', 'Exposure', 'LocalExposure2012', { scale: 4, min: -4, max: 4, unit: 'EV' }),
  local('contrast', 'Contrast', 'LocalContrast2012'),
  local('highlights', 'Highlights', 'LocalHighlights2012'),
  local('shadows', 'Shadows', 'LocalShadows2012'),
  local('whites', 'Whites', 'LocalWhites2012'),
  local('blacks', 'Blacks', 'LocalBlacks2012'),
  local('texture', 'Texture', 'LocalTexture'),
  local('clarity', 'Clarity', 'LocalClarity2012'),
  local('dehaze', 'Dehaze', 'LocalDehaze'),
  local('hue', 'Hue', 'LocalHue', { scale: 180, min: -180, max: 180, unit: '°' }),
  local('saturation', 'Saturation', 'LocalSaturation'),
  local('sharpness', 'Sharpness', 'LocalSharpness'),
  local('noise', 'Noise', 'LocalLuminanceNoise', { aliases: ['luminancenoise'] }),
  local('moire', 'Moire', 'LocalMoire'),
  local('defringe', 'Defringe', 'LocalDefringe'),
  local('grain', 'Grain', 'LocalGrain'),
  local('colorHue', 'Color hue', 'LocalToningHue', { scale: 1, min: 0, max: 360, unit: '°', aliases: ['toninghue', 'tinthue'] }),
  local('colorSaturation', 'Color saturation', 'LocalToningSaturation', {
    min: 0,
    max: 100,
    aliases: ['toningsaturation', 'colorsat']
  }),
  // the Curve section's Refine Saturation slider, stored as shown (100 = default)
  local('curveRefineSaturation', 'Curve refine saturation', 'LocalCurveRefineSaturation', {
    scale: 1,
    min: 0,
    max: 100,
    defaultValue: 100,
    aliases: ['refinesaturation']
  }),
  // Lightroom Classic 16: Glow and Color Grading inside a mask. Stored only once set (a correction without the
  // keys is at their defaults); the color grading keys are stored as shown, Glow as value / 100.
  local('glow', 'Glow', 'LocalGlow'),
  ...gradeParams()
];

function gradeParams(): LocalParam[] {
  const out: LocalParam[] = [];
  const zones: [string, string, string][] = [
    ['Shadows', 'shadows', 'Shadow'],
    ['Midtones', 'midtones', 'Midtone'],
    ['Highlights', 'highlights', 'Highlight'],
    ['Global', 'global', 'Global']
  ];
  for (const [zone, lower, key] of zones) {
    out.push(
      local(`grade${zone}Hue`, `Grading ${lower} hue`, `LocalColorGrade${key}Hue`, { scale: 1, min: 0, max: 360, unit: '°' }),
      local(`grade${zone}Saturation`, `Grading ${lower} saturation`, `LocalColorGrade${key}Sat`, {
        scale: 1,
        min: 0,
        max: 100,
        aliases: [`grade${zone}Sat`]
      }),
      local(`grade${zone}Luminance`, `Grading ${lower} luminance`, `LocalColorGrade${key}Lum`, {
        scale: 1,
        aliases: [`grade${zone}Lum`]
      })
    );
  }
  out.push(
    local('gradeBlending', 'Grading blending', 'LocalColorGradeBlending', { scale: 1, min: 0, max: 100, defaultValue: 50 }),
    local('gradeBalance', 'Grading balance', 'LocalColorGradeBalance', { scale: 1 })
  );
  return out;
}

/** Every `Local*` key of a correction made by Lightroom 15.6 (older keys stay at 0). */
const ALL_LOCAL_KEYS = [
  'LocalBlacks2012',
  'LocalBrightness',
  'LocalClarity',
  'LocalClarity2012',
  'LocalContrast',
  'LocalContrast2012',
  'LocalDefringe',
  'LocalDehaze',
  'LocalExposure',
  'LocalExposure2012',
  'LocalGrain',
  'LocalHighlights2012',
  'LocalHue',
  'LocalLuminanceNoise',
  'LocalMoire',
  'LocalSaturation',
  'LocalShadows2012',
  'LocalSharpness',
  'LocalTemperature',
  'LocalTexture',
  'LocalTint',
  'LocalToningHue',
  'LocalToningSaturation',
  'LocalWhites2012'
];

export const AMOUNT = { min: 0, max: 200, defaultValue: 100 } as const;

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const localByName = new Map<string, LocalParam>();
for (const p of LOCAL_PARAMS) {
  for (const n of [p.name, p.label, p.key, `local_${p.key.replace(/^Local/, '').replace(/2012$/, '')}`, ...p.aliases]) {
    localByName.set(normalize(n), p);
  }
}

export function findLocal(name: string): LocalParam | undefined {
  return localByName.get(normalize(name));
}

function round(value: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export interface LocalClamp {
  name: string;
  requested: number;
  used: number;
  min: number;
  max: number;
}

/** Adjustments given by a tool (slider units) → checked, clamped values by parameter name. */
export function resolveAdjustments(input: Record<string, unknown>, clamped: LocalClamp[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [name, value] of Object.entries(input)) {
    const param = findLocal(name);
    if (!param) {
      throw new LrError(
        'INVALID_PARAMS',
        `Unknown mask adjustment "${name}". Use one of: ${LOCAL_PARAMS.map((p) => p.name).join(', ')}.`
      );
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new LrError('INVALID_PARAMS', `${param.name} must be a number.`);
    }
    const used = Math.min(param.max, Math.max(param.min, value));
    if (used !== value) clamped.push({ name: param.name, requested: value, used, min: param.min, max: param.max });
    out[param.name] = used;
  }
  return out;
}

/** Slider value → stored value. */
export function toStored(param: LocalParam, value: number): number {
  return round(value / param.scale, 6);
}

/** Stored value → slider value. */
export function fromStored(param: LocalParam, stored: unknown): number {
  return typeof stored === 'number' && Number.isFinite(stored) ? round(stored * param.scale, 4) : param.defaultValue;
}

/** Every adjustment of a correction, in slider units. */
export function readAdjustments(correction: Raw): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of LOCAL_PARAMS) out[p.name] = fromStored(p, correction[p.key]);
  return out;
}

export function formatAdjustment(name: string, value: number): string {
  const param = findLocal(name);
  if (param?.unit === 'EV') return `${value >= 0 ? '+' : ''}${value.toFixed(2)} EV`;
  const shown = Number.isInteger(value) ? String(value) : value.toFixed(1);
  if (param?.unit === '°' && param.min === 0) return `${shown}°`;
  const signed = value > 0 && (param === undefined || param.min < 0) ? `+${shown}` : shown;
  return param?.unit === '°' ? `${signed}°` : signed;
}

/** "Exposure +0.30 EV, Shadows +20" for the adjustments that differ from their default. */
export function adjustmentsText(adjustments: Record<string, number>): string {
  const parts: string[] = [];
  for (const p of LOCAL_PARAMS) {
    const value = adjustments[p.name];
    if (value !== undefined && Math.abs(value - p.defaultValue) > 1e-9) parts.push(`${p.label} ${formatAdjustment(p.name, value)}`);
  }
  return parts.length > 0 ? parts.join(', ') : 'no adjustment';
}

// ---------------------------------------------------------------------------------------------------------------
// Local curves and point colors (captured on 15.6)
// Local color grading: nothing was stored on 15.6; Lightroom Classic 16 stores it (LOCAL_PARAMS, grade…).

export const CURVE_CHANNELS = ['main', 'red', 'green', 'blue'] as const;
export type CurveChannel = (typeof CURVE_CHANNELS)[number];
/** On the correction, without the `Local` prefix; a straight channel is not stored. */
const CURVE_KEYS: Record<CurveChannel, string> = { main: 'MainCurve', red: 'RedCurve', green: 'GreenCurve', blue: 'BlueCurve' };
export type CurvePoint = [number, number];
export type Curves = Partial<Record<CurveChannel, CurvePoint[]>>;
export const MAX_CURVE_POINTS = 16;

function parseCurve(value: unknown): CurvePoint[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const points: CurvePoint[] = [];
  for (const item of value) {
    const parts = typeof item === 'string' ? item.split(',').map((s) => Number(s.trim())) : [];
    if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return undefined;
    points.push([parts[0] as number, parts[1] as number]);
  }
  return points;
}

/** Every point on the diagonal: the curve changes nothing. */
export function isStraight(points: readonly CurvePoint[]): boolean {
  return points.every(([x, y]) => x === y);
}

/** The curves of a correction that change something (0–255 points, ends included). */
export function readCurves(correction: Raw): Curves {
  const out: Curves = {};
  for (const channel of CURVE_CHANNELS) {
    const points = parseCurve(correction[CURVE_KEYS[channel]]);
    if (points && points.length >= 2 && !isStraight(points)) out[channel] = points;
  }
  return out;
}

/**
 * A curve given by a tool, checked: points 0–255 (rounded), sorted by input, no two with the same input, at most 16;
 * a missing end is added on the diagonal ((0, 0) or (255, 255)). An empty list makes the channel straight.
 */
export function checkCurve(channel: CurveChannel, input: ReadonlyArray<readonly number[]>): CurvePoint[] {
  if (input.length === 0) return [
    [0, 0],
    [255, 255]
  ];
  const points: CurvePoint[] = input.map((p) => {
    const [x, y] = p;
    if (p.length !== 2 || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new LrError('INVALID_PARAMS', `Curve ${channel}: each point is [input, output], two numbers 0–255.`);
    }
    if (x < 0 || x > 255 || y < 0 || y > 255) {
      throw new LrError('INVALID_PARAMS', `Curve ${channel}: point [${x}, ${y}] is outside 0–255.`);
    }
    return [Math.round(x), Math.round(y)];
  });
  points.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < points.length; i++) {
    if ((points[i] as CurvePoint)[0] === (points[i - 1] as CurvePoint)[0]) {
      throw new LrError('INVALID_PARAMS', `Curve ${channel}: two points have the input ${(points[i] as CurvePoint)[0]}.`);
    }
  }
  if ((points[0] as CurvePoint)[0] > 0) points.unshift([0, 0]);
  if ((points[points.length - 1] as CurvePoint)[0] < 255) points.push([255, 255]);
  if (points.length > MAX_CURVE_POINTS) {
    throw new LrError('INVALID_PARAMS', `Curve ${channel}: at most ${MAX_CURVE_POINTS} points, ends included.`);
  }
  return points;
}

/** Writes one channel; a straight curve removes the key, as Lightroom does. */
export function writeCurve(correction: Raw, channel: CurveChannel, points: readonly CurvePoint[]): void {
  const key = CURVE_KEYS[channel];
  if (isStraight(points)) delete correction[key];
  else correction[key] = points.map(([x, y]) => `${x},${y}`);
}

/** Output at `x` on the curve, by straight segments (Lightroom draws a smooth curve through the same points). */
export function curveAt(points: readonly CurvePoint[], x: number): number {
  for (let i = 1; i < points.length; i++) {
    const [x0, y0] = points[i - 1] as CurvePoint;
    const [x1, y1] = points[i] as CurvePoint;
    if (x <= x1) return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
  }
  return (points[points.length - 1] as CurvePoint)[1];
}

/** "main 64→40, 192→215; red 128→150" (points off the diagonal only). */
export function curvesText(curves: Curves): string {
  return CURVE_CHANNELS.filter((c) => curves[c])
    .map((c) => {
      const moved = (curves[c] as CurvePoint[]).filter(([x, y]) => x !== y || (x !== 0 && x !== 255));
      return `${c} ${moved.map(([x, y]) => `${x}→${y}`).join(', ')}`;
    })
    .join('; ');
}

/** A point color sample of a mask: the sampled color, and its sliders. */
export interface PointColor {
  /** 1-based, as in the panel. */
  number: number;
  /** Sampled color: hue in degrees, saturation and luminance 0–100. */
  hue: number;
  saturation: number;
  luminance: number;
  /** Sliders: shifts −100…100, range 0–100 (50 = default). */
  hueShift: number;
  satShift: number;
  lumShift: number;
  range: number;
  /** The 19 stored numbers. */
  values: number[];
}

export const POINT_COLOR_SLIDERS = {
  hueShift: { index: 3, label: 'hue shift', min: -100, max: 100, defaultValue: 0 },
  satShift: { index: 4, label: 'sat shift', min: -100, max: 100, defaultValue: 0 },
  lumShift: { index: 5, label: 'lum shift', min: -100, max: 100, defaultValue: 0 },
  range: { index: 6, label: 'range', min: 0, max: 100, defaultValue: 50 }
} as const;
export type PointColorSlider = keyof typeof POINT_COLOR_SLIDERS;
const POINT_COLOR_NUMBERS = 19;

/**
 * `LocalPointColors`: one string per sample, 19 numbers: SrcHue (radians), SrcSat, SrcLum, HueShift, SatScale,
 * LumScale, RangeAmount (sliders / 100), then the hue, saturation and luminance ranges (4 numbers each).
 */
export function readPointColors(correction: Raw): PointColor[] {
  const list = correction.LocalPointColors;
  if (!Array.isArray(list)) return [];
  const out: PointColor[] = [];
  list.forEach((item, index) => {
    const values = typeof item === 'string' ? item.split(',').map((s) => Number(s.trim())) : [];
    if (values.length !== POINT_COLOR_NUMBERS || values.some((v) => !Number.isFinite(v))) return;
    const v = (i: number): number => values[i] as number;
    out.push({
      number: index + 1,
      hue: round((((v(0) * 180) / Math.PI) % 360 + 360) % 360, 1),
      saturation: round(v(1) * 100, 1),
      luminance: round(v(2) * 100, 1),
      hueShift: round(v(3) * 100, 2),
      satShift: round(v(4) * 100, 2),
      lumShift: round(v(5) * 100, 2),
      range: round(v(6) * 100, 2),
      values
    });
  });
  return out;
}

/** Changes the sliders of one existing sample (slider units, already clamped). */
export function setPointColor(correction: Raw, sample: number, sliders: Partial<Record<PointColorSlider, number>>): void {
  const list = Array.isArray(correction.LocalPointColors) ? [...(correction.LocalPointColors as unknown[])] : [];
  const current = readPointColors(correction).find((p) => p.number === sample);
  if (!current) throw new LrError('NOT_FOUND', `No point color sample ${sample} on this mask.`);
  const values = [...current.values];
  for (const [name, value] of Object.entries(sliders)) {
    const slider = POINT_COLOR_SLIDERS[name as PointColorSlider];
    if (slider && value !== undefined) values[slider.index] = round(value / 100, 6);
  }
  list[sample - 1] = values.map((v) => v.toFixed(6)).join(', ');
  correction.LocalPointColors = list;
}

/** Most point color samples a mask holds through the tools (the global panel's limit). */
export const MAX_LOCAL_POINT_COLORS = 8;

/**
 * Adds a sample built like a global swatch (src/params/point-color.ts `buildSwatch`): the same 19 numbers in the
 * stored order. Written through the table, it is kept and acts inside the mask only (measured in
 * Lightroom Classic 16); Lightroom keeps `LocalColorVariance` (one "0.000000" per sample) beside it.
 */
export function addPointColor(correction: Raw, swatch: Record<string, unknown>): void {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const range = (key: string): number[] => {
    const r = (swatch[key] ?? {}) as Record<string, unknown>;
    return [n(r.LowerNone), n(r.LowerFull), n(r.UpperFull), n(r.UpperNone)];
  };
  const values = [
    n(swatch.SrcHue),
    n(swatch.SrcSat),
    n(swatch.SrcLum),
    n(swatch.HueShift),
    n(swatch.SatScale),
    n(swatch.LumScale),
    n(swatch.RangeAmount),
    ...range('HueRange'),
    ...range('SatRange'),
    ...range('LumRange')
  ];
  const list = Array.isArray(correction.LocalPointColors) ? [...(correction.LocalPointColors as unknown[])] : [];
  list.push(values.map((v) => v.toFixed(6)).join(', '));
  correction.LocalPointColors = list;
  if (Array.isArray(correction.LocalColorVariance)) {
    const variance = [...(correction.LocalColorVariance as unknown[])];
    while (variance.length < list.length) variance.push(n(swatch.Variance).toFixed(6));
    correction.LocalColorVariance = variance;
  }
}

/** "1 (hue 190°, sat 44, lum 12): hue shift +10" */
export function pointColorText(p: PointColor): string {
  const changed = (Object.keys(POINT_COLOR_SLIDERS) as PointColorSlider[])
    .filter((k) => Math.abs(p[k] - POINT_COLOR_SLIDERS[k].defaultValue) > 1e-9)
    .map((k) => `${POINT_COLOR_SLIDERS[k].label} ${k === 'range' ? p[k] : `${p[k] > 0 ? '+' : ''}${p[k]}`}`);
  return `${p.number} (hue ${Math.round(p.hue)}°, sat ${Math.round(p.saturation)}, lum ${Math.round(p.luminance)})${changed.length > 0 ? `: ${changed.join(', ')}` : ''}`;
}

/** Adjustments, curves and point colors of a mask, as one sentence. */
export function maskSettingsText(mask: Pick<MaskInfo, 'adjustments' | 'curves' | 'pointColors'>): string {
  const parts: string[] = [];
  const adjustments = adjustmentsText(mask.adjustments);
  if (adjustments !== 'no adjustment') parts.push(adjustments);
  if (Object.keys(mask.curves).length > 0) parts.push(`Curve ${curvesText(mask.curves)}`);
  if (mask.pointColors.length > 0) parts.push(`Point color ${mask.pointColors.map(pointColorText).join('; ')}`);
  return parts.length > 0 ? parts.join('. ') : 'no adjustment';
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

export interface ComponentInfo {
  id: string;
  name: string;
  kind: MaskKind;
  /** How it combines with the components before it (the first one is always "add"). */
  op: MaskOp;
  /** The component's own shape is inverted (for "add" only; intersect / subtract already account for it). */
  inverted: boolean;
  active: boolean;
  /** For "landscape" and "ai": the codes that are not mapped to a kind. */
  code?: { subType?: number; category?: number };
  raw: Raw;
}

export interface MaskInfo {
  /** 1-based, creation order (the Masks panel lists the newest first). */
  number: number;
  id: string;
  name: string;
  active: boolean;
  /** Amount slider, 0–200 (100 = as set). */
  amount: number;
  adjustments: Record<string, number>;
  /** Local curves that change something. */
  curves: Curves;
  /** Point color samples (made in Lightroom with the dropper). */
  pointColors: PointColor[];
  components: ComponentInfo[];
  raw: Raw;
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function kindOf(component: Raw): { kind: MaskKind; code?: { subType?: number; category?: number } } {
  switch (component.What) {
    case 'Mask/Image': {
      const subType = numOr(component.MaskSubType, -1);
      const category = typeof component.MaskSubCategoryID === 'number' ? component.MaskSubCategoryID : undefined;
      for (const kind of AI_KINDS) {
        const code = AI_CODES[kind];
        if (code.subType === subType && code.category === category) return { kind };
      }
      // Masking > Objects: sub type 0, no category, and the strokes or click that picked the object.
      if (subType === 0 && category === undefined && Array.isArray(component.Gesture)) return { kind: 'object', code: { subType } };
      return { kind: subType === 3 ? 'people' : category !== undefined ? 'landscape' : 'ai', code: { subType, category } };
    }
    case 'Mask/Gradient':
      return { kind: 'linear' };
    case 'Mask/CircularGradient':
      return { kind: 'radial' };
    case 'Mask/Aggregate':
    case 'Mask/Paint':
      return { kind: 'brush' };
    case 'Mask/RangeMask': {
      const range = component.CorrectionRangeMask as Raw | undefined;
      const type = range ? range.Type : undefined;
      // Type 2 = luminance (captured); 1 and 3 are assumed to be color and depth.
      if (type === 2) return { kind: 'luminance' };
      if (type === 1) return { kind: 'color' };
      if (type === 3) return { kind: 'depth' };
      return { kind: 'range' };
    }
    default:
      return { kind: 'other' };
  }
}

/** The way a stored component combines (blend mode, value and inversion as written by Lightroom). */
export function opOf(component: Raw): { op: MaskOp; inverted: boolean } {
  const inverted = component.MaskInverted === true;
  if (numOr(component.MaskBlendMode, 0) === 1) return { op: inverted ? 'intersect' : 'subtract', inverted: false };
  return { op: 'add', inverted };
}

/** The blend fields for a new component. `invert` inverts the component's own shape. */
export function encodeOp(op: MaskOp, invert = false): { MaskBlendMode: number; MaskValue: number; MaskInverted: boolean } {
  if (op === 'add') return { MaskBlendMode: 0, MaskValue: 1, MaskInverted: invert };
  // subtract B = blend 1 on B; intersect B = subtract ¬B. An inverted B swaps the two.
  const subtractInverted = op === 'intersect' ? !invert : invert;
  return { MaskBlendMode: 1, MaskValue: 0, MaskInverted: subtractInverted };
}

export function parseMasks(table: unknown): MaskInfo[] {
  if (!Array.isArray(table)) return [];
  return table
    .filter((c): c is Raw => typeof c === 'object' && c !== null)
    .map((correction, index) => {
      const components = Array.isArray(correction.CorrectionMasks) ? (correction.CorrectionMasks as unknown[]) : [];
      return {
        number: index + 1,
        id: str(correction.CorrectionID),
        name: str(correction.CorrectionName, `Mask ${index + 1}`),
        active: correction.CorrectionActive !== false,
        amount: round(numOr(correction.CorrectionAmount, 1) * 100, 2),
        adjustments: readAdjustments(correction),
        curves: readCurves(correction),
        pointColors: readPointColors(correction),
        components: components
          .filter((m): m is Raw => typeof m === 'object' && m !== null)
          .map((m) => ({
            id: str(m.MaskID),
            name: str(m.MaskName),
            ...kindOf(m),
            ...opOf(m),
            active: m.MaskActive !== false,
            raw: m
          })),
        raw: correction
      };
    });
}

/** "sky ∩ subject", "background − sky", "linear + radial (inverted)". */
export function componentsText(components: readonly ComponentInfo[], describe?: (c: ComponentInfo) => string): string {
  return components
    .map((c, i) => {
      let text = describe ? describe(c) : c.kind;
      // a radial gradient's description already says "effect outside"
      if (c.inverted && !(describe && c.kind === 'radial')) text += ' (inverted)';
      if (!c.active) text += ' (hidden)';
      if (i === 0) return text;
      return `${c.op === 'add' ? '+' : c.op === 'subtract' ? '−' : '∩'} ${text}`;
    })
    .join(' ');
}

/** A mask by number (creation order), id or name. */
export function findMask(masks: readonly MaskInfo[], ref: number | string): MaskInfo {
  if (typeof ref === 'number') {
    const mask = masks[ref - 1];
    if (mask) return mask;
  } else {
    const wanted = ref.trim().toLowerCase();
    const byId = masks.find((m) => m.id.toLowerCase() === wanted);
    if (byId) return byId;
    const byName = masks.filter((m) => m.name.toLowerCase() === wanted);
    if (byName.length === 1) return byName[0] as MaskInfo;
    if (byName.length > 1) {
      throw new LrError('INVALID_PARAMS', `${byName.length} masks are named "${ref}": give the mask number instead.`);
    }
  }
  const list = masks.map((m) => `${m.number} "${m.name}"`).join(', ');
  throw new LrError('NOT_FOUND', `No mask ${typeof ref === 'number' ? `number ${ref}` : `"${ref}"`} on this photo. Masks: ${list || 'none'}.`);
}

// ---------------------------------------------------------------------------------------------------------------
// Writing

export const uuid = (): string => randomUUID().toUpperCase();
export const syncId = (): string => randomBytes(16).toString('hex').toUpperCase();

function fixed(value: number): string {
  return value.toFixed(6);
}

/** Writes adjustments (slider units, by parameter name) into a correction. */
export function setAdjustments(correction: Raw, adjustments: Record<string, number>): void {
  for (const [name, value] of Object.entries(adjustments)) {
    const param = findLocal(name);
    if (param) correction[param.key] = toStored(param, value);
  }
}

export interface NewCorrection {
  name: string;
  amount?: number;
  adjustments?: Record<string, number>;
  components: Raw[];
  /** Pin of the mask, camera frame fractions. */
  reference?: [number, number];
}

export function newCorrection(input: NewCorrection): Raw {
  const correction: Raw = {
    What: 'Correction',
    CorrectionActive: true,
    CorrectionAmount: round((input.amount ?? AMOUNT.defaultValue) / 100, 6),
    CorrectionID: uuid(),
    CorrectionSyncID: syncId(),
    CorrectionName: input.name,
    CorrectionReferenceX: round(input.reference?.[0] ?? 0.5, 6),
    CorrectionReferenceY: round(input.reference?.[1] ?? 0.5, 6),
    LocalCurveRefineSaturation: 100
  };
  for (const key of ALL_LOCAL_KEYS) correction[key] = 0;
  setAdjustments(correction, input.adjustments ?? {});
  correction.CorrectionMasks = input.components;
  return correction;
}

function baseComponent(name: string, op: MaskOp, invert: boolean): Raw {
  return { MaskActive: true, MaskName: name, MaskID: uuid(), MaskSyncID: syncId(), ...encodeOp(op, invert) };
}

/** An AI component without its bitmap: Lightroom computes it on updateAISettings. */
export function aiComponent(kind: AiKind, op: MaskOp = 'add', invert = false): Raw {
  const code = AI_CODES[kind];
  const component: Raw = {
    ...baseComponent(`${code.label} 1`, op, invert),
    What: 'Mask/Image',
    MaskSubType: code.subType,
    MaskVersion: 1,
    ReferencePoint: `${fixed(0.5)} ${fixed(0.5)}`
  };
  if (code.category !== undefined) component.MaskSubCategoryID = code.category;
  return component;
}

/** Linear gradient: full effect at `full`, none at `zero` (camera frame fractions). */
export function linearComponent(full: readonly [number, number], zero: readonly [number, number], op: MaskOp = 'add', invert = false): Raw {
  return {
    ...baseComponent('Linear Gradient 1', op, invert),
    What: 'Mask/Gradient',
    FullX: round(full[0], 6),
    FullY: round(full[1], 6),
    ZeroX: round(zero[0], 6),
    ZeroY: round(zero[1], 6)
  };
}

export interface RadialSettings {
  Left: number;
  Top: number;
  Right: number;
  Bottom: number;
  Angle: number;
}

/** Radial gradient: corners and angle as for a crop (camera frame), feather 0–100. Effect inside unless inverted. */
export function radialComponent(shape: RadialSettings, feather: number, op: MaskOp = 'add', invert = false): Raw {
  return {
    ...baseComponent('Radial Gradient 1', op, invert),
    What: 'Mask/CircularGradient',
    Left: shape.Left,
    Top: shape.Top,
    Right: shape.Right,
    Bottom: shape.Bottom,
    Angle: shape.Angle,
    Feather: round(feather, 2),
    Midpoint: 50,
    Roundness: 0,
    Flipped: false,
    Version: 2
  };
}

/** One stroke of a brush component, already in the camera frame (see masks/geometry.ts strokeDabs). */
export interface BrushStroke {
  /** Dab centers, camera-frame fractions. */
  dabs: ReadonlyArray<readonly [number, number]>;
  /** Fraction of the photo's long side. */
  radius: number;
  /** 0–1: 1 = hard edge, 0 = fully feathered (Lightroom's CenterWeight). */
  hardness: number;
  /** 0–1. */
  flow: number;
  /** An eraser stroke takes the mask away where it passes. */
  erase?: boolean;
}

/**
 * A brush component (Masking > Brush): one `Mask/Aggregate` holding one `Mask/Paint` per stroke, as Lightroom 15.6
 * stores its own (fixture #10002) and as it keeps the bridge's.
 */
export function brushComponent(strokes: readonly BrushStroke[], op: MaskOp = 'add', invert = false): Raw {
  return {
    ...baseComponent('Brush 1', op, invert),
    What: 'Mask/Aggregate',
    Masks: strokes.map((stroke) => ({
      What: 'Mask/Paint',
      MaskActive: true,
      MaskBlendMode: 0,
      MaskInverted: false,
      MaskValue: stroke.erase ? 0 : 1,
      MaskID: uuid(),
      MaskSyncID: syncId(),
      Radius: round(stroke.radius, 6),
      Flow: round(stroke.flow, 4),
      CenterWeight: round(stroke.hardness, 4),
      Dabs: stroke.dabs.map((d) => `d ${fixed(d[0])} ${fixed(d[1])}`)
    }))
  };
}

/** Luminance range 0–1 (full effect between `from` and `to`), fading over `smoothness` on each side. */
export function luminanceComponent(from: number, to: number, smoothness: number, op: MaskOp = 'add', invert = false): Raw {
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  const lo = clamp(Math.min(from, to));
  const hi = clamp(Math.max(from, to));
  const s = clamp(smoothness);
  return {
    ...baseComponent('Luminance Range 1', op, invert),
    What: 'Mask/RangeMask',
    CorrectionRangeMask: {
      Type: 2,
      Version: 3,
      LumRange: [clamp(lo - s), lo, hi, clamp(hi + s)].map(fixed).join(' '),
      SampleType: 0,
      LuminanceDepthSampleInfo: `0 ${fixed(0.5)} ${fixed(0.5)}`,
      Invert: false
    }
  };
}

/** Reads a luminance range back: { from, to, smoothness } (0–1). */
export function readLuminance(component: Raw): { from: number; to: number; smoothness: number } | undefined {
  const range = component.CorrectionRangeMask as Raw | undefined;
  const text = range && typeof range.LumRange === 'string' ? range.LumRange : undefined;
  const values = text?.trim().split(/\s+/).map(Number);
  if (!values || values.length !== 4 || values.some((v) => !Number.isFinite(v))) return undefined;
  const [a, b, c, d] = values as [number, number, number, number];
  return { from: b, to: c, smoothness: round(Math.max(b - a, d - c), 4) };
}

/**
 * The complement of a mask, as Lightroom's invertMask writes it (De Morgan, compared with 15.6): the first
 * component flips MaskInverted; each later one swaps add ↔ subtract and inverted add ↔ intersect, which in the table
 * is blend 0 ↔ 1 (and value 1 ↔ 0) with MaskInverted kept.
 */
export function invertComponents(components: readonly Raw[]): Raw[] {
  return components.map((c, index) => {
    const copy: Raw = { ...c };
    if (index === 0) {
      copy.MaskInverted = c.MaskInverted !== true;
      return copy;
    }
    const blend = numOr(c.MaskBlendMode, 0) === 1 ? 0 : 1;
    copy.MaskBlendMode = blend;
    copy.MaskValue = blend === 1 ? 0 : 1;
    return copy;
  });
}

/**
 * Lightroom's own radius for a click with the Objects tool (a sample made by hand, Lightroom Classic 16.0.1): a
 * fraction of the photo's long side, as for brush strokes.
 */
export const OBJECT_CLICK_RADIUS = 0.048649;

/**
 * An object mask (Masking > Objects) without its bitmap: `Mask/Image` sub type 0 holding the strokes (one dab = a click)
 * that pick the object, as `Mask/Paint` gestures whose dabs start with the radius ("r 0.048649", "d x y"…). Lightroom
 * finds the object under them on updateAISettings.
 */
export function objectComponent(strokes: readonly BrushStroke[], op: MaskOp = 'add', invert = false): Raw {
  const first = strokes[0]?.dabs[0] ?? [0.5, 0.5];
  return {
    ...baseComponent('Object 1', op, invert),
    What: 'Mask/Image',
    MaskSubType: 0,
    MaskVersion: 1,
    ReferencePoint: `${fixed(first[0])} ${fixed(first[1])}`,
    Gesture: strokes.map((stroke) => ({
      What: 'Mask/Paint',
      MaskActive: true,
      MaskBlendMode: 0,
      MaskInverted: false,
      MaskValue: 1,
      MaskID: uuid(),
      MaskSyncID: syncId(),
      Radius: 0,
      Flow: 1,
      CenterWeight: 0,
      BrushGestureInterpretation: 0,
      Dabs: [`r ${fixed(stroke.radius)}`, ...stroke.dabs.map((d) => `d ${fixed(d[0])} ${fixed(d[1])}`)]
    }))
  };
}

/** Keys of an AI component that describe what to detect; the others hold the computed bitmap of one photo. */
const AI_KEEP = ['What', 'MaskSubType', 'MaskSubCategoryID', 'MaskVersion', 'MaskName', 'MaskActive', 'MaskBlendMode', 'MaskValue', 'MaskInverted', 'ReferencePoint'];

/** An AI component without its bitmap, so that Lightroom computes it again (for another photo). */
export function withoutBitmap(component: Raw): Raw {
  const out: Raw = {};
  for (const key of AI_KEEP) if (component[key] !== undefined) out[key] = component[key];
  return out;
}

/** A deep copy with fresh mask and correction ids (Lightroom keeps ids unique within a photo). */
export function renewIds<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => renewIds(v)) as T;
  if (typeof value !== 'object' || value === null) return value;
  const out: Raw = {};
  for (const [key, v] of Object.entries(value as Raw)) {
    if (key === 'MaskID' || key === 'CorrectionID') out[key] = uuid();
    else if (key === 'MaskSyncID' || key === 'CorrectionSyncID') out[key] = syncId();
    else out[key] = renewIds(v);
  }
  return out as T;
}

/** The structure the plugin checks before writing: corrections and their components, by id, in order. */
export function structureOf(table: readonly Raw[]): Array<{ id: string; components: string[] }> {
  return table.map((c) => ({
    id: str(c.CorrectionID),
    components: (Array.isArray(c.CorrectionMasks) ? (c.CorrectionMasks as Raw[]) : []).map((m) => str(m.MaskID))
  }));
}
