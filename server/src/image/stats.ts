import sharp from 'sharp';

const SAMPLE_EDGE = 512;
const BINS = 16;
/** A channel at or above this value (0–255) is treated as clipped; at or below 255 − this, as black. */
const CLIP_HIGH = 252;
const CLIP_LOW = 3;
/** HSV saturation under which a pixel counts as "near neutral" (grey, white, concrete, foam…). */
const NEUTRAL_SATURATION = 0.3;
const NEUTRAL_MIN_LUMA = 40;
const NEUTRAL_MAX_LUMA = 235;
/** The dark tones measured for saturation: above the noise of pure black, below the midtones. */
const DARK_MIN_LUMA = 16;
const DARK_MAX_LUMA = 96;

export interface ImageStats {
  width: number;
  height: number;
  /** Share of pixels per luminance bin, darkest first, in percent (16 bins over 0–255). */
  histogram: number[];
  /** Mean, median and the values under which 1 %, 5 %, 95 % and 99 % of the pixels sit. */
  luminance: { mean: number; median: number; p1: number; p5: number; p95: number; p99: number };
  meanRgb: { r: number; g: number; b: number };
  clipping: {
    /** Pixels that are pure black (all channels ≤ 3), in percent. */
    shadowsPct: number;
    /** Pixels that are pure white (all channels ≥ 252), in percent. */
    highlightsPct: number;
    /** Pixels with one or two channels ≥ 252 (color clipping: skies, skin, sunsets), in percent. */
    channelPct: number;
    /** The channel that clips in most of those pixels (set when channelPct ≥ 1). */
    channel?: 'red' | 'green' | 'blue';
  };
  /** Mean color as hue (degrees, 0 = red, 30 = orange, 60 = yellow, 120 = green, 180 = cyan, 240 = blue) and HSV saturation (percent). */
  meanHue: { hue: number; saturationPct: number };
  /** HSV saturation over the image, in percent. */
  saturation: { mean: number; p95: number };
  /** The dark tones (luminance 16–96, above the noise of pure black): their share of the image and their mean saturation, in percent. */
  darkTones: { sharePct: number; saturationPct: number };
  /**
   * Warmth (red minus blue, scaled to 100) of the brightest fifth and of the darkest third of the image.
   * Warm light is in the highlights and leaves the shadows cooler: a cast warms both alike.
   */
  light: { highlightsWarmth: number; shadowsWarmth: number };
  /** Share of the image per color family among clearly colored pixels, largest first (at most 4), with their mean hue and saturation. */
  colors: Array<{ name: HueName; sharePct: number; hue: number; saturationPct: number }>;
  /** Color cast measured on near-neutral pixels; null when the image has too few of them. */
  neutrals: {
    /** Share of the image used for the measure, in percent. */
    sharePct: number;
    /** Red minus blue, in points of 255 scaled to 100: positive = warm (orange), negative = cool (blue). */
    warmth: number;
    /** Green minus the red/blue average: positive = green, negative = magenta. */
    tint: number;
  } | null;
}

/** The eight color families of Lightroom's color mixer, by hue angle. */
export const HUE_NAMES = ['red', 'orange', 'yellow', 'green', 'aqua', 'blue', 'purple', 'magenta'] as const;
export type HueName = (typeof HUE_NAMES)[number];
/** Upper hue limit (degrees) of each family, starting after magenta/red at 345°. */
const HUE_LIMITS: ReadonlyArray<readonly [number, HueName]> = [
  [15, 'red'],
  [45, 'orange'],
  [75, 'yellow'],
  [160, 'green'],
  [200, 'aqua'],
  [260, 'blue'],
  [295, 'purple'],
  [345, 'magenta'],
  [360, 'red']
];
/** A pixel counts as "colored" above this HSV saturation, between these luminances. */
const COLORED_SATURATION = 0.25;
const COLORED_MIN_LUMA = 25;
const COLORED_MAX_LUMA = 245;

export function hueOf(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return 0;
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  return h < 0 ? h + 360 : h;
}

export function hueName(hue: number): HueName {
  for (const [limit, name] of HUE_LIMITS) if (hue < limit) return name;
  return 'red';
}

