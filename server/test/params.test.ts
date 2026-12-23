import { describe, expect, it } from 'vitest';
import { PARAMS } from '../src/params/definitions.js';
import {
  applyDeltas,
  findParam,
  formatValue,
  groupOf,
  keysOfGroups,
  parseGroups,
  rangeOf,
  resolveDeltas,
  resolveParam,
  resolveSettings,
  sameValue,
  suggest,
  summarize
} from '../src/params/params.js';
import { RANGE_TABLE } from '../src/params/ranges.generated.js';
import { EditSession } from '../src/session.js';

describe('develop settings table', () => {
  it('has unique keys and a range for every slider', () => {
    const keys = PARAMS.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const def of PARAMS.filter((p) => p.type === 'number')) {
      const range = rangeOf(def);
      expect(range, def.key).toBeDefined();
      expect(range!.min, def.key).toBeLessThan(range!.max);
    }
    expect(['provisional', 'lightroom']).toContain(RANGE_TABLE.source);
  });

  it('finds a setting by key, slider name, label or alias', () => {
    expect(resolveParam('Exposure2012').key).toBe('Exposure2012');
    expect(resolveParam('Exposure').key).toBe('Exposure2012');
    expect(resolveParam('exposure').key).toBe('Exposure2012');
    expect(resolveParam('Temp').key).toBe('Temperature');
    expect(resolveParam('Orange saturation').key).toBe('SaturationAdjustmentOrange');
    expect(resolveParam('orange sat').key).toBe('SaturationAdjustmentOrange');
    expect(resolveParam('Saturation').key).toBe('Saturation');
    expect(resolveParam('Highlight saturation').key).toBe('SplitToningHighlightSaturation');
    expect(resolveParam('calibration red hue').key).toBe('RedHue');
    expect(resolveParam('Vignette').key).toBe('PostCropVignetteAmount');
    expect(findParam('NoSuchThing')).toBeUndefined();
  });

  it('knows the Lightroom Classic 16 sliders: Glow, Upright projection, the wider temperature', () => {
    expect(resolveParam('Glow').key).toBe('Glow');
    expect(groupOf('Glow')).toBe('effects');
    expect(rangeOf(resolveParam('Glow'))).toMatchObject({ min: 0, max: 100 });
    expect(rangeOf(resolveParam('GlowStyle'))).toMatchObject({ min: 0, max: 4 });
    expect(rangeOf(resolveParam('GlowWarmth'))).toMatchObject({ min: -100, max: 100 });
    expect(rangeOf(resolveParam('GlowDirection'))).toMatchObject({ min: -180, max: 180 });
    for (const key of ['GlowRange', 'GlowSpread', 'GlowDirectionalSoftness']) expect(rangeOf(resolveParam(key)), key).toMatchObject({ min: 0, max: 100 });
    expect(resolveParam('Projection').key).toBe('ReshapeAmount');
    expect(groupOf('ReshapeAmount')).toBe('transform');
    expect(rangeOf(resolveParam('Temperature'))!.min).toBe(1500);
    expect(keysOfGroups(['effects'])).toEqual(expect.arrayContaining(['Glow', 'GlowStyle', 'GrainAmount']));
  });

  it('suggests close names for an unknown setting', () => {
    expect(suggest('Exposur')[0]).toBe('Exposure2012');
    expect(() => resolveParam('Expozure')).toThrow(/Unknown Develop setting "Expozure".*Exposure2012/);
    expect(suggest('dehase')).toContain('Dehaze');
  });

  it('groups keys, known or not', () => {
    expect(groupOf('Contrast2012')).toBe('tone');
    expect(groupOf('BlueSaturation')).toBe('calibration');
    expect(groupOf('SomethingNew')).toBe('other');
    expect(parseGroups(['Tone', 'colorgrading'])).toEqual(['tone', 'colorGrading']);
    expect(() => parseGroups(['colours'])).toThrow(/Unknown settings group/);
    expect(keysOfGroups(['whiteBalance'])).toEqual(['WhiteBalance', 'Temperature', 'Tint']);
  });
});

