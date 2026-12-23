import { describe, expect, it } from 'vitest';
import { checkWarmth } from '../src/params/guardrails.js';
import { buildPresetXmp, derivePresetXmp, presetFileName, readXmpAttributes, readXmpName } from '../src/params/xmp.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings, type Store } from './settings-store.js';

/** Shaped like Lightroom 15.6's user presets (e.g. "Travel 26 - 1 Warm Base.xmp"), shortened. */
const BASE_XMP = [
  '<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000 1.000000, 0000/00/00-00:00:00        ">',
  ' <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
  '  <rdf:Description rdf:about=""',
  '    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"',
  '   crs:PresetType="Normal"',
  '   crs:UUID="0123456789ABCDEF0123456789ABCDEF"',
  '   crs:Version="18.7"',
  '   crs:ProcessVersion="15.4"',
  '   crs:SplitToningHighlightSaturation="18"',
  '   crs:RedHue="+12"',
  '   crs:RedSaturation="+8"',
  '   crs:SaturationAdjustmentOrange="+12"',
  '   crs:HasSettings="True">',
  '   <crs:Name>',
  '    <rdf:Alt>',
  '     <rdf:li xml:lang="x-default">Travel 26 - 1 Warm Base</rdf:li>',
  '    </rdf:Alt>',
  '   </crs:Name>',
  '   <crs:Group>',
  '    <rdf:Alt>',
  '     <rdf:li xml:lang="x-default">Travel 2026 - Warm</rdf:li>',
  '    </rdf:Alt>',
  '   </crs:Group>',
  '   <crs:ToneCurvePV2012>',
  '    <rdf:Seq>',
  '     <rdf:li>0, 12</rdf:li>',
  '     <rdf:li>255, 255</rdf:li>',
  '    </rdf:Seq>',
  '   </crs:ToneCurvePV2012>',
  '   <crs:Look>',
  '    <rdf:Description',
  '     crs:Name="Adobe Color"',
  '     crs:UUID="B952C231111CD8E0ECCF14B86BAA7077"',
  '     crs:Stubbed="true">',
  '    <crs:Group>',
  '     <rdf:Alt>',
  '      <rdf:li xml:lang="x-default">Profiles</rdf:li>',
  '     </rdf:Alt>',
  '    </crs:Group>',
  '    </rdf:Description>',
  '   </crs:Look>',
  '  </rdf:Description>',
  ' </rdf:RDF>',
  '</x:xmpmeta>',
  ''
].join('\n');

const WARM = {
  SplitToningHighlightSaturation: 18,
  RedHue: 12,
  RedSaturation: 8,
  SaturationAdjustmentOrange: 12,
  ToneCurvePV2012: [0, 12, 255, 255],
  Look: { Name: 'Adobe Color', UUID: 'B952C231111CD8E0ECCF14B86BAA7077' }
};

