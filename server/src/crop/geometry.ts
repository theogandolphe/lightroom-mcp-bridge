/**
 * Crop geometry, as measured on Lightroom Classic 15.6:
 *
 * - CropLeft/CropTop and CropRight/CropBottom are two opposite corners of the crop rectangle (its own
 *   top-left and bottom-right corners, after rotation), as fractions 0–1 of the image in the camera's
 *   frame, BEFORE the photo's orientation ("DA" = shot vertically) is applied.
 * - CropAngle turns the crop rectangle around its center, in degrees, positive = clockwise on screen.
 *   Lightroom's Angle slider (controller "straightenAngle") is the opposite: straightenAngle 10 → CropAngle −10.
 *
 * Everything here works in the DISPLAY frame (the photo as seen, orientation applied, uncropped), in
 * pixels, and converts to the camera frame only to read or write the settings.
 */
import { LrError } from '../lr/errors.js';

export type Orientation = 'AB' | 'BC' | 'CD' | 'DA';
export const ORIENTATIONS: readonly Orientation[] = ['AB', 'BC', 'CD', 'DA'];

/** The photo as seen: oriented pixel size (Lightroom's `dimensions`) and its orientation code. */
export interface Frame {
  width: number;
  height: number;
  orientation: Orientation;
}

/** A crop in the display frame: center and size in pixels, angle = CropAngle (degrees, + = clockwise). */
export interface CropRect {
  cx: number;
  cy: number;
  w: number;
  h: number;
  angle: number;
}

export interface CropSettings {
  CropLeft: number;
  CropTop: number;
  CropRight: number;
  CropBottom: number;
  CropAngle: number;
}

export type Point = readonly [number, number];

const DEG = Math.PI / 180;

export function rotate(x: number, y: number, degrees: number): [number, number] {
  const a = degrees * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return [x * cos - y * sin, x * sin + y * cos];
}

export function parseOrientation(value: unknown): Orientation {
  if (value === undefined || value === null || value === '') return 'AB';
  if (typeof value === 'string' && (ORIENTATIONS as readonly string[]).includes(value)) return value as Orientation;
  throw new LrError('INVALID_PARAMS', `This photo is mirrored (orientation ${String(value)}): set_crop does not handle mirrored photos.`);
}

/** Camera-frame fractions → display-frame fractions (checked on "AB" and "DA"; "BC" and "CD" follow). */
export function cameraToDisplay(o: Orientation, x: number, y: number): [number, number] {
  switch (o) {
    case 'AB':
      return [x, y];
    case 'DA':
      return [y, 1 - x];
    case 'BC':
      return [1 - y, x];
    case 'CD':
      return [1 - x, 1 - y];
  }
}

export function displayToCamera(o: Orientation, x: number, y: number): [number, number] {
  switch (o) {
    case 'AB':
      return [x, y];
    case 'DA':
      return [1 - y, x];
    case 'BC':
      return [y, 1 - x];
    case 'CD':
      return [1 - x, 1 - y];
  }
}

function quarterTurn(o: Orientation): boolean {
  return o === 'DA' || o === 'BC';
}

/** Pixel size of the image in the camera frame. */
export function cameraSize(frame: Frame): [number, number] {
  return quarterTurn(frame.orientation) ? [frame.height, frame.width] : [frame.width, frame.height];
}

