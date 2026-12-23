/**
 * Signature looks as data: a look is a named set of global moves found on real photos of a travel series
 * (each one is the difference between a hand-made version and its Polished
 * sibling), applied on top of the base look at a strength.
 *
 * - `adjust` holds the tonal moves, relative to what the photo has (every photo starts somewhere else);
 * - `set` holds the color character (mixer, grading, curve, effects), as the values to reach;
 * - `profile` switches to a black-and-white profile first.
 *
 * Strength (percent): `adjust` is scaled linearly; each `set` value moves from what the photo has now toward the
 * look's value (100 % = the look's value, 50 % = half-way), so a weak look never undoes the base look. Grading hues
 * say where the color goes, not how much of it, and are taken as they are. A curve moves point by point from the
 * photo's current curve.
 * A look belongs to a creative level: on a photo of a lower level it is applied weaker by default (strengthFor),
 * so that the look respects the level; an explicit strength is applied as given and reported.
 *
 * The skill (skill/lightroom-pro-edit/references/looks.md) describes the same looks; server/test/skill.test.ts
 * keeps the two lists in step.
 */
import { LrError } from '../lr/errors.js';
import { applyDeltas, checkValue, type Clamped, resolveDeltas, resolveParam, type Settings } from '../params/params.js';
import { DEFAULT_STYLE, isStyle, STYLES, type Style } from './levels.js';

export interface Look {
  /** Identifier, kebab-case. */
  name: string;
  title: string;
  /** The creative level the look belongs to at full strength. */
  level: Style;
  /** What it looks like, in one sentence. */
  intent: string;
  /** Scenes it was made for. */
  bestFor: string;
  /** Scenes it harms. */
  avoid: string;
  /** Black-and-white profile to switch to first (a name from list_profiles). */
  profile?: string;
  /** Values to reach (setting names as in set_develop_settings). */
  set?: Record<string, number | number[]>;
  /** Relative changes. */
  adjust?: Record<string, number>;
  /** The local moves that finish the look (masks): for the editor, not applied by apply_look. */
  finish: string;
}

export const LOOK_STRENGTH = { min: 10, max: 150, full: 100 } as const;

/** Default strength (percent) of a look on a photo whose level is `gap` levels below the look's. */
const STRENGTH_BELOW = [100, 60, 35, 25, 25] as const;

/** Taken as they are at any strength: a hue is a direction. */
const UNSCALED = /^(SplitToning(Shadow|Highlight)Hue|ColorGrade(Midtone|Global)Hue)$/;