describe('preset files', () => {
  it('derive: new name, group and UUID, values changed or added, the rest byte for byte', () => {
    const out = derivePresetXmp(BASE_XMP, {
      name: 'Travel 26 - 1 Warm Base v3',
      group: 'Claude',
      changes: { SplitToningHighlightSaturation: 10, RedHue: 5, RedSaturation: 0, HueAdjustmentGreen: -25 },
      uuid: 'AAAABBBBCCCCDDDDEEEEFFFF00001111'
    });
    const attrs = readXmpAttributes(out.xmp);
    expect(attrs).toMatchObject({
      UUID: 'AAAABBBBCCCCDDDDEEEEFFFF00001111',
      SplitToningHighlightSaturation: '10',
      RedHue: '+5',
      RedSaturation: '0',
      HueAdjustmentGreen: '-25',
      SaturationAdjustmentOrange: '+12',
      ProcessVersion: '15.4',
      HasSettings: 'True'
    });
    expect(readXmpName(out.xmp)).toBe('Travel 26 - 1 Warm Base v3');
    expect(out.xmp).toContain('<rdf:li xml:lang="x-default">Claude</rdf:li>');
    // The profile's own group and the curve are untouched.
    expect(out.xmp).toContain('<rdf:li xml:lang="x-default">Profiles</rdf:li>');
    expect(out.xmp).toContain('<rdf:li>0, 12</rdf:li>');
    expect(out.changed).toEqual({
      SplitToningHighlightSaturation: { from: '18', to: '10' },
      RedHue: { from: '+12', to: '+5' },
      RedSaturation: { from: '+8', to: '0' },
      HueAdjustmentGreen: { to: '-25' }
    });
    // Same number of lines plus the one added attribute.
    expect(out.xmp.split('\n').length).toBe(BASE_XMP.split('\n').length + 1);
  });

  it('derive: replaces a curve, refuses a file in another format', () => {
    const out = derivePresetXmp(BASE_XMP, { name: 'x', group: 'g', changes: { ToneCurvePV2012: [0, 0, 128, 140, 255, 255] } });
    expect(out.xmp).toContain('<rdf:li>128, 140</rdf:li>');
    expect(out.xmp).not.toContain('<rdf:li>0, 12</rdf:li>');
    expect(out.xmp.indexOf('<crs:ToneCurvePV2012>')).toBeLessThan(out.xmp.indexOf('<crs:Look>'));
    expect(() => derivePresetXmp('<x/>', { name: 'x', group: 'g', changes: {} })).toThrow(/expected Camera Raw format/);
  });

  it('build: attributes, curves and the stubbed profile; tables left out', () => {
    const out = buildPresetXmp({
      name: 'Look & feel',
      group: 'Claude',
      settings: { ...WARM, ProcessVersion: '15.4', Exposure2012: 0.5, PointColors: [{ a: 1 }] },
      uuid: 'AAAABBBBCCCCDDDDEEEEFFFF00001111'
    });
    const attrs = readXmpAttributes(out.xmp);
    expect(attrs).toMatchObject({ UUID: 'AAAABBBBCCCCDDDDEEEEFFFF00001111', ProcessVersion: '15.4', RedHue: '+12', Exposure2012: '+0.5' });
    expect(readXmpName(out.xmp)).toBe('Look &amp; feel');
    expect(out.xmp).toContain('crs:Stubbed="true"');
    expect(out.xmp).toContain('<rdf:li>0, 12</rdf:li>');
    expect(out.skipped).toEqual(['PointColors']);
    expect(out.written).toContain('Look');
  });

  it('file names keep only safe characters', () => {
    expect(presetFileName('Travel 26 - 1 Warm Base v3')).toBe('Travel 26 - 1 Warm Base v3.xmp');
    expect(presetFileName('a/b:c..d')).toBe('a_b_c.d.xmp');
    expect(() => presetFileName('-x')).toThrow();
  });

  it('warmth guardrails flag the Warm Base values and accept the v3 ones', () => {
    const keys = checkWarmth(WARM).map((w) => w.key);
    expect(keys).toEqual(expect.arrayContaining(['SplitToningHighlightSaturation', 'RedHue', 'RedSaturation', 'SaturationAdjustmentOrange']));
    expect(checkWarmth({ SplitToningHighlightSaturation: 10, RedHue: 5, RedSaturation: 0, SaturationAdjustmentOrange: 0 })).toEqual([]);
  });
});

const PRESET = { uuid: 'lr-uuid-1', name: 'Travel 26 - 1 Warm Base', folder: 'Travel 2026 - Warm', user: true };

