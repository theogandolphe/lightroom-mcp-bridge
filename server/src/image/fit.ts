import sharp from 'sharp';

/**
 * Largest image payload sent to the Claude app: a tool result is limited to about 1 MB,
 * and base64 adds one third. 660 000 bytes → about 880 KB of base64.
 */
export const MAX_IMAGE_BYTES = 660_000;

// The standard encoder: mozjpeg gives files 15 % smaller but takes five times as long (125 ms against 20 ms for a 1600 px preview).
const QUALITIES = [85, 76, 66, 55];
const MIN_EDGE = 256;

export interface FittedImage {
  data: Buffer;
  width: number;
  height: number;
  mimeType: 'image/jpeg';
  /** True when the image had to be re-encoded or shrunk to fit. */
  reencoded: boolean;
}

export interface FitOptions {
  maxBytes?: number;
  /** Longest edge allowed, in pixels. */
  maxEdge?: number;
}

/** Returns a JPEG that fits in `maxBytes`: as is when possible, else lower quality, then smaller size. */
export async function fitJpeg(input: Buffer, options: FitOptions = {}): Promise<FittedImage> {
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const meta = await sharp(input).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (width === 0 || height === 0) throw new Error('Unreadable image (no dimensions).');

  let edge = Math.max(width, height);
  const needsResize = options.maxEdge !== undefined && edge > options.maxEdge;
  if (meta.format === 'jpeg' && !needsResize && input.length <= maxBytes) {
    return { data: input, width, height, mimeType: 'image/jpeg', reencoded: false };
  }
  if (needsResize) edge = options.maxEdge as number;

  for (;;) {
    for (const quality of QUALITIES) {
      const { data, info } = await sharp(input)
        .rotate()
        .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality })
        .toBuffer({ resolveWithObject: true });
      if (data.length <= maxBytes || (edge <= MIN_EDGE && quality === QUALITIES.at(-1))) {
        return { data, width: info.width, height: info.height, mimeType: 'image/jpeg', reencoded: true };
      }
    }
    edge = Math.max(MIN_EDGE, Math.round(edge * 0.8));
  }
}
