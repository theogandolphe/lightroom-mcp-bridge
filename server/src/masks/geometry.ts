/**
 * Mask positions ↔ preview positions.
 *
 * Lightroom stores mask positions as fractions of the UNCROPPED photo in the CAMERA frame (before orientation),
 * like the crop. A radial gradient uses the crop's convention exactly: (Left, Top) and (Right, Bottom) are two
 * opposite corners of the ellipse's box turned by Angle (degrees, + = clockwise). Measured on 15.6.
 *
 * Tools take and show positions in the PREVIEW frame: fractions 0–1 of the photo as get_preview shows it
 * (cropped and straightened), so Claude can read them on a preview with the grid.
 */
import {
  cameraToDisplay,
  type CropRect,
  displayToCamera,
  displayToCrop,
  type Frame,
  type Orientation,
  ORIENTATIONS,
  previewToDisplay,
  rectFromSettings,
  settingsFromRect
} from '../crop/geometry.js';
import { LrError } from '../lr/errors.js';
import type { RadialSettings, Raw } from './model.js';

export type Point = [number, number];

/** What the plugin's mask_read returns about the frame. */
export interface FrameInfo {
  dimensions?: { width: number; height: number } | null;
  crop?: Record<string, unknown> | null;
}

export interface MaskFrame {
  frame: Frame;
  crop: CropRect;
}

export function maskFrame(info: FrameInfo): MaskFrame {
  const d = info.dimensions;
  if (!d || !(d.width > 0) || !(d.height > 0)) {
    throw new LrError('INTERNAL', 'Lightroom did not give the size of the photo: mask positions cannot be computed.');
  }
  const value = info.crop?.orientation;
  let orientation: Orientation = 'AB';
  if (value !== undefined && value !== null && value !== '') {
    if (typeof value !== 'string' || !(ORIENTATIONS as readonly string[]).includes(value)) {
      throw new LrError('INVALID_PARAMS', `This photo is mirrored (orientation ${String(value)}): mask positions are not handled on mirrored photos.`);
    }
    orientation = value as Orientation;
  }
  const frame: Frame = { width: d.width, height: d.height, orientation };
  return { frame, crop: rectFromSettings(info.crop ?? {}, frame) };
}

