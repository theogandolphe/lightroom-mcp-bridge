import sharp from 'sharp';
import { GUIDE_LINES } from '../crop/geometry.js';

export const GUIDE_KINDS = ['thirds', 'golden', 'grid'] as const;
export type GuideKind = (typeof GUIDE_KINDS)[number];

function line(x1: number, y1: number, x2: number, y2: number, style: string): string {
  return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" ${style}/>`;
}

/** SVG drawn over a preview: rule-of-thirds lines (white), golden-ratio lines (gold, dashed), 10 % grid with labels. */
export function guidesSvg(width: number, height: number, kinds: readonly GuideKind[]): string {
  const parts: string[] = [];
  const stroke = Math.max(1, Math.round(Math.max(width, height) / 900));
  if (kinds.includes('grid')) {
    const font = Math.max(10, Math.round(Math.max(width, height) / 70));
    for (let i = 1; i < 10; i++) {
      const x = (width * i) / 10;
      const y = (height * i) / 10;
      const style = `stroke="white" stroke-opacity="0.35" stroke-width="${stroke}"`;
      parts.push(line(x, 0, x, height, style), line(0, y, width, y, style));
      const label = `0.${i}`;
      const text = `font-family="Arial" font-size="${font}" fill="white" stroke="black" stroke-width="${Math.max(1, font / 8)}" paint-order="stroke"`;
      parts.push(`<text x="${(x + 3).toFixed(1)}" y="${font + 2}" ${text}>${label}</text>`);
      parts.push(`<text x="3" y="${(y - 3).toFixed(1)}" ${text}>${label}</text>`);
    }
  }
  const draw = (fractions: readonly number[], style: string): void => {
    for (const f of fractions) {
      parts.push(line(width * f, 0, width * f, height, style), line(0, height * f, width, height * f, style));
    }
  };
  if (kinds.includes('golden')) {
    draw(GUIDE_LINES.golden, `stroke="black" stroke-opacity="0.5" stroke-width="${stroke * 3}"`);
    draw(GUIDE_LINES.golden, `stroke="#FFC400" stroke-width="${stroke * 2}" stroke-dasharray="${stroke * 10},${stroke * 6}"`);
  }
  if (kinds.includes('thirds')) {
    draw(GUIDE_LINES.thirds, `stroke="black" stroke-opacity="0.5" stroke-width="${stroke * 3}"`);
    draw(GUIDE_LINES.thirds, `stroke="white" stroke-width="${stroke * 2}"`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join('')}</svg>`;
}

/** The JPEG with SVG overlays (same size as the image) drawn over it, in one encode. */
export async function drawOverlays(jpeg: Buffer, svgs: readonly string[]): Promise<Buffer> {
  if (svgs.length === 0) return jpeg;
  return sharp(jpeg)
    .composite(svgs.map((svg) => ({ input: Buffer.from(svg), top: 0, left: 0 })))
    .jpeg({ quality: 85 })
    .toBuffer();
}

/** The JPEG with the guides drawn over it. */
export async function drawGuides(jpeg: Buffer, width: number, height: number, kinds: readonly GuideKind[]): Promise<Buffer> {
  if (kinds.length === 0) return jpeg;
  return drawOverlays(jpeg, [guidesSvg(width, height, kinds)]);
}

export const GUIDES_LEGEND =
  'Guides: white lines = rule of thirds, gold dashed lines = golden ratio (0.382 / 0.618), thin grid = tenths of the width and height (labels 0.1–0.9) to read positions for set_crop.';