/** A rectangle of the image, as fractions of its width and height (0–1, origin top left). */
export interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/** Histogram, clipping and color figures of an image, or of a rectangle of it (computed on a reduced copy). */
export async function computeStats(input: Buffer, region?: Region): Promise<ImageStats> {
  const meta = await sharp(input).metadata();
  let source = sharp(input).rotate();
  if (region) {
    // The rectangle is cut on the upright image, so rotate first (a separate pipeline keeps the order explicit).
    const upright = await sharp(input).rotate().toBuffer({ resolveWithObject: true });
    const W = upright.info.width;
    const H = upright.info.height;
    const left = Math.min(W - 1, Math.max(0, Math.round(region.x * W)));
    const top = Math.min(H - 1, Math.max(0, Math.round(region.y * H)));
    const width = Math.max(1, Math.min(W - left, Math.round(region.w * W)));
    const height = Math.max(1, Math.min(H - top, Math.round(region.h * H)));
    source = sharp(upright.data).extract({ left, top, width, height });
  }
  const { data, info } = await source
    .resize({ width: SAMPLE_EDGE, height: SAMPLE_EDGE, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });

  const channels = info.channels;
  const pixels = info.width * info.height;
  const lumaCounts = new Array<number>(256).fill(0);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumLuma = 0;
  let black = 0;
  let white = 0;
  let channelClip = 0;
  const clipBy = [0, 0, 0];
  let neutralCount = 0;
  let neutralR = 0;
  let neutralG = 0;
  let neutralB = 0;
  let sumSaturation = 0;
  let darkCount = 0;
  let darkSaturation = 0;
  const saturationCounts = new Array<number>(101).fill(0);
  /** Per luminance value: sum of (r − b), to measure warmth by brightness band afterwards. */
  const warmthByLuma = new Array<number>(256).fill(0);
  const hueCount = new Map<HueName, number>();
  const hueSaturation = new Map<HueName, number>();
  /** Per family: sum of the unit vectors of the hues (a circular mean: red sits on both sides of 0°). */
  const hueVector = new Map<HueName, { x: number; y: number }>();
  let colored = 0;

  for (let i = 0; i < pixels; i++) {
    const offset = i * channels;
    const r = data[offset] as number;
    const g = channels >= 3 ? (data[offset + 1] as number) : r;
    const b = channels >= 3 ? (data[offset + 2] as number) : r;
    const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    lumaCounts[Math.min(255, Math.round(luma))]! += 1;
    sumR += r;
    sumG += g;
    sumB += b;
    sumLuma += luma;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    if (max <= CLIP_LOW) black += 1;
    else if (min >= CLIP_HIGH) white += 1;
    else if (max >= CLIP_HIGH) {
      channelClip += 1;
      if (r >= CLIP_HIGH) clipBy[0]! += 1;
      if (g >= CLIP_HIGH) clipBy[1]! += 1;
      if (b >= CLIP_HIGH) clipBy[2]! += 1;
    }

    const saturation = max === 0 ? 0 : (max - min) / max;
    sumSaturation += saturation;
    saturationCounts[Math.round(saturation * 100)]! += 1;
    if (luma >= DARK_MIN_LUMA && luma <= DARK_MAX_LUMA) {
      darkCount += 1;
      darkSaturation += saturation;
    }
    warmthByLuma[Math.min(255, Math.round(luma))]! += r - b;
    if (saturation >= COLORED_SATURATION && luma >= COLORED_MIN_LUMA && luma <= COLORED_MAX_LUMA) {
      const hue = hueOf(r, g, b);
      const name = hueName(hue);
      colored += 1;
      hueCount.set(name, (hueCount.get(name) ?? 0) + 1);
      hueSaturation.set(name, (hueSaturation.get(name) ?? 0) + saturation);
      const vector = hueVector.get(name) ?? { x: 0, y: 0 };
      vector.x += Math.cos((hue * Math.PI) / 180);
      vector.y += Math.sin((hue * Math.PI) / 180);
      hueVector.set(name, vector);
    }
    if (saturation < NEUTRAL_SATURATION && luma >= NEUTRAL_MIN_LUMA && luma <= NEUTRAL_MAX_LUMA) {
      neutralCount += 1;
      neutralR += r;
      neutralG += g;
      neutralB += b;
    }
  }

  const histogram = new Array<number>(BINS).fill(0);
  for (let value = 0; value < 256; value++) {
    histogram[Math.floor((value * BINS) / 256)]! += lumaCounts[value] as number;
  }
  const percentile = (share: number): number => {
    const target = pixels * share;
    let seen = 0;
    for (let value = 0; value < 256; value++) {
      seen += lumaCounts[value] as number;
      if (seen >= target) return value;
    }
    return 255;
  };
  const pct = (count: number): number => round1((count / pixels) * 100);

  const neutralShare = (neutralCount / pixels) * 100;
  const neutrals =
    neutralShare < 1
      ? null
      : {
          sharePct: round1(neutralShare),
          warmth: round1(((neutralR - neutralB) / neutralCount / 255) * 100),
          tint: round1(((neutralG - (neutralR + neutralB) / 2) / neutralCount / 255) * 100)
        };

  // Warmth of the brightest fifth and of the darkest third (by pixel count).
  const bandWarmth = (fromShare: number, toShare: number): number => {
    const from = pixels * fromShare;
    const to = pixels * toShare;
    let seen = 0;
    let sum = 0;
    let count = 0;
    for (let value = 0; value < 256; value++) {
      const n = lumaCounts[value] as number;
      if (n > 0) {
        const lo = Math.max(seen, from);
        const hi = Math.min(seen + n, to);
        if (hi > lo) {
          sum += ((warmthByLuma[value] as number) / n) * (hi - lo);
          count += hi - lo;
        }
      }
      seen += n;
    }
    return count === 0 ? 0 : round1((sum / count / 255) * 100);
  };
  let saturationP95 = 100;
  {
    let seen = 0;
    for (let value = 0; value <= 100; value++) {
      seen += saturationCounts[value] as number;
      if (seen >= pixels * 0.95) {
        saturationP95 = value;
        break;
      }
    }
  }
  const meanR = sumR / pixels;
  const meanG = sumG / pixels;
  const meanB = sumB / pixels;
  const meanMax = Math.max(meanR, meanG, meanB);
  const colors = [...hueCount.entries()]
    .map(([name, count]) => {
      const vector = hueVector.get(name) ?? { x: 1, y: 0 };
      const angle = (Math.atan2(vector.y, vector.x) * 180) / Math.PI;
      return {
        name,
        sharePct: round1((count / pixels) * 100),
        hue: Math.round(angle < 0 ? angle + 360 : angle) % 360,
        saturationPct: Math.round(((hueSaturation.get(name) ?? 0) / count) * 100)
      };
    })
    .filter((c) => c.sharePct >= 1)
    .sort((a, b) => b.sharePct - a.sharePct)
    .slice(0, 4);
  void colored;

  return {
    meanHue: {
      hue: Math.round(hueOf(meanR, meanG, meanB)),
      saturationPct: meanMax === 0 ? 0 : Math.round(((meanMax - Math.min(meanR, meanG, meanB)) / meanMax) * 100)
    },
    saturation: { mean: Math.round((sumSaturation / pixels) * 100), p95: saturationP95 },
    darkTones: { sharePct: pct(darkCount), saturationPct: darkCount === 0 ? 0 : Math.round((darkSaturation / darkCount) * 100) },
    light: { highlightsWarmth: bandWarmth(0.8, 1), shadowsWarmth: bandWarmth(0, 0.33) },
    colors,
    width: meta.width ?? info.width,
    height: meta.height ?? info.height,
    histogram: histogram.map(pct),
    luminance: {
      mean: Math.round(sumLuma / pixels),
      median: percentile(0.5),
      p1: percentile(0.01),
      p5: percentile(0.05),
      p95: percentile(0.95),
      p99: percentile(0.99)
    },
    meanRgb: { r: Math.round(sumR / pixels), g: Math.round(sumG / pixels), b: Math.round(sumB / pixels) },
    clipping: {
      shadowsPct: pct(black),
      highlightsPct: pct(white),
      channelPct: pct(channelClip),
      ...(pct(channelClip) >= 1 ? { channel: (['red', 'green', 'blue'] as const)[clipBy.indexOf(Math.max(...clipBy))] } : {})
    },
    neutrals
  };
}