function withPresets(fake: FakeLightroom): { written: Array<Record<string, unknown>> } {
  const log = { written: [] as Array<Record<string, unknown>> };
  fake.handlers.list_presets = (payload) => {
    const all = [PRESET, { uuid: 'adobe-1', name: 'Adobe Landscape', folder: 'Adobe Presets' }];
    const filter = typeof payload.filter === 'string' ? payload.filter.toLowerCase() : '';
    const presets = all.filter((p) => !filter || p.name.toLowerCase().includes(filter) || p.folder.toLowerCase().includes(filter));
    return { presets, total: presets.length, userDir: 'C:\\Users\\x\\CameraRaw\\Settings' };
  };
  fake.handlers.get_preset = (payload) => {
    if (payload.preset !== PRESET.uuid && payload.preset !== PRESET.name) {
      return { error: { code: 'NOT_FOUND', message: `No Develop preset named "${String(payload.preset)}".` } };
    }
    return { ...PRESET, file: 'C:\\x\\Travel 26 - 1 Warm Base.xmp', settings: WARM, ...(payload.includeFile ? { content: BASE_XMP } : {}) };
  };
  fake.handlers.write_preset_file = (payload) => {
    log.written.push(payload);
    return { path: `C:\\Users\\x\\CameraRaw\\Settings\\${String(payload.fileName)}`, bytes: String(payload.content).length };
  };
  return log;
}

