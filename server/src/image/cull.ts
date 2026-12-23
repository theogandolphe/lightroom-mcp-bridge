/**
 * Culling: figures for one frame measured on Lightroom's stored preview (how sharp its sharpest area is, whether
 * anything is in focus, whether it is nearly black or mostly white, a fingerprint to find look-alikes), then the
 * grouping of a shoot into beats and moments with the frames of each moment ranked.
 *
 * The figures rank frames of one moment against each other (same light, same framing). Across moments they only
 * catch the clearly bad: what a picture says, a cut subject, closed eyes are for the eye, on the finalists.
 */
import sharp from 'sharp';

/** Every frame is measured at this long edge, whatever the size of its stored preview, so figures compare. */
export const CULL_EDGE = 1600;
/** A stored preview smaller than this cannot show focus: the frame is rendered instead, or reported. */
export const CULL_MIN_EDGE = 1200;
/** Side of the square tiles the sharpness is measured on, in pixels of the CULL_EDGE image. */
const TILE = 32;
/** The sharpest area: the mean of this share of the tiles (at least MIN_TILES), so a small subject counts. */
const PEAK_SHARE = 0.02;
const FOCUS_SHARE = 0.05;
const MIN_TILES = 4;
/** Focus is read on real edges only: tiles whose luminance standard deviation is at least this (noise is below). */
const EDGE_STD = 15;

/**
 * Limits of the cull. Set on 100 frames of one real shoot: their focus figure runs
 * 0.88–2.67 (median 1.75); the same frames defocused by about 4 px at full size give 0.36–0.99, by about 8 px
 * 0.13–0.35. Burst neighbours differ by 4–16 hash bits, different scenes by 19 or more.
 */
export const CULL = {
  /** Frames this close in time are one moment (a burst). */
  burstGapS: 3,
  /** Frames within this time that also look alike (alikeBits) are one moment too: the same pose shot again. */
  alikeGapS: 60,
  alikeBits: 14,
  /** A longer silence starts a new beat (another place, subject or light). */
  beatGapS: 120,
  /** Leaders of different moments this close are look-alikes: the set keeps one. */
  twinBits: 10,
  /** Below this focus figure nothing in the frame is sharp. */
  focusOut: 0.6,
  /** Below this one, look at 1:1 before keeping the frame. */
  focusDoubt: 0.85,
  /** Mean luminance under which a frame is a misfire (lens cap, flash that did not fire). */
  blackLuminance: 12,
  /** Share of pure white above which the frame is burnt out. */
  whitePct: 60,
  /** A frame under this share of its moment's sharpest frame is named "softer". */
  softerPct: 70
} as const;

export interface FrameMeasure {
  /** Size of the stored preview the figures come from. */
  width: number;
  height: number;
  /** Root mean square of the Laplacian in the sharpest 2 % of the frame: ranks the frames of one moment. */
  sharpness: number;
  /**
   * The Laplacian of the best 5 % of the edges against their own contrast: it does not depend on light or subject,
   * and falls when nothing is in focus. Absent when the frame has no edge at all (fog, a plain sky).
   */
  focus?: number;
  /** Mean luminance 0–255. */
  luminance: number;
  /** Pixels at or above 250 on every channel, in percent. */
  whitePct: number;
  /** Pixels at or below 8 on every channel, in percent. */
  blackPct: number;
  /** 64-bit difference hash of the frame (16 hex digits): near-identical frames differ by a few bits. */
  hash: string;
}

const round = (value: number, digits = 1): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

