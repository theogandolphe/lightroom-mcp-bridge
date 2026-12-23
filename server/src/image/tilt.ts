/**
 * The tilt measure of the measured review (2026-12-07): the long straight lines of a render that run close to the
 * horizontal (a sea horizon, a quay, a roof line) and close to the vertical (walls, a tower, door frames), and how far
 * they are from level and plumb. It answers "was the horizon checked" with a number instead of a sentence.
 *
 * Method: Sobel edges on a reduced grey copy, a Hough vote per family within ±12°, then each candidate line is fitted
 * by least squares on the edge pixels that lie on it. A line counts by its coverage: the share of the frame's width
 * (height for a vertical) where an edge pixel sits on it, which a wave, a rope or a textured wall does not reach.
 *
 * What it cannot know: what the line is. A shoreline running away from the camera, a roof, a mast or a wall seen
 * from below are long straight lines too. So a tilt over the limit is never refused by itself: it asks for a reason.
 *
 * Two rules come from 149 delivered frames of a real series: a sea horizon covers 69 % of the width or more, while
 * ledges, sills and shorelines stop at 60 %; and in a frame with upright lines the level lines are walls in
 * perspective, so only the uprights are judged there.
 */
import sharp from 'sharp';

export const TILT = {
  /** Long edge of the grey copy the lines are searched on. */
  edge: 800,
  /** Lines are searched within this many degrees of level and of plumb. */
  maxAngle: 12,
  /** Hough step in degrees (the fit refines it). */
  step: 0.2,
  /** An edge pixel belongs to a family when its gradient points within this many degrees of the family's normal. */
  gradientCone: 25,
  /** Sobel magnitude (0–1020) under which a pixel is no edge, and the share of the strongest pixels kept. */
  edgeFloor: 40,
  edgeSharePct: 12,
  /** Candidates fitted per family. */
  candidates: 10,
  /** A pixel is on a line within this many pixels of it, when its gradient is within `squareCone` degrees of square to it. */
  onLinePx: 1.5,
  squareCone: 12,
  /** A run of covered positions survives gaps up to this many pixels. */
  gapPx: 6,
  /** Coverage from which a near-horizontal line is listed, and from which it is taken for a horizon. */
  horizontalCoverage: 0.3,
  horizonCoverage: 0.65,
  /** Coverage from which a near-vertical line counts; the lean needs this many of them within `agree` degrees. */
  verticalCoverage: 0.3,
  verticalLines: 2,
  agree: 0.75,
  /**
   * Limits in degrees, set on the same 149 delivered JPEGs:
   * the seven sea horizons there measure 0.01–0.22° and synthetic turns are read back within 0.1°; the uprights of
   * the village frames sit within 0.5°, a few hand-built walls at 0.6–1.0°. Change one only after running the measure
   * over those files again.
   */
  horizonLimit: 0.5,
  verticalLimit: 1.0
} as const;

export interface TiltLine {
  /** Degrees from level (horizontal family) or from plumb (vertical family); positive = clockwise on the picture. */
  angle: number;
  /** Share of the frame's width (height) where an edge pixel sits on the line. */
  coverage: number;
  /** The longest stretch of the line without a gap, as a share of the width (height). */
  run: number;
  /** Where the line crosses the middle of the frame: y as a share of the height (x of the width for a vertical). */
  at: number;
}

export interface TiltMeasure {
  width: number;
  height: number;
  /** The near-horizontal line with the widest coverage, when it reaches `horizonCoverage`. */
  horizon?: TiltLine;
  /** Other long near-horizontal lines, widest first. */
  horizontals: TiltLine[];
  /** Long near-vertical lines, left to right. */
  verticals: TiltLine[];
  /** Coverage-weighted median lean of the verticals, when at least `verticalLines` of them agree on it. */
  verticalLean?: number;
  /** What is over a limit, as sentences; empty when nothing is. */
  findings: string[];
  /** True when a finding is over a limit: the gate then asks panels.transform to answer the figure. */
  over: boolean;
}

