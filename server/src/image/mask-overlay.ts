/**
 * Mask outlines drawn over a preview (get_preview with masks): linear gradients as Lightroom shows them (solid line =
 * full effect, dotted = middle, dashed = no effect), radial gradients as their ellipse, AI masks as their pin, brush
 * strokes as their path at their width (erasers dashed).
 * Positions are preview fractions (src/masks/geometry.ts), so they follow the crop.
 */
import type { Ellipse, Linear, Point } from '../masks/geometry.js';

export interface OverlayComponent {
  kind: string;
  inverted: boolean;
  linear?: Linear;
  radial?: Ellipse & { feather: number };
  pin?: Point;
  strokes?: Array<{ points: Point[]; size: number; erase: boolean }>;
}

export interface OverlayMask {
  number: number;
  name: string;
  components: OverlayComponent[];
}

const COLORS = ['#00E5FF', '#FF4081', '#76FF03', '#FFEA00', '#E040FB', '#FF9100', '#40C4FF', '#FFFFFF'];

export function maskColor(number: number): string {
  return COLORS[(number - 1) % COLORS.length] as string;
}

const n = (v: number): string => v.toFixed(1);

function label(x: number, y: number, text: string, color: string, font: number): string {
  return (
    `<text x="${n(x)}" y="${n(y)}" font-family="Arial" font-weight="bold" font-size="${font}" fill="${color}" ` +
    `stroke="black" stroke-width="${Math.max(1, font / 6).toFixed(1)}" paint-order="stroke">${text}</text>`
  );
}

/** A line through `p` along the unit vector `u`, long enough to cross the whole image (the SVG clips it). */
function longLine(p: [number, number], u: [number, number], reach: number, style: string): string {
  return `<line x1="${n(p[0] - u[0] * reach)}" y1="${n(p[1] - u[1] * reach)}" x2="${n(p[0] + u[0] * reach)}" y2="${n(p[1] + u[1] * reach)}" ${style}/>`;
}

/** Draws each element twice: a dark halo, then the color, so it reads on bright and dark areas. */
function haloed(draw: (style: string) => string, color: string, stroke: number, extra = ''): string {
  return draw(`stroke="black" stroke-opacity="0.55" stroke-width="${stroke * 3}" fill="none" ${extra}`) + draw(`stroke="${color}" stroke-width="${stroke * 1.5}" fill="none" ${extra}`);
}

