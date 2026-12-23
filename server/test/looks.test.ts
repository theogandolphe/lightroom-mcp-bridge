import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { findParam } from '../src/params/params.js';
import { STYLES } from '../src/style/levels.js';
import { findLook, lookKeys, LOOKS, looksText, planLook, strengthFor } from '../src/style/looks.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { ROW, withSettings, type Store } from './settings-store.js';

/** Adds a creative level to the rows the fake returns for some photos. */
function withStyles(fake: FakeLightroom, styles: Record<number, string>): void {
  const read = fake.handlers.get_develop_settings;
  if (!read) throw new Error('withSettings first');
  fake.handlers.get_develop_settings = async (payload, msg) => {
    const out = (await read(payload, msg)) as { photos?: Array<{ id: number; style?: string }> };
    for (const photo of out.photos ?? []) if (styles[photo.id]) photo.style = styles[photo.id];
    return out;
  };
}

function fakeExport(fake: FakeLightroom): void {
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      const path = join(dir, `p${id}.jpg`);
      writeFileSync(path, await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 120, g: 110, b: 100 } } }).jpeg().toBuffer());
      previews.push({ id, path, fileName: `DSC${id}.ARW`, source: 'render' });
    }
    return { dir, previews };
  };
}

describe('looks as data', () => {
  it('every look uses settings the server knows, a valid level, and a unique name', () => {
    expect(LOOKS.length).toBeGreaterThanOrEqual(7);
    expect(new Set(LOOKS.map((l) => l.name)).size).toBe(LOOKS.length);
    for (const look of LOOKS) {
      expect(look.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(STYLES).toContain(look.level);
      for (const name of [...Object.keys(look.set ?? {}), ...Object.keys(look.adjust ?? {})]) {
        expect(findParam(name), `${look.name}: ${name}`).toBeDefined();
      }
      // A black-and-white look shapes tones with the B&W mix, never with the color mixer.
      if (look.profile) expect(Object.keys(look.set ?? {}).some((k) => / (saturation|luminance)$/.test(k) && !k.startsWith('Grading'))).toBe(false);
    }
    expect(looksText()).toContain('airy-cycladic — Airy Cycladic (editorial)');
    expect(findLook('Airy Cycladic').name).toBe('airy-cycladic');
    expect(findLook('deep_blue_action').name).toBe('deep-blue-action');
    expect(() => findLook('nope')).toThrow(/Unknown look "nope". Looks: golden-hour, airy-cycladic/);
  });

  it('gives a look less strength on a photo of a lower level', () => {
    const bold = findLook('golden-fire');
    expect(strengthFor(bold, 'bold')).toBe(100);
    expect(strengthFor(bold, 'artistic')).toBe(100);
    expect(strengthFor(bold, 'editorial')).toBe(60);
    expect(strengthFor(bold, 'polished')).toBe(35);
    expect(strengthFor(bold, undefined)).toBe(35);
    expect(strengthFor(bold, 'natural')).toBe(25);
    expect(strengthFor(findLook('airy-cycladic'), 'polished')).toBe(60);
    expect(strengthFor(findLook('golden-hour'), undefined)).toBe(100);
    expect(strengthFor(findLook('golden-hour'), 'natural')).toBe(60);
  });

  it('plans a look from what the photo has: moves scaled, values blended, hues as they are, curve point by point', () => {
    const look = findLook('moody-film');
    const base = { Clarity2012: 10, Saturation: -4, Vibrance: 18, GrainAmount: 12, SaturationAdjustmentGreen: -30, SplitToningBalance: 10, ToneCurvePV2012: [4, 23, 251, 245] };
    const full = planLook(look, 100, base).settings;
    expect(full).toMatchObject({ Clarity2012: -8, Saturation: -14, Vibrance: 8, GrainAmount: 32, SaturationAdjustmentGreen: -35, SplitToningBalance: -10, SplitToningShadowHue: 205 });
    expect(full.ToneCurvePV2012).toEqual([0, 22, 60, 62, 128, 134, 196, 204, 255, 244]);
    // Half strength lands half-way between the photo and the look: the base look is never weakened toward zero.
    const half = planLook(look, 50, base).settings;
    expect(half).toMatchObject({ Clarity2012: 1, Saturation: -9, Vibrance: 13, GrainAmount: 22, SaturationAdjustmentGreen: -32, SplitToningBalance: 0, SplitToningShadowHue: 205 });
    const curve = half.ToneCurvePV2012 as number[];
    expect(curve.filter((_, index) => index % 2 === 0)).toEqual([0, 60, 128, 196, 255]);
    expect(curve[1]).toBe(23);
    expect(curve[5]).toBe(134);
    expect(curve[9]).toBe(245);
    // A photo without the setting starts from zero; a photo without a curve from the straight line.
    expect(planLook(look, 50, {}).settings).toMatchObject({ GrainAmount: 16, ToneCurvePV2012: [0, 11, 60, 61, 128, 131, 196, 200, 255, 250] });
    // Temperature moves in steps of 50 K; a move that rounds to nothing is left out; strength is held within its limits.
    const fire = findLook('golden-fire');
    const store = { Temperature: 5300, Exposure2012: 0.5, Highlights2012: -55, Whites2012: 15, Blacks2012: -15, Dehaze: 8 };
    expect(planLook(fire, 35, store).settings).toMatchObject({ Temperature: 5550, Exposure2012: 0.43, Highlights2012: -65, Dehaze: 9 });
    expect(planLook(fire, 500, store).settings).toMatchObject({ Temperature: 6350, Exposure2012: 0.2 });
    expect(planLook({ ...look, set: {}, adjust: { Contrast: 1 } }, 30, { Contrast2012: 5 }).settings).toEqual({});
    // A photo without a Kelvin temperature keeps the rest of the look.
    const jpeg = planLook(fire, 100, { Exposure2012: 0 });
    expect(jpeg.skipped).toEqual(['Temperature']);
    expect(jpeg.settings).toMatchObject({ Exposure2012: -0.2, Highlights2012: -30, Vibrance: 22 });
    expect(jpeg.settings.Temperature).toBeUndefined();
    expect(lookKeys(fire)).toEqual(expect.arrayContaining(['Vibrance', 'SaturationAdjustmentOrange', 'Temperature', 'Exposure2012']));
  });
});

describe('look tools', () => {
  it('list_looks describes every look', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_looks', {});
    for (const look of LOOKS) expect(out.text).toContain(look.name);
    expect(out.text).toContain('To finish:');
    expect((out.structured?.looks as unknown[]).length).toBe(LOOKS.length);
  });

  it('apply_look gives each photo the strength of its level, from its own values, in one history step', async () => {
    const fake = await startFake();
    const store: Store = {
      1: { Exposure2012: 0.2, Contrast2012: 10, Highlights2012: -40, Shadows2012: 20, Whites2012: 10, Clarity2012: 10, Texture: 5, Vibrance: 18, SaturationAdjustmentGreen: -30 },
      2: { Exposure2012: 0, Contrast2012: 0, Highlights2012: 0, Shadows2012: 0, Whites2012: 0, Clarity2012: 0, Texture: 0, Vibrance: 18, SaturationAdjustmentGreen: -30 }
    };
    const log = withSettings(fake, store);
    withStyles(fake, { 1: 'editorial' });
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'apply_look', { ids: [1, 2], look: 'airy-cycladic', dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.text).toContain('Dry run: nothing was written. 2 photo(s) would get the look Airy Cycladic');
    expect(log.history).toHaveLength(0);

    const out = await callTool(client, 'apply_look', { ids: [1, 2], look: 'airy-cycladic' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – look Airy Cycladic']);
    expect(store[1]).toMatchObject({ Exposure2012: 0.35, Contrast2012: -13, Highlights2012: -55, Shadows2012: 40, Whites2012: 18, Clarity2012: -4, Vibrance: 14, SaturationAdjustmentGreen: -28 });
    // 60 %: moves scaled, values 60 % of the way from what the photo had.
    expect(store[2]).toMatchObject({ Exposure2012: 0.09, Contrast2012: -14, Highlights2012: -9, Shadows2012: 12, Vibrance: 16, SaturationAdjustmentGreen: -29, SaturationAdjustmentYellow: -11 });
    expect(out.text).toContain('— at 100 % (full strength)');
    expect(out.text).toContain('— at 60 % (reduced: the look is Editorial, the photo is Polished (default))');
    expect(out.text).toContain('To finish the look: Set the exposure by the walls');
    expect(out.structured?.groups).toEqual([
      { strength: 100, ids: [1] },
      { strength: 60, ids: [2] }
    ]);

    // An explicit strength is applied as given, and what passes the level is reported.
    const forced = await callTool(client, 'apply_look', { ids: [2], look: 'deep-blue-action', strength: 120 });
    expect(forced.text).toContain('— at 120 % (as asked)');
    expect(forced.text).toContain('Beyond the Polished level');
    expect(log.history.at(-1)).toBe('Claude – look Deep Blue Action at 120 %');
    expect((await callTool(client, 'apply_look', { ids: [2], look: 'unknown' })).text).toContain('Unknown look');
    expect((await callTool(client, 'apply_look', { ids: [2], look: 'golden-fire', strength: 500 })).isError).toBe(true);
  });

  it('a black-and-white look sets its profile first and reports a missing profile', async () => {
    const fake = await startFake();
    const store: Store = { 5: { Contrast2012: 0, Blacks2012: 0, Whites2012: 0 } };
    const log = withSettings(fake, store);
    fake.handlers.profile_folders = () => ({ folders: [] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'apply_look', { ids: [5], look: 'cool-duotone-bw', strength: 100 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('No profile file found');
    expect(log.history).toHaveLength(0);
  });

  it('create_variations makes one named copy per look and one sheet, the original first', async () => {
    const fake = await startFake();
    const original = { Exposure2012: 0, Temperature: 5300, Contrast2012: 0, Highlights2012: 0, Shadows2012: 0, Whites2012: 0, Blacks2012: 0, Dehaze: 0 };
    const store: Store = { 10: { ...original } };
    const log = withSettings(fake, store);
    fakeExport(fake);
    let next = 100;
    const names: string[] = [];
    fake.handlers.create_virtual_copy = (payload) => {
      const id = next++;
      store[id] = { ...store[10] };
      names.push(payload.name as string);
      return { copies: [{ ...ROW(id), copyName: payload.name, masterId: 10 }], requested: 1 };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_variations', { id: 10, looks: ['airy-cycladic', 'golden-fire'], strength: 100 });
    expect(out.text).toContain('2 variation(s) of #10');
    expect(out.isError).toBe(false);
    expect(names).toEqual(['Claude – Airy Cycladic', 'Claude – Golden Fire']);
    expect(log.history).toEqual(['Claude – look Airy Cycladic at 100 %', 'Claude – look Golden Fire at 100 %']);
    expect(store[10]).toEqual(original);
    expect(store[100]).toMatchObject({ Exposure2012: 0.15, Vibrance: 14 });
    expect(store[101]).toMatchObject({ Exposure2012: -0.2, Vibrance: 22, Temperature: 6000 });
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain('2 variation(s) of #10');
    expect(out.text).toContain('1. #10  DSC10.ARW — the photo you started from');
    expect(out.text).toContain('3. #101  DSC101.ARW — Golden Fire at 100 %');
    expect(out.structured?.variations).toEqual([
      { id: 100, look: 'airy-cycladic', strength: 100 },
      { id: 101, look: 'golden-fire', strength: 100 }
    ]);
    expect(fake.received.filter((m) => m.name === 'export_previews').at(-1)?.payload).toMatchObject({ ids: [10, 100, 101], mode: 'render' });
    const twice = await callTool(client, 'create_variations', { id: 10, looks: ['golden-fire', 'Golden Fire'] });
    expect(twice.isError).toBe(true);
  });
});
