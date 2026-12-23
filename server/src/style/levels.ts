/**
 * Creative levels: how far Claude may push the edit of a photo. The user sets one per photo in Lightroom's Metadata
 * panel ("Claude style", plugin field `style`); an empty field means Polished, the default.
 */
export const STYLES = ['natural', 'polished', 'editorial', 'bold', 'artistic'] as const;
export type Style = (typeof STYLES)[number];
export const DEFAULT_STYLE: Style = 'polished';

export const STYLE_LABELS: Record<Style, string> = {
  natural: 'Natural',
  polished: 'Polished',
  editorial: 'Editorial',
  bold: 'Bold',
  artistic: 'Artistic'
};

export function isStyle(value: unknown): value is Style {
  return typeof value === 'string' && (STYLES as readonly string[]).includes(value);
}

/** "Bold", or "Polished (default)" when the field is empty or unknown. */
export function styleLabel(value: unknown): string {
  return isStyle(value) ? STYLE_LABELS[value] : `${STYLE_LABELS[DEFAULT_STYLE]} (default)`;
}

// ---------------------------------------------------------------------------------------------------------------
// Bounds: what each level allows. A value beyond a bound is applied and reported, never refused: the user may
// have asked for exactly that. The skill (skill/lightroom-pro-edit) explains the intent of each level.

export interface Bound {
  /** Develop settings keys the bound applies to (Lightroom's settings table). */
  keys: readonly string[];
  /** Short name used in the report. */
  label: string;
  min?: number;
  max?: number;
}

const GRADING_SATURATION = ['SplitToningShadowSaturation', 'SplitToningHighlightSaturation', 'ColorGradeMidtoneSat', 'ColorGradeGlobalSat'] as const;

function bounds(o: {
  saturation: number;
  vibrance: number;
  grading: number;
  clarity: number;
  dehaze: number;
  texture: number;
  vignette: number;
}): Bound[] {
  return [
    { keys: ['Saturation'], label: 'Saturation', min: -o.saturation, max: o.saturation },
    { keys: ['Vibrance'], label: 'Vibrance', max: o.vibrance },
    { keys: GRADING_SATURATION, label: 'Color grading saturation', max: o.grading },
    { keys: ['Clarity2012'], label: 'Clarity', min: -o.clarity, max: o.clarity },
    { keys: ['Dehaze'], label: 'Dehaze', min: -o.dehaze, max: o.dehaze },
    { keys: ['Texture'], label: 'Texture', min: -o.texture, max: o.texture },
    { keys: ['PostCropVignetteAmount'], label: 'Vignette', min: o.vignette }
  ];
}

export interface Level {
  style: Style;
  label: string;
  intent: string;
  /** Global slider bounds; empty = no bound beyond Lightroom's. */
  bounds: Bound[];
  /** Mask bounds: the most a subject (or people) mask may be lifted, in EV; the warmest local Temp. */
  subjectLift?: number;
  localTemperature?: number;
}

export const LEVELS: Record<Style, Level> = {
  natural: {
    style: 'natural',
    label: 'Natural',
    intent: 'as seen, cleaned up: true color, gentle contrast, nothing a viewer would notice as an edit',
    bounds: bounds({ saturation: 5, vibrance: 10, grading: 5, clarity: 10, dehaze: 10, texture: 15, vignette: -8 }),
    subjectLift: 0.3,
    localTemperature: 8
  },
  polished: {
    style: 'polished',
    label: 'Polished',
    intent: "the series look, as a careful professional would deliver it: the look preset plus per-photo corrections",
    bounds: bounds({ saturation: 10, vibrance: 20, grading: 12, clarity: 15, dehaze: 15, texture: 20, vignette: -12 }),
    subjectLift: 0.4,
    localTemperature: 15
  },
  editorial: {
    style: 'editorial',
    label: 'Editorial',
    intent: 'a stronger, magazine look that is still believable: shaped light, deeper curve, local curves on sky and subject',
    bounds: bounds({ saturation: 12, vibrance: 25, grading: 18, clarity: 20, dehaze: 20, texture: 25, vignette: -20 }),
    subjectLift: 0.5,
    localTemperature: 20
  },
  bold: {
    style: 'bold',
    label: 'Bold',
    intent: 'punchy and graphic, made to stop a thumb: strong separation, dramatic skies, saturated but clean color',
    bounds: bounds({ saturation: 15, vibrance: 30, grading: 25, clarity: 30, dehaze: 30, texture: 35, vignette: -30 }),
    subjectLift: 0.6,
    localTemperature: 25
  },
  artistic: {
    style: 'artistic',
    label: 'Artistic',
    intent: 'may leave realism: color shifts, black and white, heavy grading and vignette, unusual crops; always on a virtual copy',
    bounds: []
  }
};