export function masksSvg(width: number, height: number, masks: readonly OverlayMask[]): string {
  const parts: string[] = [];
  const stroke = Math.max(1, Math.round(Math.max(width, height) / 900));
  const font = Math.max(12, Math.round(Math.max(width, height) / 55));
  const reach = (width + height) * 2;
  for (const mask of masks) {
    const color = maskColor(mask.number);
    for (const c of mask.components) {
      if (c.linear) {
        const f: [number, number] = [c.linear.from[0] * width, c.linear.from[1] * height];
        const z: [number, number] = [c.linear.to[0] * width, c.linear.to[1] * height];
        const dx = z[0] - f[0];
        const dy = z[1] - f[1];
        const length = Math.hypot(dx, dy);
        if (length < 1e-6) continue;
        const u: [number, number] = [-dy / length, dx / length];
        const m: [number, number] = [(f[0] + z[0]) / 2, (f[1] + z[1]) / 2];
        parts.push(haloed((s) => longLine(f, u, reach, s), color, stroke));
        parts.push(haloed((s) => longLine(m, u, reach, s), color, stroke, `stroke-dasharray="${stroke * 2},${stroke * 5}"`));
        parts.push(haloed((s) => longLine(z, u, reach, s), color, stroke, `stroke-dasharray="${stroke * 10},${stroke * 6}"`));
        parts.push(haloed((s) => `<line x1="${n(f[0])}" y1="${n(f[1])}" x2="${n(z[0])}" y2="${n(z[1])}" ${s}/>`, color, stroke));
        // arrow head at the "no effect" end
        const back: [number, number] = [-dx / length, -dy / length];
        const size = font * 0.7;
        const a1: [number, number] = [z[0] + (back[0] + u[0] * 0.5) * size, z[1] + (back[1] + u[1] * 0.5) * size];
        const a2: [number, number] = [z[0] + (back[0] - u[0] * 0.5) * size, z[1] + (back[1] - u[1] * 0.5) * size];
        parts.push(haloed((s) => `<polyline points="${n(a1[0])},${n(a1[1])} ${n(z[0])},${n(z[1])} ${n(a2[0])},${n(a2[1])}" ${s}/>`, color, stroke));
        parts.push(label(m[0] + font * 0.4, m[1] - font * 0.4, String(mask.number), color, font));
      } else if (c.radial) {
        const e = c.radial;
        const cx = e.center[0] * width;
        const cy = e.center[1] * height;
        const rx = (e.width * width) / 2;
        const ry = (e.height * height) / 2;
        const ellipse = (s: string): string =>
          `<ellipse cx="${n(cx)}" cy="${n(cy)}" rx="${n(rx)}" ry="${n(ry)}" transform="rotate(${e.angle.toFixed(2)} ${n(cx)} ${n(cy)})" ${s}/>`;
        parts.push(haloed(ellipse, color, stroke, c.inverted ? `stroke-dasharray="${stroke * 10},${stroke * 6}"` : ''));
        parts.push(haloed((s) => `<line x1="${n(cx - font / 2)}" y1="${n(cy)}" x2="${n(cx + font / 2)}" y2="${n(cy)}" ${s}/><line x1="${n(cx)}" y1="${n(cy - font / 2)}" x2="${n(cx)}" y2="${n(cy + font / 2)}" ${s}/>`, color, stroke));
        parts.push(label(cx + font * 0.4, cy - font * 0.4, `${mask.number}${c.inverted ? ' out' : ''}`, color, font));
      } else if (c.strokes && c.strokes.length > 0) {
        for (const s of c.strokes) {
          if (s.points.length === 0) continue;
          const pts = s.points.map((p) => `${n(p[0] * width)},${n(p[1] * height)}`);
          // A single dab still draws: a zero-length line with round caps is a dot.
          const line = pts.length === 1 ? `${pts[0]} ${pts[0]}` : pts.join(' ');
          const across = Math.max(stroke * 2, s.size * width);
          parts.push(
            `<polyline points="${line}" fill="none" stroke="${color}" stroke-opacity="0.35" stroke-width="${n(across)}" stroke-linecap="round" stroke-linejoin="round"/>`
          );
          parts.push(haloed((st) => `<polyline points="${line}" stroke-linecap="round" ${st}/>`, color, stroke, s.erase ? `stroke-dasharray="${stroke * 4},${stroke * 4}"` : ''));
        }
        const start = c.strokes.find((s) => !s.erase && s.points.length > 0)?.points[0];
        if (start) parts.push(label(start[0] * width + font * 0.5, start[1] * height - font * 0.5, `${mask.number} brush`, color, font));
      } else if (c.pin) {
        const x = c.pin[0] * width;
        const y = c.pin[1] * height;
        parts.push(`<circle cx="${n(x)}" cy="${n(y)}" r="${n(font * 0.35)}" fill="${color}" stroke="black" stroke-width="${stroke * 1.5}"/>`);
        parts.push(label(x + font * 0.5, y + font * 0.35, `${mask.number} ${c.kind}`, color, font));
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join('')}</svg>`;
}

/** One text line per mask drawn, with its color, and what the line styles mean. */
export function masksLegend(masks: readonly OverlayMask[]): string {
  const drawn = masks.filter((m) => m.components.some((c) => c.linear || c.radial || c.pin || (c.strokes?.length ?? 0) > 0));
  if (drawn.length === 0) return 'Mask outlines: no gradient, brush stroke or AI pin to draw on this photo.';
  const names = drawn.map((m) => `${m.number} "${m.name}" (${COLOR_NAMES[maskColor(m.number)] ?? 'colored'})`).join(', ');
  return (
    `Mask outlines: ${names}. Linear: solid line = full effect, dotted = middle, dashed with the arrow = no effect. ` +
    'Radial: the ellipse (dashed and "out" when the effect is outside). Brush: each stroke as a band of its width (eraser strokes dashed). ' +
    'AI masks: a dot at their pin (the mask itself covers the detected area).'
  );
}

const COLOR_NAMES: Record<string, string> = {
  '#00E5FF': 'cyan',
  '#FF4081': 'pink',
  '#76FF03': 'green',
  '#FFEA00': 'yellow',
  '#E040FB': 'purple',
  '#FF9100': 'orange',
  '#40C4FF': 'light blue',
  '#FFFFFF': 'white'
};