/** Difference hash: a 9 × 8 grey thumbnail, one bit per pair of horizontal neighbours. */
async function dHash(input: Buffer): Promise<string> {
  const { data } = await sharp(input).rotate().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer({ resolveWithObject: true });
  let hex = '';
  for (let y = 0; y < 8; y += 1) {
    let byte = 0;
    for (let x = 0; x < 8; x += 1) byte = (byte << 1) | ((data[y * 9 + x] as number) > (data[y * 9 + x + 1] as number) ? 1 : 0);
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** Number of different bits between two hashes (0 = same picture, 19 or more = different pictures). */
export function hashDistance(a: string, b: string): number {
  let distance = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    let x = parseInt(a[i] as string, 16) ^ parseInt(b[i] as string, 16);
    while (x) {
      distance += x & 1;
      x >>= 1;
    }
  }
  return distance;
}

const meanOfTop = (values: number[], share: number): number => {
  const top = [...values].sort((a, b) => b - a).slice(0, Math.max(MIN_TILES, Math.round(values.length * share)));
  return top.reduce((sum, v) => sum + v, 0) / Math.max(1, top.length);
};

export async function measureFrame(input: Buffer): Promise<FrameMeasure> {
  const meta = await sharp(input).metadata();
  const turned = (meta.orientation ?? 1) >= 5;
  const width = (turned ? meta.height : meta.width) ?? 0;
  const height = (turned ? meta.width : meta.height) ?? 0;

  const { data: rgb, info: small } = await sharp(input)
    .rotate()
    .resize({ width: 256, height: 256, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const n = small.width * small.height;
  let luma = 0;
  let white = 0;
  let black = 0;
  for (let i = 0; i < n; i += 1) {
    const r = rgb[i * small.channels] as number;
    const g = rgb[i * small.channels + 1] as number;
    const b = rgb[i * small.channels + 2] as number;
    luma += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (r >= 250 && g >= 250 && b >= 250) white += 1;
    if (r <= 8 && g <= 8 && b <= 8) black += 1;
  }

  const { data: grey, info } = await sharp(input)
    .rotate()
    .resize({ width: CULL_EDGE, height: CULL_EDGE, fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const energies: number[] = [];
  const ratios: number[] = [];
  for (let ty = 0; ty < Math.floor((H - 2) / TILE); ty += 1) {
    for (let tx = 0; tx < Math.floor((W - 2) / TILE); tx += 1) {
      let lap2 = 0;
      let sum = 0;
      let sum2 = 0;
      for (let y = 1 + ty * TILE; y < 1 + (ty + 1) * TILE; y += 1) {
        const row = y * W;
        for (let x = 1 + tx * TILE; x < 1 + (tx + 1) * TILE; x += 1) {
          const c = grey[row + x] as number;
          const l = 4 * c - (grey[row + x - 1] as number) - (grey[row + x + 1] as number) - (grey[row - W + x] as number) - (grey[row + W + x] as number);
          lap2 += l * l;
          sum += c;
          sum2 += c * c;
        }
      }
      const count = TILE * TILE;
      const mean = sum / count;
      const std = Math.sqrt(Math.max(0, sum2 / count - mean * mean));
      const energy = Math.sqrt(lap2 / count);
      energies.push(energy);
      if (std >= EDGE_STD) ratios.push(energy / std);
    }
  }

  return {
    width,
    height,
    sharpness: round(energies.length > 0 ? meanOfTop(energies, PEAK_SHARE) : 0),
    ...(ratios.length >= MIN_TILES ? { focus: round(meanOfTop(ratios, FOCUS_SHARE), 2) } : {}),
    luminance: round(luma / n),
    whitePct: round((white / n) * 100),
    blackPct: round((black / n) * 100),
    hash: await dHash(input)
  };
}

/** One frame of the shoot, with what Lightroom says about it and what was measured. */
export interface CullFrame {
  id: number;
  fileName?: string;
  /** Capture time, ISO 8601 (Lightroom gives fractions of a second). */
  captureTime?: string;
  rating?: number;
  flag?: string;
  measure?: FrameMeasure;
  /** Why there is no measure (no stored preview, a video). */
  error?: string;
}

export interface RankedFrame {
  id: number;
  sharpness: number;
  /** Sharpness against the sharpest frame of the moment, in percent. */
  relative: number;
  focus?: number;
}

export interface Moment {
  number: number;
  /** Every frame of the moment, in capture order. */
  ids: number[];
  /** The frames that passed the gates, sharpest first. */
  ranked: RankedFrame[];
  /** The frames to look at: the first of `ranked`. */
  finalists: number[];
  /** Passed the gates, not a finalist: the same moment, less sharp. */
  rest: number[];
}

export interface Beat {
  number: number;
  start?: string;
  end?: string;
  frames: number;
  moments: Moment[];
}

export interface CullResult {
  frames: number;
  beats: Beat[];
  /** Frames that fail a gate, with the reason. */
  out: Array<{ id: number; reason: string }>;
  /** Frames to look at 1:1 before keeping them. */
  doubts: Array<{ id: number; reason: string }>;
  /** Moments whose best frames are near-identical: the set keeps one of each group. */
  alike: number[][];
  /** Every finalist, in capture order. */
  finalists: number[];
}

/** Why a frame is out before anyone looks at it, or undefined. */
export function gate(frame: CullFrame): string | undefined {
  const m = frame.measure;
  if (!m) return frame.error ?? 'no preview';
  if (m.luminance < CULL.blackLuminance) return `nearly black (luminance ${m.luminance})`;
  if (m.whitePct > CULL.whitePct) return `burnt out (${m.whitePct} % pure white)`;
  if (m.focus !== undefined && m.focus < CULL.focusOut) return `nothing in focus (focus ${m.focus})`;
  return undefined;
}

const seconds = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms / 1000;
};

/**
 * Groups the frames of a shoot: a moment is a burst (frames within burstGapS of each other) or the same pose shot
 * again within a minute; a beat ends after a silence of beatGapS. Inside a moment the frames that pass the gates
 * are ranked by sharpness and the first `finalists` are the ones to look at.
 */
export function cullFrames(input: readonly CullFrame[], finalists = 2): CullResult {
  const timed = input
    .map((frame, index) => ({ frame, index, at: seconds(frame.captureTime) }))
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity) || a.index - b.index);

  const out: CullResult['out'] = [];
  const doubts: CullResult['doubts'] = [];
  const beats: Beat[] = [];
  let moment: Array<(typeof timed)[number]> = [];
  let beatMoments: Array<Array<(typeof timed)[number]>> = [];
  const groups: Array<Array<Array<(typeof timed)[number]>>> = [];

  let previous: (typeof timed)[number] | undefined;
  for (const entry of timed) {
    const gap = previous?.at !== undefined && entry.at !== undefined ? entry.at - previous.at : undefined;
    const alike =
      gap !== undefined && gap <= CULL.alikeGapS && previous?.frame.measure && entry.frame.measure
        ? hashDistance(previous.frame.measure.hash, entry.frame.measure.hash) <= CULL.alikeBits
        : false;
    const sameMoment = previous !== undefined && gap !== undefined && (gap <= CULL.burstGapS || alike);
    const sameBeat = previous !== undefined && gap !== undefined && gap <= CULL.beatGapS;
    if (!sameMoment && moment.length > 0) {
      beatMoments.push(moment);
      moment = [];
    }
    if (!sameBeat && beatMoments.length > 0) {
      groups.push(beatMoments);
      beatMoments = [];
    }
    moment.push(entry);
    previous = entry;
  }
  if (moment.length > 0) beatMoments.push(moment);
  if (beatMoments.length > 0) groups.push(beatMoments);

  let momentNumber = 0;
  const leaders: Array<{ moment: number; id: number; hash: string }> = [];
  const allFinalists: number[] = [];
  for (const [beatIndex, moments] of groups.entries()) {
    const beat: Beat = { number: beatIndex + 1, frames: 0, moments: [] };
    const first = moments[0]?.[0]?.frame.captureTime;
    const lastMoment = moments[moments.length - 1];
    const last = lastMoment?.[lastMoment.length - 1]?.frame.captureTime;
    if (first) beat.start = first;
    if (last) beat.end = last;
    for (const entries of moments) {
      momentNumber += 1;
      const passed: CullFrame[] = [];
      for (const { frame } of entries) {
        const reason = gate(frame);
        if (reason) out.push({ id: frame.id, reason });
        else passed.push(frame);
      }
      const best = Math.max(0, ...passed.map((f) => f.measure?.sharpness ?? 0));
      const ranked: RankedFrame[] = passed
        .map((f) => ({
          id: f.id,
          sharpness: f.measure?.sharpness ?? 0,
          relative: best > 0 ? Math.round(((f.measure?.sharpness ?? 0) / best) * 100) : 100,
          ...(f.measure?.focus === undefined ? {} : { focus: f.measure.focus })
        }))
        .sort((a, b) => b.sharpness - a.sharpness);
      const chosen = ranked.slice(0, finalists).map((r) => r.id);
      for (const r of ranked) {
        if (!chosen.includes(r.id)) continue;
        if (r.focus !== undefined && r.focus < CULL.focusDoubt) doubts.push({ id: r.id, reason: `focus ${r.focus}: look at 1:1 before keeping it` });
      }
      const leader = passed.find((f) => f.id === chosen[0]);
      if (leader?.measure) leaders.push({ moment: momentNumber, id: leader.id, hash: leader.measure.hash });
      // Finalists stay in capture order, so a sheet of them reads as the shoot went.
      const inOrder = entries.map((e) => e.frame.id).filter((id) => chosen.includes(id));
      allFinalists.push(...inOrder);
      beat.frames += entries.length;
      beat.moments.push({
        number: momentNumber,
        ids: entries.map((e) => e.frame.id),
        ranked,
        finalists: chosen,
        rest: ranked.slice(finalists).map((r) => r.id)
      });
    }
    beats.push(beat);
  }

  // Look-alikes across moments: the same subject from the same spot, shot minutes or hours apart.
  const parent = leaders.map((_, i) => i);
  const find = (i: number): number => {
    let root = i;
    while (parent[root] !== root) root = parent[root] as number;
    return root;
  };
  for (let i = 0; i < leaders.length; i += 1) {
    for (let j = i + 1; j < leaders.length; j += 1) {
      if (hashDistance((leaders[i] as { hash: string }).hash, (leaders[j] as { hash: string }).hash) <= CULL.twinBits) parent[find(j)] = find(i);
    }
  }
  const sets = new Map<number, number[]>();
  leaders.forEach((leader, i) => {
    const root = find(i);
    sets.set(root, [...(sets.get(root) ?? []), leader.id]);
  });

  return {
    frames: input.length,
    beats,
    out,
    doubts,
    alike: [...sets.values()].filter((ids) => ids.length > 1),
    finalists: allFinalists
  };
}

const clock = (iso: string | undefined): string => (iso ? iso.slice(5, 16).replace('T', ' ') : '?');

/** The cull as text: one line per moment, finalists first with their sharpness against the best of the moment. */
export function cullText(result: CullResult): string[] {
  const moments = result.beats.reduce((sum, beat) => sum + beat.moments.length, 0);
  const lines = [
    `${result.frames} frame(s) in ${result.beats.length} beat(s) and ${moments} moment(s) (a burst, or the same pose shot again); ` +
      `${result.finalists.length} finalist(s) to look at, ${result.out.length} out at the gates, ${result.doubts.length} to check at 1:1.`
  ];
  for (const beat of result.beats) {
    lines.push(`Beat ${beat.number}  ${clock(beat.start)}–${clock(beat.end).slice(6)}  (${beat.frames} frame(s))`);
    // Singles of a row share one line; a moment of several frames gets its own, with its number.
    let singles: string[] = [];
    const flush = (): void => {
      if (singles.length > 0) lines.push(`  singles: ${singles.join(' ')}`);
      singles = [];
    };
    for (const moment of beat.moments) {
      if (moment.ids.length === 1) {
        singles.push(moment.ranked.length === 1 ? `#${moment.ids[0]}` : `(#${moment.ids[0]} out)`);
        continue;
      }
      flush();
      const top = moment.ranked
        .slice(0, moment.finalists.length)
        .map((r, i) => `#${r.id}${i === 0 ? '' : ` ${r.relative} %`}`)
        .join(', ');
      const rest = moment.rest.length > 0 ? `; behind: ${moment.rest.map((id) => `#${id}`).join(' ')}` : '';
      const softer = moment.ranked.filter((r) => r.relative < CULL.softerPct).length;
      lines.push(
        `  moment ${moment.number}, ${moment.ids.length} frames: ` +
          (top === '' ? 'none passed the gates' : top) +
          rest +
          (softer > 0 ? ` (${softer} under ${CULL.softerPct} % of the sharpest)` : '')
      );
    }
    flush();
  }
  if (result.out.length > 0) lines.push(`Out at the gates: ${result.out.map((o) => `#${o.id} ${o.reason}`).join('; ')}.`);
  if (result.doubts.length > 0) lines.push(`Check at 1:1 (get_preview zoom): ${result.doubts.map((d) => `#${d.id} (${d.reason.split(':')[0]})`).join(', ')}.`);
  if (result.alike.length > 0) {
    lines.push(`Look-alikes across moments, keep one of each group: ${result.alike.map((ids) => ids.map((id) => `#${id}`).join(' = ')).join('; ')}.`);
  }
  return lines;
}