interface Family {
  /** Edge pixel coordinates along the line's long axis (u) and across it (v). */
  u: Float32Array;
  v: Float32Array;
  /** Gradient of each edge pixel: its component along the line over the one across it, and which side is brighter. */
  ratio: Float32Array;
  positive: Uint8Array;
  count: number;
  /** Length of the frame along u and across it. */
  uLength: number;
  vLength: number;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const DEG = Math.PI / 180;

/** Sobel on a grey image; returns the edge pixels of the two families. */
function edges(grey: Uint8Array | Buffer, width: number, height: number): { horizontal: Family; vertical: Family } {
  const n = width * height;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const mag = new Float32Array(n);
  const histogram = new Uint32Array(1021);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const a = grey[i - width - 1] as number;
      const b = grey[i - width] as number;
      const c = grey[i - width + 1] as number;
      const d = grey[i - 1] as number;
      const f = grey[i + 1] as number;
      const g = grey[i + width - 1] as number;
      const h = grey[i + width] as number;
      const k = grey[i + width + 1] as number;
      const sx = c + 2 * f + k - a - 2 * d - g;
      const sy = g + 2 * h + k - a - 2 * b - c;
      const m = Math.min(1020, Math.hypot(sx, sy));
      gx[i] = sx;
      gy[i] = sy;
      mag[i] = m;
      histogram[Math.round(m)] = (histogram[Math.round(m)] as number) + 1;
    }
  }
  // Keep the strongest share of the pixels, never under the floor.
  let threshold = 1020;
  let seen = 0;
  const wanted = (n * TILT.edgeSharePct) / 100;
  while (threshold > TILT.edgeFloor && seen < wanted) {
    seen += histogram[threshold] as number;
    threshold -= 1;
  }
  const cone = Math.tan(TILT.gradientCone * DEG);
  const hu: number[] = [];
  const hv: number[] = [];
  const hr: number[] = [];
  const hp: number[] = [];
  const vu: number[] = [];
  const vv: number[] = [];
  const vr: number[] = [];
  const vp: number[] = [];
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const m = mag[i] as number;
      if (m < threshold) continue;
      const ax = Math.abs(gx[i] as number);
      const ay = Math.abs(gy[i] as number);
      // Thin the edge: keep the pixel only where it is the strongest across the line.
      if (ax <= ay * cone) {
        if (m >= (mag[i - width] as number) && m > (mag[i + width] as number)) {
          hu.push(x);
          hv.push(y);
          hr.push((gx[i] as number) / (gy[i] as number));
          hp.push((gy[i] as number) > 0 ? 1 : 0);
        }
      } else if (ay <= ax * cone) {
        if (m >= (mag[i - 1] as number) && m > (mag[i + 1] as number)) {
          vu.push(y);
          vv.push(x);
          vr.push((gy[i] as number) / (gx[i] as number));
          vp.push((gx[i] as number) > 0 ? 1 : 0);
        }
      }
    }
  }
  return {
    horizontal: { u: Float32Array.from(hu), v: Float32Array.from(hv), ratio: Float32Array.from(hr), positive: Uint8Array.from(hp), count: hu.length, uLength: width, vLength: height },
    vertical: { u: Float32Array.from(vu), v: Float32Array.from(vv), ratio: Float32Array.from(vr), positive: Uint8Array.from(vp), count: vu.length, uLength: height, vLength: width }
  };
}

interface Fitted {
  slope: number;
  /** v where the line crosses the middle of u. */
  mid: number;
  coverage: number;
  run: number;
}

/**
 * Least squares on the edge pixels within `onLinePx` of a line, three passes. Coverage counts only the pixels whose
 * gradient is square to the fitted line and of one polarity (the same side brighter all along): the edge of one thing,
 * which the scattered edges of waves, foliage or plaster are not. `run` is the longest stretch of it without a gap.
 */