function signed(value: number): string {
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}`;
}

/** Short text version of the stats, for the model. */
export function statsText(stats: ImageStats): string {
  const { luminance: l, clipping: c, meanRgb: m } = stats;
  const lines = [
    `Luminance (0–255): mean ${l.mean}, median ${l.median}, 5 %–95 % of pixels between ${l.p5} and ${l.p95}.`,
    `Clipping: pure black ${c.shadowsPct} %, pure white ${c.highlightsPct} %, color channel clipped ${c.channelPct} %` +
      (c.channel === 'red'
        ? ' (mostly red: usual in a sunset, warm light or a red subject, not blown highlights; on skin it means lost detail).'
        : c.channel === 'blue'
          ? ' (mostly blue: a saturated sky or sea at full brightness, not blown highlights).'
          : c.channel === 'green'
            ? ' (mostly green).'
            : '.'),
    `Mean color: R ${m.r}, G ${m.g}, B ${m.b} (hue ${stats.meanHue.hue}°, saturation ${stats.meanHue.saturationPct} %).`,
    `Saturation: mean ${stats.saturation.mean} %, 95 % of pixels under ${stats.saturation.p95} %.` +
      (stats.colors.length > 0
        ? ` Colors: ${stats.colors.map((c) => `${c.name} ${c.sharePct} % (hue ${c.hue}°, saturation ${c.saturationPct} %)`).join(', ')}.`
        : ' No clearly colored area.'),
    `Light: highlights warmth ${signed(stats.light.highlightsWarmth)}, shadows warmth ${signed(stats.light.shadowsWarmth)} ` +
      `(R−B; warm light keeps the shadows cooler than the highlights, a cast warms both).`
  ];
  if (stats.neutrals) {
    const n = stats.neutrals;
    const cast = Math.abs(n.warmth) < 2 ? 'neutral' : n.warmth > 0 ? 'warm' : 'cool';
    lines.push(
      `Near-neutral areas (${n.sharePct} % of the image): warmth ${signed(n.warmth)} (${cast}; R−B, positive = orange), ` +
        `tint ${signed(n.tint)} (positive = green, negative = magenta).`
    );
  } else {
    lines.push('Too few near-neutral areas to measure a color cast.');
  }
  lines.push(`Histogram, dark → bright (16 bins, % of pixels): ${stats.histogram.map((v) => v.toFixed(1)).join(' ')}`);
  for (const check of statsChecks(stats)) lines.push(`Check: ${check}`);
  return lines.join('\n');
}

/**
 * Measured checks, set on delivered frames of real series:
 * figures that mark a known failure. Without a name they look at the whole image; with a
 * region name ("sky", "sea", "face", "glitter", "wall"…) they apply that kind of area's target. Hints, never refusals:
 * a matte look, a soft frame or a high-key frame is a choice.
 */
export const CHECKS = {
  /**
   * No true black: the darkest 1 % above this, in a frame that has a real tonal range and is not high key.
   * Measured on the darkest 1 % so that deepening the blacks can only clear the check (the old rule on the
   * darkest 5 % plus a shadow mass passed the flattest frames and fired once they got darker).
   */
  black: { p1Above: 16, minRange: 100, highKeyMean: 150 },
  /** One or two channels at the ceiling on more than this share: lost detail away from the sun. */
  channelClipPct: 3,
  /** Past this share a sunset sky has lost its gradient. */
  channelClipSkyPct: 10,
  /** Dark tones (luminance 16–96) that are a real part of the frame, saturated, with the top of the saturation at the ceiling. */
  darkTones: { sharePct: 25, saturationPct: 58, saturationP95: 97 },
  /** Warm backlight whose brightest area is a plateau that stops short of white. */
  glint: { topBinsPct: 0.5, p95From: 160, plateau: 10, highlightsWarmth: 8 },
  /** A clear sky sits at 205–225°: below 200 it reads cyan, above 228 lavender, above 235 purple. */
  sky: { cyanBelow: 200, lavenderAbove: 228, purpleAbove: 235, saturationAbove: 90 },
  /** Deep sea 195–215°, shallows 185–200°; 70 % saturation is the target at Natural and Polished, 85 % the alarm. */
  sea: { greenBelow: 185, inkAbove: 220, saturationAbove: 85 },
  /** Skin: 15–28° in daylight, about 25–45 % saturation; in shade (a region darker than this) 45 % is the limit. */
  skin: { redBelow: 12, yellowAbove: 32, saturationAbove: 50, shadeLuminance: 100, shadeSaturationAbove: 45, channelClipPct: 0.5 },
  /** A face agrees with the same person's neck or arm within these. */
  faceNeck: { hue: 5, saturation: 8 },
  /** Backlit glitter and spray read as light only near white. */
  glitterP95: 235,
  /** A white wall's red minus blue (scaled to 100) beyond this reads cream (or blue). */
  wallWarmth: 6,
  /**
   * Grey haze: a bright frame whose brightest 1 % stop short of 200 with almost no color.
   * Set on 149 delivered frames: it fires on the three judged grey by eye and on no other.
   */
  haze: { medianFrom: 150, p99Below: 200, saturationBelow: 25 },
  /**
   * Low sun: under a warm sky (red minus blue, scaled to 100, from `skyFrom`) the water
   * sits no more than `gap` below it. The 15 is the seat's target; measured on five frames only.
   */
  seaSky: { skyFrom: 10, gap: 15 },
  /**
   * A dark sky in a sunlit frame: a blue sky under `luminanceBelow` when the frame's brightest
   * 5 % reach `frameP95` and its highlights are not warm. One failing frame and one deliberate deep sky stand behind it.
   */
  darkSky: { luminanceBelow: 80, hueFrom: 200, hueTo: 232, saturationFrom: 25, frameP95: 200, frameWarmthBelow: 10 },
  /** Before / after of one photo (compare_photos). */
  pair: {
    /** Low sun: highlights warmth of the "before" from this value; the edit may not lose more than `warmthLoss`. */
    lowSunWarmth: 10,
    warmthLoss: 3,
    /** Under this mean saturation the "after" is black and white (a duotone included): no warmth check. */
    monochromeSaturation: 18,
    /** A low-key frame (mean under this) may not lose more than `meanLoss` levels. */
    lowKeyMean: 95,
    meanLoss: 3,
    /** Soft at capture: darkest 5 % above `softP5` with the saturation's 95 % point under `softSaturationP95`. */
    softP5: 55,
    softSaturationP95: 40,
    softP5Loss: 20,
    softMeanShift: 10,
    /** Dark-tone saturation that rose by this much (when dark tones are a real part of the frame). */
    darkSaturationRise: 8,
    darkSaturationFrom: 50,
    /** Channel clipping that grew by this much and passed the limit. */
    clipRise: 2,
    /** A sea region may not sit more than this above the "before"; skin no more than `skinRise`. */
    seaRise: 5,
    skinRise: 8
  }
} as const;

type RegionKind = 'sky' | 'sea' | 'skin' | 'glitter' | 'wall';
const REGION_KINDS: ReadonlyArray<readonly [RegExp, RegionKind]> = [
  [/\bsk(y|ies)\b/i, 'sky'],
  [/\b(sea|water|ocean|lagoon|wave|waves|shallows)\b/i, 'sea'],
  [/\b(skin|face|cheek|cheeks|forehead|neck|arm|arms|hand|hands|shoulder|shoulders|chest|leg|legs)\b/i, 'skin'],
  [/\b(glitter|spray|sparkle|sparkles|specular|highlight|highlights)\b/i, 'glitter'],
  [/\b(wall|walls|white|whitewash)\b/i, 'wall']
];
const FACE = /\b(face|cheek|cheeks|forehead)\b/i;
const BODY = /\b(neck|arm|arms|hand|hands|shoulder|shoulders|chest|leg|legs)\b/i;

function regionKind(name: string): RegionKind | undefined {
  return REGION_KINDS.find(([pattern]) => pattern.test(name))?.[1];
}

/** The checks that fail, as sentences (empty when all pass). */
export function statsChecks(stats: ImageStats, name?: string): string[] {
  const out: string[] = [];
  const { luminance: l, meanHue: m, clipping: c } = stats;
  if (name === undefined) {
    if (l.p1 > CHECKS.black.p1Above && l.p95 - l.p1 >= CHECKS.black.minRange && l.mean < CHECKS.black.highKeyMean) {
      out.push(
        `the darkest 1 % stop at ${l.p1} (darkest 5 % at ${l.p5}): nothing in the frame is black, so the blacks may read milky. ` +
          'Right for haze, mist, soft backlight or a scene without deep shade (compare with the master: a frame soft at capture stays soft) ' +
          'and for a matte look; otherwise Blacks down or a point-curve floor under 10 until the darkest 1 % sit near 10.'
      );
    }
    if (c.channelPct > CHECKS.channelClipPct) {
      const channel = c.channel ?? 'one';
      out.push(
        `the ${channel} channel is clipped on ${c.channelPct} % of the frame: ` +
          (c.channelPct > CHECKS.channelClipSkyPct
            ? 'a sky or a light this large has lost its gradient (the core of the sun may clip, the sky around it holds). Highlights down (to −85 with the sun in frame), a sky mask at about −0.35 EV.'
            : 'away from the sun that is lost detail (a backlit figure, a painted door, lit skin). Highlights, or set_point_color on that color; measure a region on it.')
      );
    }
    const d = stats.darkTones;
    if (d.sharePct >= CHECKS.darkTones.sharePct && d.saturationPct >= CHECKS.darkTones.saturationPct && stats.saturation.p95 >= CHECKS.darkTones.saturationP95) {
      out.push(
        `${d.sharePct} % of the frame is dark tones at ${d.saturationPct} % saturation and the saturation reaches ${stats.saturation.p95} %: ` +
          'dark water, shade or a deep sky reads heavy and may clip in sRGB. Lower the saturation where it sits (a water, background or sky mask, −8 to −12), ' +
          'not globally, and check gamut: true. A look that wants it (Deep Blue Action) says so in the report.'
      );
    }
    const top = round1((stats.histogram[14] ?? 0) + (stats.histogram[15] ?? 0));
    if (top < CHECKS.glint.topBinsPct && l.p95 >= CHECKS.glint.p95From && l.p99 - l.p95 <= CHECKS.glint.plateau && stats.light.highlightsWarmth >= CHECKS.glint.highlightsWarmth) {
      out.push(
        `the brightest area is a plateau that stops at ${l.p99} in warm light: a backlit sky, haze or water that is the light of the picture ` +
          `reads beige, not luminous. Let the glints reach ${CHECKS.glitterP95}–250 (Whites, or a luminance mask from 0.8 with whites +15); a soft dusk without glints can stay.`
      );
    }
    if (l.median >= CHECKS.haze.medianFrom && l.p99 < CHECKS.haze.p99Below && stats.saturation.mean < CHECKS.haze.saturationBelow) {
      out.push(
        `a bright frame (median ${l.median}) whose brightest 1 % stop at ${l.p99}, at ${stats.saturation.mean} % saturation: haze or an overcast sky that reads grey, not as light. ` +
          'Let the haze reach 215–235 (Exposure or Whites, a sky mask) and give the light a color (white balance, highlight grading); ' +
          'a fog, a mist or a soft frame meant to stay quiet can stay, and the report says so.'
      );
    }
    return out;
  }
  const kind = regionKind(name);
  const colored = m.saturationPct >= 12;
  const hue = m.hue;
  switch (kind) {
    case 'sky':
      if (colored && hue >= 150 && hue <= 300) {
        if (hue < CHECKS.sky.cyanBelow) {
          out.push(
            `the sky reads cyan at ${hue}° (a clear sky sits at 205–225°): bring Calibration blue hue and Blue hue toward 0, ` +
              'Calibration blue saturation under +25, or shift it in a sky mask.'
          );
        } else if (hue > CHECKS.sky.purpleAbove) {
          out.push(`the sky reads purple at ${hue}° (a clear sky sits at 205–225°): lower Blue hue or Calibration blue hue.`);
        } else if (hue > CHECKS.sky.lavenderAbove) {
          out.push(`the sky leans lavender at ${hue}° (a clear sky sits at 205–225°): Blue hue −3 to −4, or a sky mask with saturation −8, then measure again.`);
        }
        if (m.saturationPct >= CHECKS.sky.saturationAbove) {
          out.push(`the sky sits at ${m.saturationPct} % saturation: a print and sRGB risk. Check gamut: true; Blue saturation or a sky mask with saturation −8 to −12.`);
        }
      }
      if (c.channelPct > CHECKS.channelClipSkyPct) {
        out.push(`the ${c.channel ?? 'one'} channel is clipped on ${c.channelPct} % of the sky: it has lost its gradient. Highlights down, a sky mask at about −0.35 EV.`);
      }
      break;
    case 'sea':
      if (colored && hue >= 150 && hue <= 300) {
        if (hue < CHECKS.sea.greenBelow) {
          out.push(`the water reads green at ${hue}° (deep sea 195–215°, shallows 185–200°): raise Aqua hue (positive moves aqua toward blue).`);
        } else if (hue > CHECKS.sea.inkAbove) {
          out.push(`the water reads ink blue at ${hue}° (deep sea 195–215°): lower Blue hue or Blue saturation.`);
        }
        if (m.saturationPct > CHECKS.sea.saturationAbove) {
          out.push(`the water sits at ${m.saturationPct} % saturation (70 % or less at Natural and Polished, 85 % at Bold): a water mask with saturation −8 to −12, not a global cut.`);
        }
      }
      break;
    case 'skin':
      if (colored && (hue <= 60 || hue >= 330)) {
        if (hue < CHECKS.skin.redBelow || hue >= 330) out.push(`the skin reads pink-red at ${hue}° (skin sits at 15–28°): Red hue +, or warm the white balance a little.`);
        else if (hue > CHECKS.skin.yellowAbove) out.push(`the skin reads yellow at ${hue}° (skin sits at 15–28°): Orange hue −5 to −10.`);
        if (m.saturationPct > CHECKS.skin.saturationAbove) {
          out.push(`skin saturation ${m.saturationPct} % is past natural skin (about 25–45 %): Orange saturation −5 to −10 or a face_skin mask.`);
        } else if (l.mean < CHECKS.skin.shadeLuminance && m.saturationPct > CHECKS.skin.shadeSaturationAbove) {
          out.push(`skin in shade at ${m.saturationPct} % saturation (luminance ${l.mean}): shaded skin stays at 45 % or less. A body_skin or face_skin mask with saturation −6 to −10, −10 in total with its point colors; past that, Orange saturation in the base. Stubble or a beard in the region is hair, not skin; under low sun, compare with the master first (warm light reads 55 % there too).`);
        }
      }
      if (c.channelPct > CHECKS.skin.channelClipPct) {
        out.push(`the ${c.channel ?? 'one'} channel is clipped on ${c.channelPct} % of the skin: lost detail. Highlights down, or the mask's exposure.`);
      }
      break;
    case 'glitter':
      if (l.p95 < CHECKS.glitterP95) {
        out.push(
          `the brightest light stops at ${l.p95}: backlit glitter and spray read as light only near white (${CHECKS.glitterP95}–250). ` +
            "Raise Whites, or a mask's exposure on them."
        );
      }
      break;
    case 'wall': {
      const warmth = round1(((stats.meanRgb.r - stats.meanRgb.b) / 255) * 100);
      if (m.saturationPct < 25 && warmth > CHECKS.wallWarmth) {
        out.push(`the white reads cream (R−B ${signed(warmth)}): warmth reached the walls; keep a white wall within ±4 (white balance, or highlight grading).`);
      } else if (m.saturationPct < 25 && warmth < -CHECKS.wallWarmth) {
        out.push(`the white reads blue (R−B ${signed(warmth)}): a sunlit white wall stays within ±4 (white balance); a wall in shade is cooler by nature.`);
      }
      break;
    }
    default:
      break;
  }
  return out;
}