describe('checking values', () => {
  it('clamps numbers to the slider limits and reports it', () => {
    const { settings, clamped } = resolveSettings({ Exposure: 7, Shadows: 20, 'Orange saturation': -150 });
    expect(settings).toEqual({ Exposure2012: 5, Shadows2012: 20, SaturationAdjustmentOrange: -100 });
    expect(clamped.map((c) => c.key)).toEqual(['Exposure2012', 'SaturationAdjustmentOrange']);
    expect(clamped[0]).toMatchObject({ requested: 7, used: 5, min: -5, max: 5 });
  });

  it('adds the Custom white balance for a hand-set temperature', () => {
    const { settings, added } = resolveSettings({ Temperature: 5200 });
    expect(settings).toEqual({ Temperature: 5200, WhiteBalance: 'Custom' });
    expect(added).toEqual(['WhiteBalance']);
    expect(resolveSettings({ Temp: 5200, WB: 'daylight' }).settings.WhiteBalance).toBe('Daylight');
  });

  it('refuses wrong types, duplicates, crop and masks', () => {
    expect(() => resolveSettings({ Exposure: 'bright' })).toThrow(/expects a number/);
    expect(() => resolveSettings({ Exposure: Number.NaN })).toThrow(/expects a number/);
    expect(() => resolveSettings({ WhiteBalance: 'Sunny' })).toThrow(/must be one of/);
    expect(() => resolveSettings({ Exposure: 1, Exposure2012: 2 })).toThrow(/same setting/);
    expect(() => resolveSettings({ CropLeft: 0.1 })).toThrow(/set_crop/);
    expect(() => resolveSettings({ MaskGroupBasedCorrections: 1 })).toThrow(/mask tools/);
  });

  it('checks curves', () => {
    expect(resolveSettings({ 'Point curve': [0, 10, 128, 140, 255, 245] }).settings.ToneCurvePV2012).toEqual([0, 10, 128, 140, 255, 245]);
    expect(resolveSettings({ ToneCurvePV2012: [[0, 0], [255, 255]] }).settings.ToneCurvePV2012).toEqual([0, 0, 255, 255]);
    expect(() => resolveSettings({ ToneCurvePV2012: [0, 0] })).toThrow(/at least 2 points/);
    expect(() => resolveSettings({ ToneCurvePV2012: [0, 0, 300, 255] })).toThrow(/0–255/);
    expect(() => resolveSettings({ ToneCurvePV2012: [100, 0, 50, 255] })).toThrow(/left to right/);
  });

  it('applies relative changes to the current values, then clamps', () => {
    const deltas = resolveDeltas({ Exposure: 0.3, Shadows: 30 });
    expect(deltas).toEqual({ Exposure2012: 0.3, Shadows2012: 30 });
    const out = applyDeltas({ Exposure2012: 0.1, Shadows2012: 85 }, deltas);
    expect(out.settings).toEqual({ Exposure2012: 0.4, Shadows2012: 100 });
    expect(out.clamped.map((c) => c.key)).toEqual(['Shadows2012']);
    expect(() => resolveDeltas({ WhiteBalance: 1 })).toThrow(/not a slider/);
    expect(() => applyDeltas({}, deltas)).toThrow(/no numeric value/);
    expect(applyDeltas({ Temperature: 5000 }, { Temperature: 300 }).settings).toEqual({ Temperature: 5300, WhiteBalance: 'Custom' });
  });
});

describe('texts', () => {
  it('formats values the way Lightroom shows them', () => {
    expect(formatValue('Exposure2012', 0.5)).toBe('+0.5');
    expect(formatValue('Exposure2012', -1.333)).toBe('-1.33');
    expect(formatValue('Shadows2012', 0)).toBe('0');
    expect(formatValue('Temperature', 5500)).toBe('5500');
    expect(formatValue('GrainAmount', 22)).toBe('22');
    expect(formatValue('WhiteBalance', 'Custom')).toBe('Custom');
    expect(formatValue('ToneCurvePV2012', [0, 0, 255, 255])).toBe('2 points');
    expect(formatValue('Exposure2012', undefined)).toBe('—');
  });

  it('summarizes a change for the history name', () => {
    expect(summarize({ Exposure2012: 0.5, Shadows2012: 20 })).toBe('Exposure +0.5, Shadows +20');
    expect(summarize({ Exposure2012: 0.5, Shadows2012: 20, Whites2012: 5, Blacks2012: -5 })).toBe(
      'Exposure +0.5, Shadows +20, Whites +5 (+1 more)'
    );
  });

  it('compares readback values with a slider-step tolerance', () => {
    expect(sameValue(0.3, 0.3000001)).toBe(true);
    expect(sameValue(0.3, 0.31)).toBe(false);
    expect(sameValue([0, 0, 255, 255], [0, 0, 255, 255])).toBe(true);
    expect(sameValue('Custom', 'Custom')).toBe(true);
    expect(sameValue(undefined, 0)).toBe(false);
  });
});

describe('edit session', () => {
  it('asks for one snapshot per photo, and again after 30 idle minutes', () => {
    let now = new Date(2026, 11, 4, 15, 32, 7).getTime();
    const session = new EditSession(30 * 60_000, () => now);
    expect(session.snapshotName()).toBe('Claude – before 2026-12-04 15:32:07');
    expect(session.pending([1, 2, 2])).toEqual([1, 2]);
    session.mark([1, 2]);
    expect(session.pending([1, 2, 3])).toEqual([3]);
    now += 29 * 60_000;
    session.mark([3]);
    now += 29 * 60_000;
    expect(session.pending([1, 3])).toEqual([]);
    now += 31 * 60_000;
    expect(session.pending([1, 3])).toEqual([1, 3]);
  });
});