function fit(family: Family, slope: number, mid: number): Fitted | undefined {
  const half = family.uLength / 2;
  let s = slope;
  let c = mid;
  for (let pass = 0; pass < 3; pass += 1) {
    const reach = pass === 0 ? TILT.onLinePx * 2 : TILT.onLinePx;
    let n = 0;
    let su = 0;
    let sv = 0;
    let suu = 0;
    let suv = 0;
    for (let i = 0; i < family.count; i += 1) {
      const u = (family.u[i] as number) - half;
      const v = family.v[i] as number;
      if (Math.abs(v - (c + s * u)) > reach) continue;
      n += 1;
      su += u;
      sv += v;
      suu += u * u;
      suv += u * v;
    }
    if (n < 20) return undefined;
    const denominator = n * suu - su * su;
    if (Math.abs(denominator) < 1e-6) return undefined;
    s = (n * suv - su * sv) / denominator;
    c = (sv - s * su) / n;
  }
  const square = Math.tan(TILT.squareCone * DEG);
  const covered = [new Uint8Array(family.uLength), new Uint8Array(family.uLength)];
  for (let i = 0; i < family.count; i += 1) {
    const u = (family.u[i] as number) - half;
    if (Math.abs((family.v[i] as number) - (c + s * u)) > TILT.onLinePx) continue;
    // A gradient square to the line has ratio = −slope.
    if (Math.abs((family.ratio[i] as number) + s) > square) continue;
    (covered[family.positive[i] as number] as Uint8Array)[family.u[i] as number] = 1;
  }
  let best: Fitted | undefined;
  for (const side of covered) {
    let count = 0;
    let run = 0;
    let longest = 0;
    let gap = 0;
    for (let i = 0; i < side.length; i += 1) {
      if (side[i] === 1) {
        count += 1;
        run += gap + 1;
        gap = 0;
        if (run > longest) longest = run;
      } else if (run > 0) {
        gap += 1;
        if (gap > TILT.gapPx) {
          run = 0;
          gap = 0;
        }
      }
    }
    const fitted = { slope: s, mid: c, coverage: count / family.uLength, run: longest / family.uLength };
    if (!best || fitted.coverage > best.coverage) best = fitted;
  }
  return best;
}

/** The long lines of one family: Hough candidates, each fitted, the weak and the duplicates dropped. */
function lines(family: Family, minCoverage: number): Fitted[] {
  if (family.count < 50) return [];
  const steps = Math.round((2 * TILT.maxAngle) / TILT.step) + 1;
  const half = family.uLength / 2;
  const pad = Math.ceil(Math.tan(TILT.maxAngle * DEG) * half) + 2;
  const bins = family.vLength + 2 * pad;
  const votes = new Uint32Array(steps * bins);
  const slopes = new Float32Array(steps);
  for (let a = 0; a < steps; a += 1) slopes[a] = Math.tan((-TILT.maxAngle + a * TILT.step) * DEG);
  for (let i = 0; i < family.count; i += 1) {
    const u = (family.u[i] as number) - half;
    const v = family.v[i] as number;
    for (let a = 0; a < steps; a += 1) {
      const bin = Math.round(v - (slopes[a] as number) * u) + pad;
      if (bin >= 0 && bin < bins) votes[a * bins + bin] = (votes[a * bins + bin] as number) + 1;
    }
  }
  const found: Fitted[] = [];
  const minVotes = Math.max(30, family.uLength * minCoverage * 0.5);
  for (let pick = 0; pick < TILT.candidates; pick += 1) {
    let best = 0;
    let at = -1;
    for (let i = 0; i < votes.length; i += 1) {
      if ((votes[i] as number) > best) {
        best = votes[i] as number;
        at = i;
      }
    }
    if (at < 0 || best < minVotes) break;
    const a = Math.floor(at / bins);
    const bin = at % bins;
    // Clear the neighbourhood of the peak: the same line seen at nearby angles and offsets.
    for (let da = -15; da <= 15; da += 1) {
      const row = a + da;
      if (row < 0 || row >= steps) continue;
      const reach = 4 + Math.ceil(Math.abs(Math.tan(da * TILT.step * DEG)) * half);
      for (let db = -reach; db <= reach; db += 1) {
        const column = bin + db;
        if (column >= 0 && column < bins) votes[row * bins + column] = 0;
      }
    }
    const line = fit(family, slopes[a] as number, bin - pad);
    if (!line || line.coverage < minCoverage) continue;
    if (Math.abs(Math.atan(line.slope) / DEG) > TILT.maxAngle) continue;
    if (found.some((other) => Math.abs(other.mid - line.mid) < 4 && Math.abs(other.slope - line.slope) < 0.01)) continue;
    found.push(line);
  }
  return found;
}

function weightedMedian(values: ReadonlyArray<{ value: number; weight: number }>): number {
  const sorted = [...values].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, entry) => sum + entry.weight, 0);
  let seen = 0;
  for (const entry of sorted) {
    seen += entry.weight;
    if (seen >= total / 2) return entry.value;
  }
  return sorted.at(-1)?.value ?? 0;
}

const signed = (angle: number): string => `${angle > 0 ? '+' : ''}${angle.toFixed(1)}°`;
const side = (angle: number): string => (angle > 0 ? 'clockwise' : 'counter-clockwise');