/** The shortest way round the hue circle from `from` to `to`, in degrees (positive = toward yellow from red). */
function hueShift(from: number, to: number): number {
  return ((to - from + 540) % 360) - 180;
}

/** Red minus blue of an area's mean color, scaled to 100 (the warmth the wall check uses). */
function regionWarmth(stats: ImageStats): number {
  return round1(((stats.meanRgb.r - stats.meanRgb.b) / 255) * 100);
}

/**
 * Checks between the named regions of one image: a face against the same person's neck, arm or shoulder, the water
 * against a warm sky, and (with the whole frame's figures) a blue sky that is dark in a sunlit frame.
 * One list per region, in order (empty when nothing to say).
 */
export function crossRegionChecks(regions: ReadonlyArray<{ name?: string | undefined; stats: ImageStats }>, frame?: ImageStats): string[][] {
  const out: string[][] = regions.map(() => []);
  const kinds = regions.map((region) => (region.name === undefined ? undefined : regionKind(region.name)));
  const skyIndex = kinds.indexOf('sky');
  const sky = skyIndex < 0 ? undefined : regions[skyIndex];
  if (sky) {
    const skyWarmth = regionWarmth(sky.stats);
    if (skyWarmth >= CHECKS.seaSky.skyFrom) {
      regions.forEach((region, index) => {
        if (kinds[index] !== 'sea' && kinds[index] !== 'glitter') return;
        const warmth = regionWarmth(region.stats);
        const gap = round1(skyWarmth - warmth);
        if (gap <= CHECKS.seaSky.gap) return;
        (out[index] as string[]).push(
          `the water (R−B ${signed(warmth)}) sits ${gap} below its sky (R−B ${signed(skyWarmth)}): under a warm sky the water carries its light within ${CHECKS.seaSky.gap}. ` +
            'Grade the water toward the sky in a water mask (temperature +, or gradeShadowsHue near the sky hue), or the glitter in a luminance mask; ' +
            'never with Orange saturation. Water in the shade of a hull or a headland stays cooler by nature.'
        );
      });
    }
  }
  if (frame && frame.luminance.p95 >= CHECKS.darkSky.frameP95 && frame.light.highlightsWarmth < CHECKS.darkSky.frameWarmthBelow) {
    regions.forEach((region, index) => {
      if (kinds[index] !== 'sky') return;
      const { meanHue: m, luminance: l } = region.stats;
      if (m.hue < CHECKS.darkSky.hueFrom || m.hue > CHECKS.darkSky.hueTo || m.saturationPct < CHECKS.darkSky.saturationFrom) return;
      if (l.mean >= CHECKS.darkSky.luminanceBelow) return;
      (out[index] as string[]).push(
        `the sky sits at luminance ${l.mean} in a sunlit frame (brightest 5 % at ${frame.luminance.p95}): a blue this dark reads as dusk over daylight. ` +
          'Raise it (exposure in the sky mask, or Blue luminance) toward 110 or more; a sky kept deep on purpose (Lit Monolith, a storm) can stay, and the report says so.'
      );
    });
  }
  const body = regions.find((region) => region.name !== undefined && BODY.test(region.name) && !FACE.test(region.name));
  if (!body) return out;
  regions.forEach((region, index) => {
    if (region.name === undefined || !FACE.test(region.name)) return;
    const face = region.stats.meanHue;
    const ref = body.stats.meanHue;
    const dHue = hueShift(ref.hue, face.hue);
    const dSat = face.saturationPct - ref.saturationPct;
    if (Math.abs(dHue) <= CHECKS.faceNeck.hue && Math.abs(dSat) <= CHECKS.faceNeck.saturation) return;
    const how = [
      Math.abs(dHue) > CHECKS.faceNeck.hue ? (dHue < 0 ? `pinker by ${Math.abs(dHue)}°` : `yellower by ${dHue}°`) : '',
      Math.abs(dSat) > CHECKS.faceNeck.saturation ? `${dSat > 0 ? 'more' : 'less'} saturated by ${Math.abs(dSat)} points` : ''
    ].filter(Boolean);
    (out[index] as string[]).push(
      `the face (${face.hue}°, ${face.saturationPct} %) is ${how.join(' and ')} than "${body.name}" (${ref.hue}°, ${ref.saturationPct} %): ` +
        `a face agrees with the same person's neck and arm within ${CHECKS.faceNeck.hue}° and ${CHECKS.faceNeck.saturation} points. ` +
        'Bring the face toward it in a face_skin mask (hue, saturation); never copy that mask to another photo.'
    );
  });
  return out;
}

