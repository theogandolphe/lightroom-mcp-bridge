import sharp from 'sharp';

const GAP = 12;
const BACKGROUND = { r: 30, g: 30, b: 30 };

export interface Pair {
  data: Buffer;
  width: number;
  height: number;
}

/** Two images side by side (left = before, right = after), each fitted in a square of `edge` pixels, same height. */
export async function buildPair(left: Buffer, right: Buffer, edge: number): Promise<Pair> {
  const fit = async (input: Buffer): Promise<{ data: Buffer; width: number; height: number }> => {
    const { data, info } = await sharp(input).rotate().resize({ width: edge, height: edge, fit: 'inside' }).toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
  };
  const a = await fit(left);
  const b = await fit(right);
  const height = Math.max(a.height, b.height);
  const width = a.width + GAP + b.width;
  const data = await sharp({ create: { width, height, channels: 3, background: BACKGROUND } })
    .composite([
      { input: a.data, left: 0, top: Math.floor((height - a.height) / 2) },
      { input: b.data, left: a.width + GAP, top: Math.floor((height - b.height) / 2) }
    ])
    .jpeg({ quality: 86 })
    .toBuffer();
  return { data, width, height };
}
