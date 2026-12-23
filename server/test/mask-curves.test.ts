import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { checkCurve, parseMasks, type Raw, readPointColors } from '../src/masks/model.js';
import { maskWarnings } from '../src/tools/mask-edit.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';

type Sent = { items: Array<{ id: number; masks: Raw[] }>; historyName: string };

describe('local curves and point colors (captured on 15.6)', () => {
  it('reads the curves and the point color sample the user drew on #10011', () => {
    const [mask] = parseMasks(row(10011).maskTable);
    expect(mask?.curves).toEqual({
      main: [
        [0, 0],
        [64, 40],
        [192, 215],
        [255, 255]
      ],
      red: [
        [0, 0],
        [128, 150],
        [255, 255]
      ]
    });
    expect(mask?.pointColors).toHaveLength(1);
    expect(mask?.pointColors[0]).toMatchObject({ number: 1, hue: 190.5, saturation: 43.6, luminance: 11.5, hueShift: 10, satShift: 0, lumShift: 0, range: 50 });
    expect(mask?.adjustments.curveRefineSaturation).toBe(100);
  });

  it('checks curves: sorted, rounded, ends added, limits refused', () => {
    expect(checkCurve('main', [[192, 210.4], [64, 50]])).toEqual([
      [0, 0],
      [64, 50],
      [192, 210],
      [255, 255]
    ]);
    expect(checkCurve('red', [[0, 20], [255, 240]])).toEqual([
      [0, 20],
      [255, 240]
    ]);
    expect(checkCurve('blue', [])).toEqual([
      [0, 0],
      [255, 255]
    ]);
    expect(() => checkCurve('main', [[300, 10]])).toThrow(/outside 0–255/);
    expect(() => checkCurve('main', [[64, 10], [64, 20]])).toThrow(/two points have the input 64/);
    const many = Array.from({ length: 15 }, (_, i) => [10 + i * 15, 10 + i * 15]);
    expect(() => checkCurve('main', many)).toThrow(/at most 16 points/);
  });

  it('warns on a strong midtone lift and a strong color curve', () => {
    const [mask] = parseMasks(row(10011).maskTable);
    if (!mask) throw new Error('fixture');
    const lift = maskWarnings(mask, {}, { main: [[0, 0], [128, 180], [255, 255]] });
    expect(lift[0]).toContain('lifts the midtones by 20 %');
    const cast = maskWarnings(mask, {}, { red: [[0, 0], [128, 170], [255, 255]] });
    expect(cast[0]).toContain('red curve moves the midtones by +16 %');
    expect(maskWarnings(mask, {}, mask.curves)).toEqual([]);
  });
});

describe('set_mask_adjustments with curves and point colors', () => {
  it('replaces only the channels given, and changes the asked sample', async () => {
    const fake = await startFake();
    const original = row(10011);
    const { writes } = serveMasks(fake, [row(10011)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_mask_adjustments', {
      ids: [10011],
      mask: 1,
      curve: { main: [[64, 50], [192, 210]], blue: [[128, 140]], red: [] },
      point_colors: [{ sample: 1, hue_shift: -30, range: 150 }]
    });
    expect(out.isError).toBe(false);
    const sent = writes[0] as unknown as Sent;
    const correction = sent.items[0]?.masks[0] as Raw;
    expect(correction.MainCurve).toEqual(['0,0', '64,50', '192,210', '255,255']);
    expect(correction.BlueCurve).toEqual(['0,0', '128,140', '255,255']);
    expect(correction).not.toHaveProperty('RedCurve');
    expect(correction).not.toHaveProperty('GreenCurve');
    const before = (original.maskTable[0] as Raw).LocalPointColors as string[];
    const after = correction.LocalPointColors as string[];
    expect(after[0]?.split(', ')[3]).toBe('-0.300000');
    expect(after[0]?.split(', ')[6]).toBe('1.000000');
    expect(after[0]?.split(', ').filter((_, i) => i !== 3 && i !== 6)).toEqual(before[0]?.split(', ').filter((_, i) => i !== 3 && i !== 6));
    expect(readPointColors(correction)[0]).toMatchObject({ hueShift: -30, range: 100 });
    // everything else of the correction is unchanged
    const { MainCurve: _m, BlueCurve: _b, LocalPointColors: _p, ...rest } = correction;
    const { MainCurve: _m0, RedCurve: _r0, LocalPointColors: _p0, ...rest0 } = original.maskTable[0] as Raw;
    expect(rest).toEqual(rest0);
    expect(sent.historyName).toBe('Claude – mask “Mask 1”: curve main 64→50, 192→210; red straight; blue 128→140, point color 1 hue shift -30, range 100');
    expect(out.text).toContain('Curve main 64→50, 192→210; blue 128→140. Point color 1 (hue 191°, sat 44, lum 12): hue shift -30, range 100');
    expect(out.text).toContain('point color 1 range 150 → 100');
    expect(out.text).not.toContain('differ from what was sent');
  });

  it('refuses a sample the mask does not have, and a curve point out of range, without writing', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10011)]);
    const client = await connectMcp(fake.home);
    const missing = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, point_colors: [{ sample: 2, hue_shift: 5 }] });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('no point color sample 2 (it has 1)');
    const empty = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, point_colors: [{ sample: 1 }] });
    expect(empty.text).toContain('give hue_shift, sat_shift, lum_shift or range');
    const range = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, curve: { main: [[128, 300]] } });
    expect(range.text).toContain('outside 0–255');
    const dry = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, curve: { main: [[128, 190]] }, dry_run: true });
    expect(dry.text).toContain('After: adjustments unchanged, curve main 128→190');
    expect(dry.text).toContain('lifts the midtones by 24 %');
    expect(writes).toEqual([]);
  });
});