export function levelOf(style: unknown): Level {
  return LEVELS[isStyle(style) ? style : DEFAULT_STYLE];
}

function shown(value: number): string {
  const text = String(Math.round(value * 100) / 100);
  return value > 0 ? `+${text}` : text;
}

function rangeText(b: Bound): string {
  if (b.min !== undefined && b.max !== undefined) return b.min === -b.max ? `±${b.max}` : `${shown(b.min)} to ${shown(b.max)}`;
  if (b.max !== undefined) return `up to ${shown(b.max)}`;
  return `down to ${shown(b.min as number)}`;
}

/** "Saturation +30 (±5)" for each of these settings beyond the level's bounds. */
export function beyondLevel(style: unknown, settings: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const bound of levelOf(style).bounds) {
    let worst: number | undefined;
    for (const key of bound.keys) {
      const value = settings[key];
      if (typeof value !== 'number') continue;
      const over = (bound.max !== undefined && value > bound.max) || (bound.min !== undefined && value < bound.min);
      if (over && (worst === undefined || Math.abs(value) > Math.abs(worst))) worst = value;
    }
    if (worst !== undefined) out.push(`${bound.label} ${shown(worst)} (${rangeText(bound)})`);
  }
  return out;
}

/** Mask adjustments beyond the level: a subject lift, a warm local temperature. */
/** Masks whose lift is a subject lift: the subject, and the people kinds that cover a person or their skin. */
const LIFT_KINDS = new Set(['subject', 'ai', 'people', 'person', 'face_skin', 'body_skin']);

export function maskBeyondLevel(style: unknown, mask: { kinds: readonly string[]; adjustments: Record<string, number> }): string[] {
  const level = levelOf(style);
  const out: string[] = [];
  const exposure = mask.adjustments.exposure ?? 0;
  if (level.subjectLift !== undefined && exposure > level.subjectLift + 1e-9 && mask.kinds.some((k) => LIFT_KINDS.has(k))) {
    out.push(`subject lift ${shown(exposure)} EV (up to +${level.subjectLift} EV)`);
  }
  const temperature = mask.adjustments.temperature ?? 0;
  if (level.localTemperature !== undefined && temperature > level.localTemperature) {
    out.push(`local Temp ${shown(temperature)} (up to +${level.localTemperature})`);
  }
  return out;
}

export interface LevelRow {
  id: number | string;
  style?: unknown;
}

/**
 * Report lines for a write: one line per level, e.g.
 * "Beyond the Natural level on #10004, #10005: Saturation +30 (±5). Applied anyway: lower it, or raise the photo's level…"
 */
export function levelReport(rows: ReadonlyArray<LevelRow & { beyond: string[] }>, dryRun = false): string[] {
  const groups = new Map<string, { label: string; ids: Array<number | string>; isDefault: boolean }>();
  for (const row of rows) {
    if (row.beyond.length === 0) continue;
    const level = levelOf(row.style);
    const key = `${level.style}|${isStyle(row.style) ? '' : 'default'}|${row.beyond.join(', ')}`;
    const group = groups.get(key) ?? { label: row.beyond.join(', '), ids: [], isDefault: !isStyle(row.style) };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  const lines: string[] = [];
  for (const [key, group] of groups) {
    const level = LEVELS[key.split('|')[0] as Style];
    const ids = group.ids.slice(0, 8).map((id) => `#${id}`).join(', ') + (group.ids.length > 8 ? ` and ${group.ids.length - 8} more` : '');
    lines.push(
      `Beyond the ${level.label} level${group.isDefault ? ' (default: no Claude style set)' : ''} on ${ids}: ${group.label}. ` +
        (dryRun
          ? 'It would be applied as asked: go on only if the user asked for it, otherwise lower it or raise the level (set_photo_style).'
          : 'Applied anyway: keep it only if the user asked for it, otherwise lower it or raise the level (set_photo_style).')
    );
  }
  return lines;
}

/** One line per level, for tool descriptions and the server instructions. */
export function levelsSummary(): string {
  return STYLES.map((s) => `${LEVELS[s].label} = ${LEVELS[s].intent}`).join('; ');
}
