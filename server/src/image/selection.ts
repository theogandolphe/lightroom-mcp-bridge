/**
 * A Photoshop selection drawn over a preview (ps_select). Photoshop's imaging.getSelection returns only the
 * selection's bounding box, scaled like the document: placeMask puts it back on the full frame, overlaySelection
 * tints the selected part red (the more selected, the redder), as Lightroom shows a mask.
 */
import sharp from 'sharp';

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PsSelectionMask {
  width: number;
  height: number;
  sourceBounds: Bounds;
  maskBase64: string;
}

/** The selection as a full-frame gray mask of outWidth × outHeight (one byte per pixel, 255 = selected). */
export async function placeMask(mask: PsSelectionMask, docWidth: number, docHeight: number, outWidth: number, outHeight: number): Promise<Buffer> {
  const out = Buffer.alloc(outWidth * outHeight);
  const raw = Buffer.from(mask.maskBase64, 'base64');
  if (mask.width <= 0 || mask.height <= 0 || raw.length < mask.width * mask.height) return out;
  const sx = outWidth / docWidth;
  const sy = outHeight / docHeight;
  const b = mask.sourceBounds;
  const left = Math.round(b.left * sx);
  const top = Math.round(b.top * sy);
  const width = Math.max(1, Math.round((b.right - b.left) * sx));
  const height = Math.max(1, Math.round((b.bottom - b.top) * sy));
  const piece = await sharp(raw.subarray(0, mask.width * mask.height), { raw: { width: mask.width, height: mask.height, channels: 1 } })
    .resize(width, height, { fit: 'fill' })
    .extractChannel(0)
    .raw()
    .toBuffer();
  for (let y = 0; y < height; y++) {
    const oy = top + y;
    if (oy < 0 || oy >= outHeight) continue;
    for (let x = 0; x < width; x++) {
      const ox = left + x;
      if (ox < 0 || ox >= outWidth) continue;
      out[oy * outWidth + ox] = piece[y * width + x] as number;
    }
  }
  return out;
}

/** Share of the frame selected (0–1; a half-selected pixel counts half). */
export function coverage(full: Buffer): number {
  if (full.length === 0) return 0;
  let sum = 0;
  for (const v of full) sum += v;
  return sum / (full.length * 255);
}

/** The selected area's bounding box as fractions of the frame (pixels selected at least half), or null. */
export function maskBox(full: Buffer, width: number, height: number): { x: number; y: number; w: number; h: number } | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((full[y * width + x] as number) >= 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  return { x: minX / width, y: minY / height, w: (maxX - minX + 1) / width, h: (maxY - minY + 1) / height };
}

/** The image with the selected part tinted red (half strength where fully selected). */
export async function overlaySelection(jpeg: Buffer, full: Buffer, width: number, height: number): Promise<Buffer> {
  const { data, info } = await sharp(jpeg).resize(width, height, { fit: 'fill' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const channels = info.channels;
  const out = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    const a = ((full[i] as number) / 255) * 0.55;
    const r = data[i * channels] as number;
    const g = data[i * channels + 1] as number;
    const b = data[i * channels + 2] as number;
    out[i * 3] = Math.round(r * (1 - a) + 255 * a);
    out[i * 3 + 1] = Math.round(g * (1 - a) + 30 * a);
    out[i * 3 + 2] = Math.round(b * (1 - a) + 60 * a);
  }
  return sharp(out, { raw: { width, height, channels: 3 } }).jpeg({ quality: 86 }).toBuffer();
}