export const LOOKS: readonly Look[] = [
  {
    name: 'golden-hour',
    title: 'Golden Hour',
    level: 'polished',
    intent: 'the base look tuned for low sun: warmer, the sky held back so the gold stays in it, yellows left alone, deeper blacks',
    bestFor: 'golden hour, sunsets and sunrises, warm backlight; the first step on any photo shot in the last hour of light',
    avoid: 'midday and white architecture (it turns the whites cream)',
    adjust: { Temperature: 300, Exposure: -0.1, Highlights: -30, Whites: -10, Blacks: -7, Dehaze: 2 },
    set: { Vibrance: 16, 'Yellow saturation': 0 },
    finish:
      'Sky mask: −0.35 EV, Highlights −30, Dehaze +8, Saturation +4, Temperature +2. A radial lift on the foreground subject (+0.4 EV, Shadows +20, Texture +12, Temperature +6). ' +
      'With a person: check a skin region (hue 15–28°, saturation under about 45 %); if it is more orange, Orange saturation −8 and Orange luminance +6.'
  },
  {
    name: 'airy-cycladic',
    title: 'Airy Cycladic',
    level: 'editorial',
    intent: 'bright, open and calm: white walls near paper white, soft contrast, greens and yellows quietened so that blue and the accent color carry the frame',
    bestFor: 'white villages, alleys, bougainvillea, midday light, architecture against blue sky',
    avoid: 'golden hour and sunsets (it removes the gold), backlit action',
    adjust: { Exposure: 0.15, Contrast: -23, Highlights: -15, Shadows: 20, Whites: 8, Clarity: -14, Texture: 5 },
    set: {
      'Green saturation': -28,
      'Yellow saturation': -18,
      'Blue saturation': 6,
      'Green luminance': 8,
      'Magenta luminance': 8,
      Vibrance: 14,
      'Vignette amount': -6
    },
    finish:
      'Set the exposure by the walls first (95 % of the luminance around 220–235 in a wall region). Measure a region named "sky" (205–225°); if it reads cyan, check the calibration first (Calibration blue hue 0, Calibration blue saturation 25 or less, as in base v5), then Blue hue 0 or a little above; ' +
      'a soft radial lift (+0.2 EV) on the subject of the alley.'
  },
  {
    name: 'deep-blue-action',
    title: 'Deep Blue Action',
    level: 'bold',
    intent: 'graphic sea and sky in deep blue with crisp whites: the subject cuts out against saturated water, spray and foam stay bright',
    bestFor: 'kitesurf, sailing, swimmers, boats, anything fast on blue water in hard light',
    avoid: 'portraits (skin turns hard), haze, golden hour',
    adjust: { Exposure: 0.3, Contrast: 10, Highlights: 10, Shadows: -10, Whites: 10, Blacks: 5, Dehaze: 12, Clarity: 8, Texture: 10 },
    set: {
      'Blue luminance': -30,
      'Aqua luminance': -15,
      'Blue saturation': 10,
      'Aqua saturation': 15,
      'Orange saturation': -5,
      Saturation: 5,
      Vibrance: 25,
      'Grading shadows hue': 220,
      'Grading shadows saturation': 15,
      'Grading highlights hue': 50,
      'Grading highlights saturation': 6
    },
    finish:
      'The highlights are the light: the spray must stay white (Highlights no lower than −50 in total). Subject mask: +0.3 EV, Texture +15, Clarity +10; ' +
      'sky mask −0.3 EV. At golden hour warm the spray with a luminance mask on the brightest tones (Temperature +12 to +18) and use golden-hour instead of this look.'
  },
  {
    name: 'golden-fire',
    title: 'Golden Fire',
    level: 'bold',
    intent: 'a sunset turned up: deep orange and gold from edge to edge, dark clean silhouettes, the sun a small hot core instead of a white hole',
    bestFor: 'sunsets and sunrises with the sun or its glow in the frame, silhouettes, warm backlight on water',
    avoid: 'portraits where skin must stay natural, midday, white architecture; do not add it on top of golden-hour (it contains it)',
    adjust: { Temperature: 700, Exposure: -0.2, Highlights: -30, Whites: -10, Blacks: -7, Dehaze: 2 },
    set: { Vibrance: 22, 'Orange saturation': 8, 'Yellow saturation': 0 },
    finish:
      'Sky mask: −0.35 EV, Highlights −30, Dehaze +8, Saturation +18, Temperature +12. A radial lift on the foreground subject (+0.4 EV, Shadows +20, Texture +12, Temperature +6). ' +
      'A color channel clipped in the sky (20–30 %) is normal in a sunset: judge the sun by eye, not by that figure.'
  },
  {
    name: 'moody-film',
    title: 'Moody Film',
    level: 'artistic',
    intent: 'faded film: lifted blacks, a soft shoulder, muted greens and yellows, a cool shadow against a warm highlight, visible grain',
    bestFor: 'quiet streets, overcast or shaded scenes, details, a day that felt slow',
    avoid: 'action, clean architecture, any photo whose point is color',
    adjust: { Clarity: -18 },
    set: {
      'Point curve': [0, 22, 60, 62, 128, 134, 196, 204, 255, 244],
      Saturation: -14,
      Vibrance: 8,
      'Green saturation': -35,
      'Yellow saturation': -20,
      'Grading shadows hue': 205,
      'Grading shadows saturation': 14,
      'Grading highlights hue': 48,
      'Grading balance': -10,
      'Grain amount': 32,
      'Vignette amount': -14
    },
    finish:
      'The curve replaces the curve of the base look: compare the luminance mean with the version you started from (compare_photos) and correct Exposure by ±0.1–0.2 if it moved. ' +
      'Nothing local: the look lives on evenness.'
  },
  {
    name: 'cool-duotone-bw',
    title: 'Cool Duotone B&W',
    level: 'artistic',
    intent: 'true black and white with a dark dramatic sky and sea, bright skin and sand, a cool shadow tint and a faint warm highlight',
    bestFor: 'action against sky or sea, graphic compositions, strong shapes, harsh midday light that color cannot save',
    avoid: 'photos that live on a color accent, soft pastel light',
    profile: 'Adobe Monochrome',
    adjust: { Exposure: 0.2, Contrast: 10, Whites: 10, Dehaze: 8, Clarity: 8, Texture: 10 },
    set: {
      'B&W mix Blue': -60,
      'B&W mix Aqua': -40,
      'B&W mix Orange': 30,
      'B&W mix Yellow': 20,
      'Grading shadows hue': 220,
      'Grading shadows saturation': 15,
      'Grading highlights hue': 50,
      'Grading highlights saturation': 6
    },
    finish: 'Sky mask −0.3 EV if the sky is still pale; subject mask +0.3 EV, Clarity +10. The grading is the duotone: keep it.'
  },
  {
    name: 'red-filter-portrait-bw',
    title: 'Red Filter Portrait B&W',
    level: 'artistic',
    intent: 'classic portrait black and white as through a red filter: luminous even skin, dark sky and foliage, a quiet split tone and gentle grain',
    bestFor: 'portraits and people in daylight, golden hour skin, faces against sea or sky',
    avoid: 'red or pink subjects that must stay dark (flowers turn white), night',
    profile: 'B&W Red Filter',
    adjust: { Contrast: 3, Clarity: -2 },
    set: {
      'B&W mix Orange': 12,
      'B&W mix Red': 8,
      'B&W mix Blue': -45,
      'B&W mix Aqua': -35,
      'B&W mix Green': -15,
      'B&W mix Magenta': -10,
      'Grading shadows hue': 225,
      'Grading shadows saturation': 6,
      'Grading highlights hue': 42,
      'Grading highlights saturation': 7,
      'Grain amount': 28
    },
    finish: 'Face skin mask (create_mask kind "face_skin"): +0.15 EV, Texture −10. Background mask: −0.25 EV, Clarity −10. Check that the eyes are not blocked.'
  }
];

