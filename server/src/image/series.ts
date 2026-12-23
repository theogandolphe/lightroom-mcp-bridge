import type { ImageStats } from './stats.js';

export interface SeriesRow {
  /** "#123  DSC01.ARW". */
  label: string;
  stats: ImageStats;
}

/** How far a photo may sit from the series median before it is named. */
export const SERIES_TOLERANCE = { luminance: 18, warmth: 4, saturation: 10 } as const;

function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

const signed = (value: number, digits = 0): string => `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;

/** Warmth used to compare photos: the near-neutral areas when there are enough, else the highlights. */
export function seriesWarmth(stats: ImageStats): number {
  return stats.neutrals && stats.neutrals.sharePct >= 5 ? stats.neutrals.warmth : stats.light.highlightsWarmth;
}

export interface SeriesReport {
  lines: string[];
  medians: { luminance: number; warmth: number; saturation: number };
  outliers: Array<{ label: string; reasons: string[] }>;
}

/** One line per photo, the series medians, and the photos that sit apart (brightness, warmth, saturation). */
export function seriesReport(rows: readonly SeriesRow[]): SeriesReport {
  const medians = {
    luminance: median(rows.map((r) => r.stats.luminance.mean)),
    warmth: median(rows.map((r) => seriesWarmth(r.stats))),
    saturation: median(rows.map((r) => r.stats.saturation.mean))
  };
  const lines: string[] = [];
  const outliers: SeriesReport['outliers'] = [];
  rows.forEach((row, index) => {
    const s = row.stats;
    const warmth = seriesWarmth(s);
    const reasons: string[] = [];
    const dl = s.luminance.mean - medians.luminance;
    const dw = warmth - medians.warmth;
    const ds = s.saturation.mean - medians.saturation;
    if (Math.abs(dl) > SERIES_TOLERANCE.luminance) reasons.push(`${dl > 0 ? 'brighter' : 'darker'} (${signed(dl)})`);
    if (Math.abs(dw) > SERIES_TOLERANCE.warmth) reasons.push(`${dw > 0 ? 'warmer' : 'cooler'} (${signed(dw, 1)})`);
    if (Math.abs(ds) > SERIES_TOLERANCE.saturation) reasons.push(`${ds > 0 ? 'more saturated' : 'less saturated'} (${signed(ds)})`);
    if (reasons.length > 0) outliers.push({ label: row.label, reasons });
    lines.push(
      `${index + 1}. ${row.label} — luminance ${s.luminance.mean} (5–95 %: ${s.luminance.p5}–${s.luminance.p95}), warmth ${signed(warmth, 1)}, ` +
        `saturation ${s.saturation.mean} %, white clipped ${s.clipping.highlightsPct} %` +
        (reasons.length > 0 ? `  ← ${reasons.join(', ')}` : '')
    );
  });
  return { lines, medians, outliers };
}