describe('set_mask_adjustments add_point_colors', () => {
  it('adds samples built like a global swatch, inside the mask, read back in the mask line', async () => {
    const fake = await startFake();
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'p.jpg');
      writeFileSync(path, await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 97, g: 65, b: 84 } } }).jpeg().toBuffer());
      return { dir, previews: [{ id: 10011, path, fileName: 'DSC.ARW', source: 'render' }] };
    };
    const { writes } = serveMasks(fake, [row(10011)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_mask_adjustments', {
      ids: [10011],
      mask: 1,
      add_point_colors: [
        { at: { x: 0.5, y: 0.5 }, saturation: -100, range: 100 },
        { rgb: [60, 120, 200], hue_shift: 10 }
      ]
    });
    expect(out.isError).toBe(false);
    const correction = (writes[0] as unknown as Sent).items[0]?.masks[0] as Raw;
    const list = correction.LocalPointColors as string[];
    expect(list).toHaveLength(3);
    expect(list[0]).toBe(((row(10011).maskTable[0] as Raw).LocalPointColors as string[])[0]);
    const added = list[1]?.split(', ').map(Number) ?? [];
    expect(added).toHaveLength(19);
    // magenta picked on the preview: hue about 325°, saturation shift -100, range 100, hue window 0 / 0.33 / 0.67 / 1
    expect((added[0] ?? 0) * (180 / Math.PI)).toBeGreaterThan(315);
    expect(added.slice(3, 11)).toEqual([0, -1, 0, 1, 0, 0.33, 0.67, 1]);
    expect(readPointColors(correction).map((p) => [p.number, p.satShift, p.hueShift])).toEqual([
      [1, 0, 10],
      [2, -100, 0],
      [3, 0, 10]
    ]);
    expect((writes[0] as unknown as Sent).historyName).toContain('point color +2 (magenta, blue)');
    expect(out.text).toContain('New point color 1: picked at (0.5, 0.5)');
    expect(out.text).not.toContain('differ from what was sent');
  });

  it('refuses a picked color on several photos and more than 8 samples, without writing', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10011), row(10002)]);
    const client = await connectMcp(fake.home);
    const two = await callTool(client, 'set_mask_adjustments', { ids: [10011, 10002], mask: 1, add_point_colors: [{ at: { x: 0.5, y: 0.5 }, saturation: -10 }] });
    expect(two.text).toContain('belongs to one photo');
    const many = Array.from({ length: 8 }, () => ({ rgb: [200, 60, 60] as [number, number, number], saturation: -10 }));
    const tooMany = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, add_point_colors: many });
    expect(tooMany.text).toContain('would hold 9 point color samples');
    const noShift = await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, add_point_colors: [{ rgb: [200, 60, 60] }] });
    expect(noShift.text).toContain('at least one of hue_shift, saturation, luminance');
    expect(writes).toEqual([]);
  });
});

describe('create_mask, list_masks and copy_masks with curves', () => {
  it('creates a radial mask with a curve', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10011)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', {
      ids: [10011],
      kind: 'radial',
      center: { x: 0.4, y: 0.6 },
      size: { w: 0.3, h: 0.4 },
      set: { exposure: 0.2 },
      curve: { main: [[64, 56], [192, 200]] }
    });
    expect(out.isError).toBe(false);
    const sent = writes[0] as unknown as Sent;
    const created = sent.items[0]?.masks[1] as Raw;
    expect(created.MainCurve).toEqual(['0,0', '64,56', '192,200', '255,255']);
    expect(sent.historyName).toBe('Claude – radial mask “Radial gradient”: Exposure +0.20 EV, curve main 64→56, 192→200');
  });

  it('lists curves and samples in text and structured output', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_masks', { id: 10011 });
    expect(out.text).toContain('1. "Mask 1" — radial gradient centered');
    expect(out.text).toContain('Curve main 64→40, 192→215; red 128→150. Point color 1 (hue 191°, sat 44, lum 12): hue shift +10.');
    const masks = out.structured?.masks as Array<Record<string, unknown>>;
    expect(masks[0]?.curves).toEqual(parseMasks(row(10011).maskTable)[0]?.curves);
    expect(masks[0]?.pointColors).toEqual([expect.objectContaining({ number: 1, hueShift: 10 })]);
    expect(masks[0]?.pointColors).not.toEqual([expect.objectContaining({ values: expect.anything() })]);
  });

  it('copies curves and point colors with the mask', async () => {
    const fake = await startFake();
    const source = row(10011);
    const { writes } = serveMasks(fake, [row(10011), row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'copy_masks', { from: 10011, to: [10001] });
    expect(out.isError).toBe(false);
    const masks = (writes[0] as unknown as Sent).items[0]?.masks ?? [];
    const copied = masks[masks.length - 1] as Raw;
    const src = source.maskTable[0] as Raw;
    for (const key of ['MainCurve', 'RedCurve', 'LocalPointColors', 'LocalColorVariance', 'LocalCurveRefineSaturation']) {
      expect(copied[key]).toEqual(src[key]);
    }
  });
});