export function findLook(name: string): Look {
  const slug = (text: string): string => text.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const wanted = slug(name);
  const look = LOOKS.find((l) => l.name === wanted || slug(l.title) === wanted);
  if (!look) {
    throw new LrError('NOT_FOUND', `Unknown look "${name}". Looks: ${LOOKS.map((l) => l.name).join(', ')} (list_looks describes them).`);
  }
  return look;
}

/** The default strength (percent) of a look on a photo of this creative level. */
export function strengthFor(look: Look, style: unknown): number {
  const level = isStyle(style) ? style : DEFAULT_STYLE;
  const gap = STYLES.indexOf(look.level) - STYLES.indexOf(level);
  return gap <= 0 ? LOOK_STRENGTH.full : (STRENGTH_BELOW[gap] ?? 25);
}

function roundFor(key: string, value: number): number {
  if (key === 'Exposure2012') return Math.round(value * 100) / 100;
  if (key === 'Temperature') return Math.round(value / 50) * 50;
  return Math.round(value);
}

/** The settings keys a look reads and writes (Lightroom's names). */
export function lookKeys(look: Look): string[] {
  return [...Object.keys(look.set ?? {}), ...Object.keys(look.adjust ?? {})].map((name) => resolveParam(name).key);
}

/** Value at `x` of a point curve given as a flat list [x1, y1, x2, y2…] (straight line when there is none). */
function curveAt(curve: unknown, x: number): number {
  if (!Array.isArray(curve) || curve.length < 4 || curve.some((v) => typeof v !== 'number')) return x;
  const points = curve as number[];
  if (x <= (points[0] as number)) return points[1] as number;
  for (let i = 2; i < points.length; i += 2) {
    const x1 = points[i] as number;
    if (x <= x1) {
      const x0 = points[i - 2] as number;
      const y0 = points[i - 1] as number;
      const y1 = points[i + 1] as number;
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return points[points.length - 1] as number;
}

export interface LookPlan {
  /** What to write, keyed by Lightroom's settings keys. */
  settings: Settings;
  clamped: Clamped[];
  /** Moves left out because the photo has no such value (Temperature on a non-raw photo). */
  skipped: string[];
}

/** The settings one photo gets from a look at a strength (percent), given its current settings. */
export function planLook(look: Look, strengthPct: number, current: Record<string, unknown>): LookPlan {
  const s = Math.min(LOOK_STRENGTH.max, Math.max(LOOK_STRENGTH.min, strengthPct)) / 100;
  const clamped: Clamped[] = [];
  const settings: Settings = {};

  const scaled: Record<string, number> = {};
  const start: Record<string, unknown> = { ...current };
  const skipped: string[] = [];
  for (const [name, delta] of Object.entries(look.adjust ?? {})) {
    const key = resolveParam(name).key;
    const value = roundFor(key, delta * s);
    if (value === 0) continue;
    if (typeof start[key] !== 'number') {
      // A photo without a Kelvin temperature (JPEG, TIFF) cannot be warmed by degrees; any other slider starts at zero.
      if (key === 'Temperature') {
        skipped.push(name);
        continue;
      }
      start[key] = 0;
    }
    scaled[name] = value;
  }
  const relative = applyDeltas(start, resolveDeltas(scaled));
  Object.assign(settings, relative.settings);
  clamped.push(...relative.clamped);

  for (const [name, target] of Object.entries(look.set ?? {})) {
    const def = resolveParam(name);
    let value: number | number[];
    if (Array.isArray(target)) {
      const now = current[def.key];
      value = target.map((v, index) => {
        if (index % 2 === 0) return v;
        const from = curveAt(now, target[index - 1] as number);
        return Math.min(255, Math.max(0, Math.round(from + (v - from) * s)));
      });
    } else if (UNSCALED.test(def.key)) {
      value = target;
    } else {
      const now = typeof current[def.key] === 'number' ? (current[def.key] as number) : 0;
      value = roundFor(def.key, now + (target - now) * s);
    }
    settings[def.key] = checkValue(def, value, clamped);
  }
  return { settings, clamped, skipped };
}

/** "airy-cycladic — Airy Cycladic (editorial): bright, open…" */
export function lookLine(look: Look): string {
  return `${look.name} — ${look.title} (${look.level}${look.profile ? ', black and white' : ''}): ${look.intent}.`;
}

const signed = (value: number): string => `${value > 0 ? '+' : ''}${value}`;

/** The full description of the looks, for list_looks. */
export function looksText(): string {
  const lines: string[] = [];
  for (const look of LOOKS) {
    const moves = Object.entries(look.adjust ?? {}).map(([k, v]) => `${k} ${signed(v)}`);
    const values = Object.entries(look.set ?? {}).map(([k, v]) => `${k} ${Array.isArray(v) ? `[${v.join(', ')}]` : v}`);
    lines.push(
      lookLine(look),
      `  Best for: ${look.bestFor}. Avoid on: ${look.avoid}.`,
      `  At 100 %: ${look.profile ? `profile ${look.profile}; ` : ''}moves ${moves.join(', ') || 'none'}; values ${values.join(', ') || 'none'}.`,
      `  To finish: ${look.finish}`
    );
  }
  return lines.join('\n');
}