function num(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** The current crop of a photo, from its settings (no crop = the whole image). */
export function rectFromSettings(settings: Record<string, unknown>, frame: Frame): CropRect {
  const [cw, ch] = cameraSize(frame);
  const left = num(settings.CropLeft, 0);
  const top = num(settings.CropTop, 0);
  const right = num(settings.CropRight, 1);
  const bottom = num(settings.CropBottom, 1);
  const angle = num(settings.CropAngle, 0);
  const [sx, sy] = [((left + right) / 2) * cw, ((top + bottom) / 2) * ch];
  const [dx, dy] = rotate((right - left) * cw, (bottom - top) * ch, -angle);
  const [ux, uy] = cameraToDisplay(frame.orientation, sx / cw, sy / ch);
  const [w, h] = quarterTurn(frame.orientation) ? [Math.abs(dy), Math.abs(dx)] : [Math.abs(dx), Math.abs(dy)];
  return { cx: ux * frame.width, cy: uy * frame.height, w, h, angle };
}

/** Settings for a crop rectangle given in the display frame. */
export function settingsFromRect(rect: CropRect, frame: Frame): CropSettings {
  const [cw, ch] = cameraSize(frame);
  const [ux, uy] = displayToCamera(frame.orientation, rect.cx / frame.width, rect.cy / frame.height);
  const [sx, sy] = [ux * cw, uy * ch];
  const [w, h] = quarterTurn(frame.orientation) ? [rect.h, rect.w] : [rect.w, rect.h];
  const [ax, ay] = rotate(-w / 2, -h / 2, rect.angle);
  const round = (v: number): number => Math.round(v * 1e6) / 1e6;
  return {
    CropLeft: round((sx + ax) / cw),
    CropTop: round((sy + ay) / ch),
    CropRight: round((sx - ax) / cw),
    CropBottom: round((sy - ay) / ch),
    CropAngle: Math.round(rect.angle * 1000) / 1000
  };
}

/** A point of the current preview (fractions 0–1 of the cropped photo) → display pixels. */
export function previewToDisplay(rect: CropRect, x: number, y: number): [number, number] {
  const [ox, oy] = rotate((x - 0.5) * rect.w, (y - 0.5) * rect.h, rect.angle);
  return [rect.cx + ox, rect.cy + oy];
}

/** Display pixels → position in a crop (fractions 0–1; outside the crop when < 0 or > 1). */
export function displayToCrop(rect: CropRect, p: Point): [number, number] {
  const [x, y] = rotate(p[0] - rect.cx, p[1] - rect.cy, -rect.angle);
  return [x / rect.w + 0.5, y / rect.h + 0.5];
}

/** A point of the image that must land at a given place in the crop, on one axis or both. */
export interface Target {
  point: Point;
  /** Wanted position in the crop, fraction 0–1 of its width (undefined = free). */
  x?: number;
  /** Wanted position in the crop, fraction 0–1 of its height (undefined = free). */
  y?: number;
}

const EPS = 1e-9;

/** Corners must stay inside the image: interval [lo, hi] for a free coordinate, or null. */
function freeInterval(
  frame: Frame,
  angle: number,
  halfW: number,
  halfH: number,
  fixed: number,
  freeAxis: 'x' | 'y'
): [number, number] | null {
  const a = angle * DEG;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  let lo = -Infinity;
  let hi = Infinity;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      // Corner in the rotated frame: (c'x + sx·halfW, c'y + sy·halfH); image frame = rotate(…, angle).
      // qx = (c'x + ox)·cos − (c'y + oy)·sin ; qy = (c'x + ox)·sin + (c'y + oy)·cos
      const ox = sx * halfW;
      const oy = sy * halfH;
      const rows: Array<[number, number, number]> =
        freeAxis === 'x'
          ? [
              [cos, ox * cos - (fixed + oy) * sin, frame.width],
              [sin, ox * sin + (fixed + oy) * cos, frame.height]
            ]
          : [
              [-sin, (fixed + ox) * cos - oy * sin, frame.width],
              [cos, (fixed + ox) * sin + oy * cos, frame.height]
            ];
      for (const [k, base, limit] of rows) {
        // 0 ≤ k·t + base ≤ limit
        if (Math.abs(k) < EPS) {
          if (base < -1e-6 || base > limit + 1e-6) return null;
          continue;
        }
        const t1 = (0 - base) / k;
        const t2 = (limit - base) / k;
        lo = Math.max(lo, Math.min(t1, t2));
        hi = Math.min(hi, Math.max(t1, t2));
      }
    }
  }
  return lo <= hi + 1e-6 ? [lo, Math.max(lo, hi)] : null;
}

function insideImage(frame: Frame, rect: CropRect): boolean {
  for (const sx of [-0.5, 0.5]) {
    for (const sy of [-0.5, 0.5]) {
      const [ox, oy] = rotate(sx * rect.w, sy * rect.h, rect.angle);
      const x = rect.cx + ox;
      const y = rect.cy + oy;
      if (x < -1e-6 || y < -1e-6 || x > frame.width + 1e-6 || y > frame.height + 1e-6) return false;
    }
  }
  return true;
}

interface AxisPlan {
  /** Rotated-frame coordinate of the crop center for a given half size, or null when free. */
  at: ((half: number) => number) | null;
}

