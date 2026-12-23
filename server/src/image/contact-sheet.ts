import sharp, { type OverlayOptions } from 'sharp';

const GAP = 8;
const MAX_SHEET_WIDTH = 1920;
const MAX_CELL = 480;
const BACKGROUND = { r: 30, g: 30, b: 30 };

export interface SheetItem {
  /** Number drawn on the thumbnail (1-based). */
  number: number;
  /** JPEG of the photo; undefined draws an empty cell with its number. */
  image: Buffer | undefined;
}

export interface SheetLayout {
  columns: number;
  rows: number;
  cell: number;
  width: number;
  height: number;
}

export interface ContactSheet extends SheetLayout {
  data: Buffer;
}

export function columnsFor(count: number): number {
  if (count <= 3) return Math.max(1, count);
  if (count <= 4) return 2;
  if (count <= 9) return 3;
  if (count <= 16) return 4;
  return 6;
}

export function layoutFor(count: number): SheetLayout {
  const columns = columnsFor(count);
  const rows = Math.ceil(Math.max(1, count) / columns);
  const cell = Math.min(MAX_CELL, Math.floor((MAX_SHEET_WIDTH - GAP * (columns + 1)) / columns));
  return {
    columns,
    rows,
    cell,
    width: columns * cell + GAP * (columns + 1),
    height: rows * cell + GAP * (rows + 1)
  };
}

/** Segments lit for each digit, in the order a b c d e f g (seven-segment display). */
const SEGMENTS: Record<string, string> = {
  '0': 'abcdef',
  '1': 'bc',
  '2': 'abdeg',
  '3': 'abcdg',
  '4': 'bcfg',
  '5': 'acdfg',
  '6': 'acdefg',
  '7': 'abc',
  '8': 'abcdefg',
  '9': 'abcdfg'
};

/** One digit drawn with rectangles, so the sheet needs no font. */
function digitSvg(digit: string, x: number, y: number, w: number, h: number, t: number): string {
  const half = h / 2;
  const rects: Record<string, [number, number, number, number]> = {
    a: [x, y, w, t],
    b: [x + w - t, y, t, half],
    c: [x + w - t, y + half, t, half],
    d: [x, y + h - t, w, t],
    e: [x, y + half, t, half],
    f: [x, y, t, half],
    g: [x, y + half - t / 2, w, t]
  };
  return (SEGMENTS[digit] ?? '')
    .split('')
    .map((segment) => {
      const [rx, ry, rw, rh] = rects[segment] as [number, number, number, number];
      return `<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="#fff"/>`;
    })
    .join('');
}

function badgeSvg(number: number, left: number, top: number): string {
  const digits = String(number).split('');
  const w = 12;
  const h = 20;
  const t = 3;
  const pad = 6;
  const spacing = 5;
  const boxW = pad * 2 + digits.length * w + (digits.length - 1) * spacing;
  const boxH = pad * 2 + h;
  let svg = `<rect x="${left}" y="${top}" width="${boxW}" height="${boxH}" rx="4" fill="#000" fill-opacity="0.75"/>`;
  digits.forEach((digit, index) => {
    svg += digitSvg(digit, left + pad + index * (w + spacing), top + pad, w, h, t);
  });
  return svg;
}

/** Composes numbered thumbnails into one JPEG grid. */
export async function buildContactSheet(items: SheetItem[]): Promise<ContactSheet> {
  const layout = layoutFor(items.length);
  const composites: OverlayOptions[] = [];
  let badges = '';

  for (const [index, item] of items.entries()) {
    const column = index % layout.columns;
    const row = Math.floor(index / layout.columns);
    const cellLeft = GAP + column * (layout.cell + GAP);
    const cellTop = GAP + row * (layout.cell + GAP);
    let left = cellLeft;
    let top = cellTop;
    if (item.image) {
      const { data, info } = await sharp(item.image)
        .rotate()
        .resize({ width: layout.cell, height: layout.cell, fit: 'inside' })
        .toBuffer({ resolveWithObject: true });
      left = cellLeft + Math.floor((layout.cell - info.width) / 2);
      top = cellTop + Math.floor((layout.cell - info.height) / 2);
      composites.push({ input: data, left, top });
    }
    badges += badgeSvg(item.number, left + 6, top + 6);
  }

  const overlay = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}">${badges}</svg>`
  );
  composites.push({ input: overlay, left: 0, top: 0 });

  const data = await sharp({
    create: { width: layout.width, height: layout.height, channels: 3, background: BACKGROUND }
  })
    .composite(composites)
    .jpeg({ quality: 82 })
    .toBuffer();
  return { ...layout, data };
}