/** Checks that need the same photo before and after an edit (compare_photos against the session start or the master). */
export function pairChecks(before: ImageStats, after: ImageStats): string[] {
  const out: string[] = [];
  const P = CHECKS.pair;
  const warmthLoss = round1(before.light.highlightsWarmth - after.light.highlightsWarmth);
  // A black-and-white version has no warmth to keep.
  const monochrome = after.saturation.mean < P.monochromeSaturation;
  if (!monochrome && before.light.highlightsWarmth >= P.lowSunWarmth && warmthLoss > P.warmthLoss) {
    out.push(
      `low-sun warmth lost: highlights warmth ${signed(before.light.highlightsWarmth)} → ${signed(after.light.highlightsWarmth)} (more than ${P.warmthLoss} below the "before"). ` +
        'Give it back in the white balance (+200 to +300 K), then a sky mask at temperature +6 to +8 or a glitter luminance mask at +12; never with Orange saturation.'
    );
  }
  const soft = before.luminance.p5 > P.softP5 && before.saturation.p95 < P.softSaturationP95;
  if (soft) {
    const p5Loss = before.luminance.p5 - after.luminance.p5;
    const meanShift = after.luminance.mean - before.luminance.mean;
    if (p5Loss > P.softP5Loss || Math.abs(meanShift) > P.softMeanShift) {
      out.push(
        `soft at capture (darkest 5 % at ${before.luminance.p5}, saturation 95 % under ${before.saturation.p95} %) and the edit made it hard: ` +
          `darkest 5 % ${before.luminance.p5} → ${after.luminance.p5}, mean ${signed(meanShift)}. Keep haze, mist and diffuse backlight soft: Blacks −8 or higher, ` +
          'no contrast mask on water or sky, the mean within 10 of the "before".'
      );
    }
  } else if (before.luminance.mean < P.lowKeyMean && before.luminance.mean - after.luminance.mean > P.meanLoss) {
    out.push(
      `low-key frame darker by ${before.luminance.mean - after.luminance.mean} levels (mean ${before.luminance.mean} → ${after.luminance.mean}): ` +
        'give back Exposure +0.1 to +0.2 (a new curve, Dehaze, Contrast or darker blues took it); on a people frame set it by the face region.'
    );
  }
  const darkRise = after.darkTones.saturationPct - before.darkTones.saturationPct;
  if (after.darkTones.sharePct >= CHECKS.darkTones.sharePct && after.darkTones.saturationPct >= P.darkSaturationFrom && darkRise >= P.darkSaturationRise) {
    out.push(
      `saturation rose in the dark tones: ${before.darkTones.saturationPct} % → ${after.darkTones.saturationPct} % on ${after.darkTones.sharePct} % of the frame ` +
        '(a deeper curve gives chroma back to dark water and shade). A water or background mask with saturation −8 to −12; shaded skin: body_skin or face_skin −6 to −10.'
    );
  }
  if (after.clipping.channelPct > CHECKS.channelClipPct && after.clipping.channelPct - before.clipping.channelPct >= P.clipRise) {
    out.push(
      `${after.clipping.channel ?? 'channel'} clipping grew from ${before.clipping.channelPct} % to ${after.clipping.channelPct} % of the frame: the edit pushed a color past its ceiling. Highlights, or less saturation on that color.`
    );
  }
  return out;
}

/** The same named region before and after: saturation that crept up on water or skin. */
export function regionPairChecks(name: string | undefined, before: ImageStats, after: ImageStats): string[] {
  if (name === undefined) return [];
  const kind = regionKind(name);
  const rise = after.meanHue.saturationPct - before.meanHue.saturationPct;
  if (kind === 'sea' && rise > CHECKS.pair.seaRise) {
    return [`the water is ${rise} points more saturated than before (${before.meanHue.saturationPct} % → ${after.meanHue.saturationPct} %; the limit is ${CHECKS.pair.seaRise}): a water mask with saturation −8 to −12.`];
  }
  if (kind === 'skin' && rise > CHECKS.pair.skinRise) {
    return [`the skin is ${rise} points more saturated than before (${before.meanHue.saturationPct} % → ${after.meanHue.saturationPct} %): a body_skin or face_skin mask with saturation −6 to −10.`];
  }
  return [];
}