function axisPlan(targets: Target[], axis: 'x' | 'y', angle: number): AxisPlan & { size?: number } {
  const items = targets
    .filter((t) => t[axis] !== undefined)
    .map((t) => ({ p: rotate(t.point[0], t.point[1], -angle)[axis === 'x' ? 0 : 1], g: t[axis] as number }));
  if (items.length === 0) return { at: null };
  const first = items[0] as { p: number; g: number };
  // center = p − (g − 0.5)·size  (size = full width or height along that axis)
  const plan: AxisPlan & { size?: number } = { at: (half) => first.p - (first.g - 0.5) * 2 * half };
  const second = items.find((it) => Math.abs(it.g - first.g) > 1e-6);
  if (second) plan.size = (first.p - second.p) / (first.g - second.g);
  return plan;
}

/**
 * Largest crop of ratio w/h, turned by `angle` (CropAngle), that puts every target at its wanted place
 * and stays inside the image; `scale` (0–1] shrinks it around the targets. Null when impossible.
 * With no target, the image center goes to the crop center.
 */
export function solveCrop(frame: Frame, ratio: number, angle: number, targetsIn: Target[], scale = 1): CropRect | null {
  const targets = targetsIn.length > 0 ? targetsIn : [{ point: [frame.width / 2, frame.height / 2] as Point, x: 0.5, y: 0.5 }];
  const px = axisPlan(targets, 'x', angle);
  const py = axisPlan(targets, 'y', angle);
  if (px.at === null && py.at === null) {
    return solveCrop(frame, ratio, angle, [...targets, { point: [frame.width / 2, frame.height / 2], x: 0.5, y: 0.5 }], scale);
  }

  const build = (h: number): CropRect | null => {
    const w = ratio * h;
    let cxr: number;
    let cyr: number;
    if (px.at && py.at) {
      cxr = px.at(w / 2);
      cyr = py.at(h / 2);
    } else if (px.at) {
      cxr = px.at(w / 2);
      const range = freeInterval(frame, angle, w / 2, h / 2, cxr, 'y');
      if (!range) return null;
      cyr = (range[0] + range[1]) / 2;
    } else {
      cyr = (py.at as (half: number) => number)(h / 2);
      const range = freeInterval(frame, angle, w / 2, h / 2, cyr, 'x');
      if (!range) return null;
      cxr = (range[0] + range[1]) / 2;
    }
    const [cx, cy] = rotate(cxr, cyr, angle);
    const rect = { cx, cy, w, h, angle };
    return insideImage(frame, rect) ? rect : null;
  };

  // A size fixed by two targets on one axis.
  const fixedH = py.size !== undefined ? py.size : px.size !== undefined ? px.size / ratio : undefined;
  if (fixedH !== undefined) {
    if (!(fixedH > 1)) return null;
    return build(fixedH);
  }
  // Feasible sizes form an interval [0, max]: binary search.
  let lo = 0;
  let hi = Math.max(frame.width, frame.height) * 2;
  if (!build(1)) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (build(mid)) lo = mid;
    else hi = mid;
  }
  const h = lo * Math.min(1, Math.max(0.05, scale));
  return build(h);
}

/** Composition guides: the lines of the rule of thirds and of the golden ratio (1/φ² ≈ 0.382). */
export const GOLDEN = 1 / ((1 + Math.sqrt(5)) / 2) ** 2;
export const GUIDE_LINES = {
  thirds: [1 / 3, 2 / 3],
  golden: [GOLDEN, 1 - GOLDEN]
} as const;
export type GuideFamily = keyof typeof GUIDE_LINES;

export interface GuidePoint {
  family: GuideFamily;
  x: number;
  y: number;
  name: string;
}

export function guidePoints(families: readonly GuideFamily[]): GuidePoint[] {
  const out: GuidePoint[] = [];
  for (const family of families) {
    const [a, b] = GUIDE_LINES[family];
    for (const [y, vName] of [
      [a, 'upper'],
      [b, 'lower']
    ] as const) {
      for (const [x, hName] of [
        [a, 'left'],
        [b, 'right']
      ] as const) {
        out.push({ family, x, y, name: `${family === 'thirds' ? 'thirds' : 'golden'} ${vName}-${hName}` });
      }
    }
  }
  return out;
}

/** Tilt of a line given by two display points, in degrees (+ = going down to the right). */
export function tiltOf(a: Point, b: Point): number {
  const [x1, y1, x2, y2] = a[0] <= b[0] ? [a[0], a[1], b[0], b[1]] : [b[0], b[1], a[0], a[1]];
  return Math.atan2(y2 - y1, x2 - x1) / DEG;
}
