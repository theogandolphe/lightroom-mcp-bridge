import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { buildSwatch, readSwatches, sourceFromRgb, swatchesText, swatchText } from '../src/params/point-color.js';
import { formatValue } from '../src/params/params.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings } from './settings-store.js';

describe('point color swatches', () => {
  it('builds the ranges Lightroom derives from a source color (values read on Lightroom 15.6)', () => {
    // LrDevelopController.addPointColorSwatch({SrcHue 3.54, SrcSat 0.39, SrcLum 0.72}) stored these ranges.
    const sky = buildSwatch({ hue: (3.54 * 180) / Math.PI, saturation: 39, luminance: 72 }, { satShift: -100 });
    expect(sky).toMatchObject({
      SrcHue: 3.54,
      SrcSat: 0.39,
      SrcLum: 0.72,
      SatScale: -1,
      HueShift: 0,
      LumScale: 0,
      RangeAmount: 0.5,
      HueRange: { LowerNone: 0, LowerFull: 0.33, UpperFull: 0.67, UpperNone: 1 },
      SatRange: { LowerNone: 0, LowerFull: 0.21, UpperFull: 0.57, UpperNone: 1 },
      LumRange: { LowerNone: 0.14, LowerFull: 0.69, UpperFull: 1, UpperNone: 1 }
    });
    // {SrcSat 0.2, SrcLum 0.2} → S 0 0.02 0.38 0.93, L 0 0.3 0.66 1; {0.9, 0.05} → S 0.17 0.72 1 1, L 0 0.07 0.43 0.98
    expect(buildSwatch({ hue: 57, saturation: 20, luminance: 20 })).toMatchObject({
      SatRange: { LowerNone: 0, LowerFull: 0.02, UpperFull: 0.38, UpperNone: 0.93 },
      LumRange: { LowerNone: 0, LowerFull: 0.3, UpperFull: 0.66, UpperNone: 1 }
    });
    expect(buildSwatch({ hue: 315, saturation: 90, luminance: 5 }, { range: 90 })).toMatchObject({
      RangeAmount: 0.9,
      SatRange: { LowerNone: 0.17, LowerFull: 0.72, UpperFull: 1, UpperNone: 1 },
      LumRange: { LowerNone: 0, LowerFull: 0.07, UpperFull: 0.43, UpperNone: 0.98 }
    });
  });

  it('reads a color off a preview in linear light, and describes swatches', () => {
    // The sky of the town photo: sRGB 194/223/242 → the source that desaturated it in Lightroom (hue 3.54 rad, sat 0.39, lum 0.72).
    const source = sourceFromRgb(194, 223, 242);
    expect(source.hue).toBeCloseTo(203.8, 0);
    expect(source.saturation).toBeGreaterThan(36);
    expect(source.saturation).toBeLessThan(42);
    expect(source.luminance).toBeGreaterThan(68);
    expect(source.luminance).toBeLessThan(74);
    const swatch = buildSwatch(source, { satShift: -40, lumShift: 10 });
    expect(swatchText(swatch)).toMatch(/^blue \(hue 204°, sat \d+, lum \d+\): saturation -40, luminance \+10, range 50$/);
    expect(swatchesText([])).toBe('none');
    expect(swatchesText({})).toBe('none');
    expect(formatValue('PointColors', [swatch])).toContain('1 swatch(es) — blue');
    expect(readSwatches([swatch, 'junk', {}])).toHaveLength(1);
  });
});

describe('set_point_color', () => {
  it('picks a color on the preview, adds to the existing swatches, replaces and clears', async () => {
    const fake = await startFake();
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'p.jpg');
      writeFileSync(path, await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 194, g: 223, b: 242 } } }).jpeg().toBuffer());
      return { dir, previews: [{ id: 7, path, fileName: 'DSC07.ARW', source: 'render' }] };
    };
    const store: Record<number, Record<string, unknown>> = { 7: { PointColors: [] }, 8: { PointColors: [] } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);

    const dry = await callTool(client, 'set_point_color', { ids: [7], colors: [{ at: { x: 0.5, y: 0.1 }, saturation: -40 }], dry_run: true });
    expect(dry.text).toContain('picked at (0.5, 0.1): R 19');
    expect(dry.text).toContain('→ blue (hue 20');
    expect(log.history).toHaveLength(0);

    const first = await callTool(client, 'set_point_color', { ids: [7], colors: [{ at: { x: 0.5, y: 0.1 }, saturation: -40 }] });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('1 point color swatch(es) added on 1 photo(s)');
    expect(readSwatches(store[7]?.PointColors)).toHaveLength(1);
    expect(log.history.at(-1)).toBe('Claude – point color blue');

    const second = await callTool(client, 'set_point_color', { ids: [7, 8], colors: [{ rgb: [220, 130, 60], luminance: 10, range: 30 }] });
    expect(second.isError).toBe(false);
    expect(readSwatches(store[7]?.PointColors)).toHaveLength(2);
    expect(readSwatches(store[8]?.PointColors)).toHaveLength(1);
    expect((readSwatches(store[8]?.PointColors)[0] as { RangeAmount: number }).RangeAmount).toBe(0.3);

    await callTool(client, 'set_point_color', { ids: [7], mode: 'replace', colors: [{ rgb: [220, 130, 60], hue_shift: -5 }] });
    expect(readSwatches(store[7]?.PointColors)).toHaveLength(1);
    const cleared = await callTool(client, 'set_point_color', { ids: [7], mode: 'clear' });
    expect(cleared.text).toContain('Point color swatches removed');
    expect(store[7]?.PointColors).toEqual([]);
  });

  it('refuses what cannot work', async () => {
    const fake = await startFake();
    withSettings(fake, { 7: {}, 8: {} });
    const client = await connectMcp(fake.home);
    const text = async (args: Record<string, unknown>): Promise<string> => (await callTool(client, 'set_point_color', args)).text;
    expect(await text({ ids: [7] })).toContain('Give at least one color');
    expect(await text({ ids: [7], colors: [{ rgb: [10, 20, 200] }] })).toContain('at least one of hue_shift, saturation, luminance');
    expect(await text({ ids: [7], colors: [{ saturation: -10 }] })).toContain('either "at"');
    expect(await text({ ids: [7, 8], colors: [{ at: { x: 0.5, y: 0.5 }, saturation: -10 }] })).toContain('belongs to one photo');
    expect(await text({ ids: [7], colors: [{ rgb: [128, 128, 130], saturation: -10 }] })).toContain('almost grey');
    expect(await text({ ids: [7], mode: 'clear', colors: [{ rgb: [10, 20, 200], saturation: 5 }] })).toContain('leave "colors" out');
    expect(fake.received.some((m) => m.name === 'apply_settings')).toBe(false);
  });
});