/** The tilt of the long lines of an image (JPEG or any format sharp reads). About 0.1 s for a 1000 px render. */
export async function measureTilt(input: Buffer): Promise<TiltMeasure> {
  const { data, info } = await sharp(input)
    .rotate()
    .resize({ width: TILT.edge, height: TILT.edge, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .greyscale()
    .blur(0.8)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const families = edges(data, width, height);

  // Horizontal family: u = x, v = y; a positive slope (y grows to the right) is a clockwise tilt on the picture.
  const horizontals: TiltLine[] = lines(families.horizontal, TILT.horizontalCoverage)
    .map((line) => ({ angle: round2(Math.atan(line.slope) / DEG), coverage: round2(line.coverage), run: round2(line.run), at: round2(line.mid / height) }))
    .sort((a, b) => b.coverage - a.coverage);
  // Vertical family: u = y, v = x; x growing downward means the top leans left, a counter-clockwise lean: negate.
  const verticals: TiltLine[] = lines(families.vertical, TILT.verticalCoverage)
    .map((line) => ({ angle: round2(-Math.atan(line.slope) / DEG), coverage: round2(line.coverage), run: round2(line.run), at: round2(line.mid / width) }))
    .sort((a, b) => a.at - b.at);

  const out: TiltMeasure = { width, height, horizontals, verticals, findings: [], over: false };
  const first = horizontals[0];
  if (first && first.coverage >= TILT.horizonCoverage) {
    out.horizon = first;
    out.horizontals = horizontals.slice(1);
  }
  if (verticals.length >= TILT.verticalLines) {
    const median = weightedMedian(verticals.map((line) => ({ value: line.angle, weight: line.coverage })));
    // A lean is what several uprights share; two lines that disagree are two things, not a tilt of the picture.
    if (verticals.filter((line) => Math.abs(line.angle - median) <= TILT.agree).length >= TILT.verticalLines) out.verticalLean = round2(median);
  }

  if (out.verticalLean !== undefined) {
    if (Math.abs(out.verticalLean) >= TILT.verticalLimit) {
      out.findings.push(
        `the upright lines lean ${signed(out.verticalLean)} from plumb (${side(out.verticalLean)}; limit ${TILT.verticalLimit}°): ` +
          'straighten the verticals (set_upright vertical, or the crop angle), or say what leans in the scene itself (a pole, a hand-built wall, a low viewpoint kept on purpose)'
      );
    }
  } else if (out.horizon && Math.abs(out.horizon.angle) >= TILT.horizonLimit) {
    // With uprights in the frame the level lines are walls and ledges in perspective: only the uprights are judged.
    out.findings.push(
      `the longest level line (${Math.round(out.horizon.coverage * 100)} % of the width, ${Math.round(out.horizon.at * 100)} % down the frame) ` +
        `is ${signed(out.horizon.angle)} off level (${side(out.horizon.angle)}; limit ${TILT.horizonLimit}°): ` +
        'if it is the horizon, straighten it (set_crop angle, or set_upright level); if it is a shore, a quay or a roof that runs away from the camera, say so'
    );
  }
  out.over = out.findings.length > 0;
  return out;
}

/** The measure in one line, for a tool's answer. */
export function tiltText(tilt: TiltMeasure): string {
  const parts: string[] = [];
  const pct = (line: TiltLine): string => `${Math.round(line.coverage * 100)} %`;
  if (tilt.horizon) {
    parts.push(
      `longest level line ${signed(tilt.horizon.angle)} over ${pct(tilt.horizon)} of the width, ${Math.round(tilt.horizon.at * 100)} % down` +
        (tilt.verticalLean !== undefined ? ' (not judged: with uprights in the frame, level lines are in perspective)' : '')
    );
  } else if (tilt.horizontals[0]) {
    parts.push(`no line long enough to be a horizon (the longest: ${signed(tilt.horizontals[0].angle)} over ${pct(tilt.horizontals[0])} of the width)`);
  } else {
    parts.push('no long level line');
  }
  if (tilt.verticalLean !== undefined) parts.push(`${tilt.verticals.length} upright lines, lean ${signed(tilt.verticalLean)}`);
  else if (tilt.verticals.length > 1) parts.push(`${tilt.verticals.length} upright lines that do not agree on a lean (${tilt.verticals.map((line) => signed(line.angle)).join(', ')})`);
  else if (tilt.verticals[0]) parts.push(`one upright line at ${signed(tilt.verticals[0].angle)} (not enough to judge the verticals)`);
  else parts.push('no long upright line');
  return `Tilt: ${parts.join('; ')}.`;
}
