/**
 * Zoom crops: rectangles cut from one full-size render, at 1:1 (one image pixel per photo pixel), to judge
 * sharpness, noise, halos, mask edges and dust that a 1600 px preview hides.
 */
import sharp from 'sharp';
import type { Region } from './stats.js';

/** A crop larger than this (long edge, pixels) is reduced to it, and its scale says so. */
export const ZOOM_MAX_EDGE = 1600;

export interface ZoomCrop {
  /** JPEG bytes. */
  data: Buffer;
  /** Pixel rectangle of the crop in the full-size render. */
  left: number;
  top: number;
  sourceWidth: number;
  sourceHeight: number;
  /** Size of the returned image. */
  width: number;
  height: number;
  /** Returned pixels per photo pixel: 1 = 1:1 (100 %), 0.5 = reduced to half. */
  scale: number;
}

/** Cuts each region (fractions of the image, origin top left) from the full-size render. */
export async function zoomCrops(full: Buffer, regions: Region[], maxEdge = ZOOM_MAX_EDGE): Promise<{ width: number; height: number; crops: ZoomCrop[] }> {
  const upright = await sharp(full).rotate().toBuffer({ resolveWithObject: true });
  const W = upright.info.width;
  const H = upright.info.height;
  const crops: ZoomCrop[] = [];
  for (const region of regions) {
    const left = Math.min(W - 1, Math.max(0, Math.round(region.x * W)));
    const top = Math.min(H - 1, Math.max(0, Math.round(region.y * H)));
    const sourceWidth = Math.max(1, Math.min(W - left, Math.round(region.w * W)));
    const sourceHeight = Math.max(1, Math.min(H - top, Math.round(region.h * H)));
    const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
    let pipeline = sharp(upright.data).extract({ left, top, width: sourceWidth, height: sourceHeight });
    if (scale < 1) pipeline = pipeline.resize({ width: Math.round(sourceWidth * scale), height: Math.round(sourceHeight * scale), fit: 'fill' });
    const out = await pipeline.jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer({ resolveWithObject: true });
    crops.push({ data: out.data, left, top, sourceWidth, sourceHeight, width: out.info.width, height: out.info.height, scale: Math.round(scale * 1000) / 1000 });
  }
  return { width: W, height: H, crops };
}