describe('preset tools', () => {
  it('list_presets lists the user presets in full and counts the others', async () => {
    const fake = await startFake();
    withPresets(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_presets');
    expect(out.text).toContain('Travel 2026 - Warm (your presets)');
    expect(out.text).toContain('Travel 26 - 1 Warm Base  — uuid lr-uuid-1');
    expect(out.text).toContain('Other folders (use a filter to list their presets): Adobe Presets (1).');
    const filtered = await callTool(client, 'list_presets', { filter: 'landscape' });
    expect(filtered.text).toContain('Adobe Landscape  — uuid adobe-1');
  });

  it('get_preset shows grouped settings and the broken guardrails', async () => {
    const fake = await startFake();
    withPresets(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preset', { preset: 'Travel 26 - 1 Warm Base' });
    expect(out.text).toContain('Travel 26 - 1 Warm Base  (Travel 2026 - Warm, uuid lr-uuid-1)');
    expect(out.text).toMatch(/guardrail/i);
    const missing = await callTool(client, 'get_preset', { preset: 'nope' });
    expect(missing.isError).toBe(true);
  });

  it('apply_preset takes one snapshot per session and reports the changes', async () => {
    const fake = await startFake();
    withPresets(fake);
    const calls: Array<Record<string, unknown>> = [];
    fake.handlers.apply_preset = (payload) => {
      calls.push(payload);
      return {
        preset: PRESET,
        amount: payload.amount,
        snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
        photos: [{ id: 7, fileName: 'DSC07.ARW', rating: 0, before: { RedHue: 0 }, applied: { RedHue: 12 } }]
      };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'apply_preset', { ids: [7], preset: 'lr-uuid-1', amount: 50 });
    expect(out.isError).toBe(false);
    expect(calls[0]).toMatchObject({ ids: [7], preset: 'lr-uuid-1', amount: 50, snapshotIds: [7] });
    expect(out.text).toContain('Preset "Travel 26 - 1 Warm Base" at 50 applied to 1 photo(s).');
    expect(out.text).toContain('Snapshot "Claude – before');
    await callTool(client, 'apply_preset', { ids: [7], preset: 'lr-uuid-1' });
    expect(calls[1]).not.toHaveProperty('snapshotIds');
    expect(calls[1]).not.toHaveProperty('amount');
  });

  it('apply_preset dry run compares with the current settings without writing', async () => {
    const fake = await startFake();
    withPresets(fake);
    withSettings(fake, { 7: { RedHue: 0, SplitToningHighlightSaturation: 18 } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'apply_preset', { ids: [7], preset: 'lr-uuid-1', dry_run: true });
    expect(out.text).toContain('Dry run');
    expect(fake.received.some((m) => m.name === 'apply_preset')).toBe(false);
  });

  it('sync_settings copies the look groups only, never white balance or exposure', async () => {
    const fake = await startFake();
    const store: Store = {
      1: { Exposure2012: 1, Temperature: 6000, Contrast2012: 20, Vibrance: 15, SplitToningHighlightSaturation: 10 },
      2: { Exposure2012: -1, Temperature: 5000, Contrast2012: 0, Vibrance: 0, SplitToningHighlightSaturation: 0 },
      3: { Exposure2012: 0, Temperature: 5500, Contrast2012: 0, Vibrance: 0, SplitToningHighlightSaturation: 0 }
    };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'sync_settings', { from: 1, to: [1, 2, 3] });
    expect(out.isError).toBe(false);
    expect(store[2]).toMatchObject({ Exposure2012: -1, Temperature: 5000, Contrast2012: 20, Vibrance: 15, SplitToningHighlightSaturation: 10 });
    expect(store[3]).toMatchObject({ Exposure2012: 0, Temperature: 5500, Contrast2012: 20 });
    expect(log.snapshots).toEqual([{ ids: [2, 3], name: expect.stringContaining('Claude – before') }]);
    expect(log.history[0]).toContain('Claude – sync');
    expect(out.text).toContain('copied from #1');

    const wb = await callTool(client, 'sync_settings', { from: 1, to: [2], groups: ['whiteBalance'] });
    expect(wb.isError).toBe(false);
    expect(store[2]?.Temperature).toBe(6000);
    const masks = await callTool(client, 'sync_settings', { from: 1, to: [2], groups: ['masks'] });
    expect(masks.isError).toBe(true);
    const self = await callTool(client, 'sync_settings', { from: 1, to: [1] });
    expect(self.isError).toBe(true);
  });

  it('save_preset derives from a base preset, warns, and never replaces a name', async () => {
    const fake = await startFake();
    const log = withPresets(fake);
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'save_preset', {
      name: 'Travel 26 - 1 Warm Base v3',
      basePreset: 'lr-uuid-1',
      changes: { SplitToningHighlightSaturation: 10, 'Calibration red hue': 5, RedSaturation: 0, SaturationAdjustmentOrange: 0 },
      dry_run: true
    });
    expect(dry.isError).toBe(false);
    expect(dry.text).toContain('Dry run');
    expect(dry.text).toContain('Calibration red hue (RedHue): +12 → +5');
    expect(dry.text).toContain('Guardrails (warmth, blues, black point): all respected.');
    expect(log.written).toEqual([]);

    const saved = await callTool(client, 'save_preset', { name: 'Travel 26 - 1 Warm Base v3', basePreset: 'lr-uuid-1', changes: { RedHue: 20 } });
    expect(saved.isError).toBe(false);
    expect(log.written[0]).toMatchObject({ fileName: 'Travel 26 - 1 Warm Base v3.xmp', presetName: 'Travel 26 - 1 Warm Base v3' });
    expect(readXmpAttributes(String(log.written[0]?.content)).RedHue).toBe('+20');
    expect(saved.text).toContain('after Lightroom is restarted');
    expect(saved.text).toMatch(/guardrail/i);

    const clash = await callTool(client, 'save_preset', { name: 'travel 26 - 1 warm base', basePreset: 'lr-uuid-1' });
    expect(clash.isError).toBe(true);
    expect(clash.text).toContain('never replaced');
    const both = await callTool(client, 'save_preset', { name: 'x', basePreset: 'lr-uuid-1', fromPhoto: 7 });
    expect(both.isError).toBe(true);
    const wb = await callTool(client, 'save_preset', { name: 'y', basePreset: 'lr-uuid-1', changes: { Temperature: 5000 } });
    expect(wb.isError).toBe(true);
  });

  it('save_preset from a photo keeps the look groups and leaves the profile out', async () => {
    const fake = await startFake();
    const log = withPresets(fake);
    withSettings(fake, {
      7: { ProcessVersion: '15.4', CameraProfile: 'Adobe Standard', Exposure2012: 1, Temperature: 5600, Contrast2012: 15, RedHue: 3 }
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'save_preset', { name: 'From photo', fromPhoto: 7 });
    expect(out.isError).toBe(false);
    const attrs = readXmpAttributes(String(log.written[0]?.content));
    expect(attrs).toMatchObject({ ProcessVersion: '15.4', Contrast2012: '+15', RedHue: '+3' });
    expect(attrs).not.toHaveProperty('Exposure2012');
    expect(attrs).not.toHaveProperty('Temperature');
    expect(attrs).not.toHaveProperty('CameraProfile');
  });
});