function round(value: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

/** Preview fractions → camera-frame fractions of the uncropped photo (what the table stores). */
export function previewToMask(mf: MaskFrame, p: Point): Point {
  const [dx, dy] = previewToDisplay(mf.crop, p[0], p[1]);
  const [cx, cy] = displayToCamera(mf.frame.orientation, dx / mf.frame.width, dy / mf.frame.height);
  return [round(cx), round(cy)];
}

/** Camera-frame fractions → preview fractions (outside 0–1 when the point is outside the crop). */
export function maskToPreview(mf: MaskFrame, p: Point): Point {
  const [ux, uy] = cameraToDisplay(mf.frame.orientation, p[0], p[1]);
  const [x, y] = displayToCrop(mf.crop, [ux * mf.frame.width, uy * mf.frame.height]);
  return [round(x, 4), round(y, 4)];
}

/** An ellipse as tools give it: center, size (fractions of the preview width / height), angle (+ = clockwise). */
export interface Ellipse {
  center: Point;
  width: number;
  height: number;
  angle: number;
}

export function ellipseToRadial(mf: MaskFrame, e: Ellipse): RadialSettings {
  const [cx, cy] = previewToDisplay(mf.crop, e.center[0], e.center[1]);
  const s = settingsFromRect({ cx, cy, w: e.width * mf.crop.w, h: e.height * mf.crop.h, angle: e.angle + mf.crop.angle }, mf.frame);
  return { Left: s.CropLeft, Top: s.CropTop, Right: s.CropRight, Bottom: s.CropBottom, Angle: s.CropAngle };
}

function normAngle(a: number): number {
  let x = ((a + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

export function radialToEllipse(mf: MaskFrame, r: Raw): Ellipse {
  const rect = rectFromSettings({ CropLeft: r.Left, CropTop: r.Top, CropRight: r.Right, CropBottom: r.Bottom, CropAngle: r.Angle }, mf.frame);
  const [x, y] = displayToCrop(mf.crop, [rect.cx, rect.cy]);
  return {
    center: [round(x, 4), round(y, 4)],
    width: round(rect.w / mf.crop.w, 4),
    height: round(rect.h / mf.crop.h, 4),
    angle: round(normAngle(rect.angle - mf.crop.angle), 2)
  };
}

/** A linear gradient as tools give it: full effect at `from`, none at `to` (preview fractions). */
export interface Linear {
  from: Point;
  to: Point;
}

export function linearToTable(mf: MaskFrame, l: Linear): { full: Point; zero: Point } {
  return { full: previewToMask(mf, l.from), zero: previewToMask(mf, l.to) };
}

export function linearFromTable(mf: MaskFrame, r: Raw): Linear {
  const n = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return { from: maskToPreview(mf, [n(r.FullX), n(r.FullY)]), to: maskToPreview(mf, [n(r.ZeroX), n(r.ZeroY)]) };
}

/** The pin of an AI component ("x y" in the camera frame) in preview fractions. */
export function pinOf(mf: MaskFrame, r: Raw): Point | undefined {
  if (typeof r.ReferencePoint !== 'string') return undefined;
  const [x, y] = r.ReferencePoint.trim().split(/\s+/).map(Number);
  if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return undefined;
  return maskToPreview(mf, [x, y]);
}

/** Camera-frame size in pixels (a photo turned a quarter is stored with width and height swapped). */
export function cameraSize(mf: MaskFrame): { width: number; height: number } {
  const turned = mf.frame.orientation === 'BC' || mf.frame.orientation === 'DA';
  return turned ? { width: mf.frame.height, height: mf.frame.width } : { width: mf.frame.width, height: mf.frame.height };
}

/** The long side of the photo in pixels: brush and spot radii are fractions of it. */
export function longSide(mf: MaskFrame): number {
  return Math.max(mf.frame.width, mf.frame.height);
}

/** A length given as a fraction of the preview width → a fraction of the photo's long side (brush and spot radii). */
export function previewLengthToRadius(mf: MaskFrame, length: number): number {
  return round((length * mf.crop.w) / longSide(mf), 6);
}

/** The inverse: a radius stored by Lightroom → a fraction of the preview width. */
export function radiusToPreviewLength(mf: MaskFrame, radius: number): number {
  return round((radius * longSide(mf)) / mf.crop.w, 4);
}

/** Most dabs one stroke may hold (a stroke across the photo with the smallest brush stays well below). */
export const MAX_DABS = 4000;

/**
 * The dabs of one brush stroke: the points given on the preview, converted to the camera frame, with a dab every
 * quarter of the radius in between (what Lightroom's own strokes look like). `radius` is a fraction of the long side.
 */
export function strokeDabs(mf: MaskFrame, points: readonly Point[], radius: number): Point[] {
  const cam = cameraSize(mf);
  const step = Math.max(1, (radius * longSide(mf)) / 4);
  const stored = points.map((p) => previewToMask(mf, p));
  const dabs: Point[] = [];
  stored.forEach((p, index) => {
    if (index === 0) {
      dabs.push(p);
      return;
    }
    const prev = stored[index - 1] as Point;
    const distance = Math.hypot((p[0] - prev[0]) * cam.width, (p[1] - prev[1]) * cam.height);
    const n = Math.max(1, Math.ceil(distance / step));
    for (let i = 1; i <= n; i += 1) {
      const t = i / n;
      dabs.push([round(prev[0] + (p[0] - prev[0]) * t), round(prev[1] + (p[1] - prev[1]) * t)]);
    }
  });
  if (dabs.length > MAX_DABS) {
    throw new LrError('INVALID_PARAMS', `A stroke this long with this brush size needs ${dabs.length} dabs (at most ${MAX_DABS}): use a larger size or split it.`);
  }
  return dabs;
}

/** Where a stored stroke runs on the preview: its first and last dab, and its size (fraction of the preview width). */
export function strokeOnPreview(mf: MaskFrame, paint: Raw): { from?: Point; to?: Point; size?: number; dabs: number } {
  const dabs = (Array.isArray(paint.Dabs) ? paint.Dabs : [])
    .filter((d): d is string => typeof d === 'string' && d.startsWith('d '))
    .map((d) => d.slice(2).trim().split(/\s+/).map(Number) as [number, number]);
  const first = dabs[0];
  const last = dabs[dabs.length - 1];
  return {
    from: first ? maskToPreview(mf, first) : undefined,
    to: last ? maskToPreview(mf, last) : undefined,
    size: typeof paint.Radius === 'number' ? round(radiusToPreviewLength(mf, paint.Radius) * 2, 4) : undefined,
    dabs: dabs.length
  };
}

/** The path of one brush stroke on the preview (at most `maxPoints` dabs, evenly picked) for the mask overlay. */
export function strokePath(mf: MaskFrame, paint: Raw, maxPoints = 80): { points: Point[]; size: number; erase: boolean } {
  const dabs = (Array.isArray(paint.Dabs) ? paint.Dabs : [])
    .filter((d): d is string => typeof d === 'string' && d.startsWith('d '))
    .map((d) => d.slice(2).trim().split(/\s+/).map(Number) as [number, number]);
  const step = Math.max(1, Math.ceil(dabs.length / maxPoints));
  const picked = dabs.filter((_, i) => i % step === 0 || i === dabs.length - 1);
  return {
    points: picked.map((d) => maskToPreview(mf, d)),
    size: typeof paint.Radius === 'number' ? radiusToPreviewLength(mf, paint.Radius) * 2 : 0,
    erase: paint.MaskValue === 0
  };
}
