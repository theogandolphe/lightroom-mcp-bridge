import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { atRest, lensNote, panelReports } from '../src/tools/inspect.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

const A = 10001;
const B = 10002;
const PRESET = { uuid: 'lr-uuid-1', name: 'Travel 26 - 1 Warm Base v5.1', folder: 'Travel 2026 - Warm', user: true };
const PRESET_SETTINGS = {
  ToneCurvePV2012: [0, 8, 128, 134, 255, 248],
  BlueSaturation: 18,
  SaturationAdjustmentGreen: -30,
  PostCropVignetteAmount: -10
};

/** A photo left as the preset made it: no lens corrections, no transform, no crop, nothing of its own. */
const PRESET_ONLY = {
  ...PRESET_SETTINGS,
  LensProfileEnable: 0,
  AutoLateralCA: 0,
  PerspectiveUpright: 0,
  PerspectiveVertical: 0,
  Exposure2012: 0.2,
  Temperature: 5300,
  Tint: 4,
  CropLeft: 0,
  CropTop: 0,
  CropRight: 1,
  CropBottom: 1,
  CropAngle: 0,
  HasCrop: false,
  SplitToningShadowSaturation: 0,
  SplitToningShadowHue: 200
};

/** A photo worked for itself. */
const WORKED = {
  ...PRESET_ONLY,
  LensProfileEnable: 1,
  LensProfileName: 'Adobe (SIGMA 24-70mm F2.8 DG DN A019, SONY) v3',
  AutoLateralCA: 1,
  PerspectiveUpright: 4,
  PerspectiveVertical: -6,
  ToneCurvePV2012: [0, 6, 64, 58, 128, 130, 255, 250],
  SaturationAdjustmentGreen: -22,
  HueAdjustmentGreen: -12,
  SplitToningShadowSaturation: 6,
  SplitToningShadowHue: 210,
  CropLeft: 0.05,
  CropRight: 0.95,
  CropTop: 0.1,
  CropBottom: 0.9,
  CropAngle: -0.8,
  HasCrop: true
};

function serve(fake: FakeLightroom): void {
  withSettings(fake, { [A]: { ...PRESET_ONLY }, [B]: { ...WORKED } });
  serveMasks(fake, [row(A), row(B)]);
  fake.handlers.get_preset = (payload) =>
    payload.preset === PRESET.name
      ? { ...PRESET, settings: PRESET_SETTINGS }
      : { error: { code: 'NOT_FOUND', message: `No Develop preset named "${String(payload.preset)}".` } };
  fake.handlers.get_photo_info = (payload) => ({
    photos: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, rating: 3, virtualCopy: true, copyName: 'Select' }))
  });
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      const path = join(dir, `${id}.jpg`);
      writeFileSync(path, await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 170, g: 140, b: 110 } } }).jpeg().toBuffer());
      previews.push({ id, path, fileName: `DSC0${id}.ARW`, source: 'render' });
    }
    return { dir, previews };
  };
}

const sent = (fake: FakeLightroom, name: string) => fake.received.filter((m) => m.name === name);

describe('panel reports', () => {
  it('knows a resting value from a decision', () => {
    expect(atRest('ToneCurvePV2012', [0, 0, 255, 255])).toBe(true);
    expect(atRest('ToneCurvePV2012', [0, 8, 255, 248])).toBe(false);
    expect(atRest('PerspectiveUpright', 0)).toBe(true);
    expect(atRest('PerspectiveUpright', 4)).toBe(false);
    expect(atRest('LensProfileEnable', 0)).toBe(true);
    expect(atRest('ParametricShadowSplit', 25)).toBe(true);
    expect(atRest('HasCrop', false)).toBe(true);
  });

  it('names the panels nothing was set in, and against a preset the ones that hold only its values', () => {
    const plain = panelReports(PRESET_ONLY);
    const state = (reports: ReturnType<typeof panelReports>, group: string) => reports.find((r) => r.group === group)?.state;
    expect(state(plain, 'lens')).toBe('nothing set');
    expect(state(plain, 'transform')).toBe('nothing set');
    expect(state(plain, 'crop')).toBe('nothing set');
    expect(state(plain, 'colorGrading')).toBe('nothing set');
    expect(state(plain, 'toneCurve')).toBe('set');

    const against = panelReports(PRESET_ONLY, PRESET_SETTINGS);
    expect(state(against, 'toneCurve')).toBe('as the preset');
    expect(state(against, 'calibration')).toBe('as the preset');
    expect(state(against, 'colorMixer')).toBe('as the preset');

    const worked = panelReports(WORKED, PRESET_SETTINGS);
    expect(state(worked, 'toneCurve')).toBe('own values');
    expect(state(worked, 'colorMixer')).toBe('own values');
    expect(state(worked, 'colorGrading')).toBe('own values');
    expect(state(worked, 'calibration')).toBe('as the preset');
    expect(state(worked, 'lens')).toBe('own values');
    expect(state(worked, 'crop')).toBe('own values');
    expect(worked.find((r) => r.group === 'colorMixer')?.own.join(' ')).toContain('(preset -30)');
  });

  it('says whether the lens profile does anything', () => {
    expect(lensNote(PRESET_ONLY)).toBe('profile corrections are off; chromatic aberration not removed');
    expect(lensNote(WORKED)).toContain('profile matched: "Adobe (SIGMA 24-70mm F2.8 DG DN A019, SONY) v3"; chromatic aberration removed');
    expect(lensNote({ LensProfileEnable: 1, AutoLateralCA: 1 })).toContain('no profile name is stored');
  });
});

describe('inspect_photo', () => {
  it('returns the render, its figures, every panel, the masks and the brief from one call', async () => {
    const fake = await startFake();
    serve(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'inspect_photo', { id: A, preset: PRESET.name });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain('Luminance (0–255)');
    expect(out.text).toContain(`Develop panels, compared with the preset "${PRESET.name}":`);
    expect(out.text).toContain('Lens corrections: nothing set (profile corrections are off; chromatic aberration not removed).');
    expect(out.text).toContain('Transform: nothing set (Upright off).');
    expect(out.text).toContain('Nothing set in: Lens corrections, Transform, Crop, Color grading');
    expect(out.text).toContain("Only the preset's values in: Tone curve, Color mixer, Calibration, Effects.");
    expect(out.text).toMatch(/Masks: \d+\./);
    expect(out.text).toContain('Photo:');
    expect(out.structured).toMatchObject({
      id: A,
      preset: PRESET.name,
      lensProfile: null,
      untouchedPanels: expect.arrayContaining(['Lens corrections', 'Transform', 'Crop']),
      presetOnlyPanels: ['Tone curve', 'Color mixer', 'Calibration', 'Effects']
    });
    expect(out.structured?.stats).toBeDefined();
    expect(out.structured?.checks).toBeDefined();
    expect(Array.isArray(out.structured?.maskList)).toBe(true);
    // one plugin command of each kind
    for (const name of ['export_previews', 'get_develop_settings', 'mask_read', 'get_preset', 'get_photo_info']) {
      expect(sent(fake, name)).toHaveLength(1);
    }
  });

  it('shows a worked photo as its own, and still answers when the masks cannot be read', async () => {
    const fake = await startFake();
    serve(fake);
    fake.handlers.mask_read = () => ({ error: { code: 'LR_ERROR', message: 'masks unavailable' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'inspect_photo', { id: B, preset: PRESET.name, brief: false });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('profile matched: "Adobe (SIGMA 24-70mm F2.8 DG DN A019, SONY) v3"; chromatic aberration removed');
    expect(out.text).toContain('Transform: Upright mode vertical, Vertical perspective -6');
    expect(out.text).toContain('Crop: keeps about 72 % of the frame, angle +0.8');
    expect(out.text).toContain('Masks not read: masks unavailable');
    expect(out.text).not.toContain('Photo:');
    expect(out.structured?.untouchedPanels).toEqual([]);
    expect(sent(fake, 'get_photo_info')).toHaveLength(0);
  });

  it('refuses an unknown preset by name', async () => {
    const fake = await startFake();
    serve(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'inspect_photo', { id: A, preset: 'Nope' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('No Develop preset named "Nope"');
  });
});

describe('inspect_photos', () => {
  it('renders all the photos in one export session and reports each', async () => {
    const fake = await startFake();
    serve(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'inspect_photos', { ids: [A, B], preset: PRESET.name });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(2);
    const renders = sent(fake, 'export_previews');
    expect(renders).toHaveLength(1);
    expect(renders[0]?.payload).toMatchObject({ ids: [A, B], maxSize: 1000 });
    expect(sent(fake, 'get_develop_settings')).toHaveLength(1);
    expect(sent(fake, 'mask_read')).toHaveLength(1);
    expect(sent(fake, 'get_photo_info')).toHaveLength(0);
    expect(out.text).toContain('2 photo(s), 2 rendered in one pass, 0 from kept renders');
    const photos = out.structured?.photos as Array<Record<string, unknown>>;
    expect(photos.map((p) => p.id)).toEqual([A, B]);
    expect(photos[0]?.untouchedPanels).toEqual(expect.arrayContaining(['Lens corrections', 'Transform']));
    expect(photos[1]?.untouchedPanels).toEqual([]);
    expect(photos[1]?.lensProfile).toBe('Adobe (SIGMA 24-70mm F2.8 DG DN A019, SONY) v3');
    expect(photos[0]?.stats).toBeDefined();

    // a second look reuses the kept renders: no new export
    const again = await callTool(client, 'inspect_photos', { ids: [A, B] });
    expect(again.text).toContain('0 rendered in one pass, 2 from kept renders');
    expect(sent(fake, 'export_previews')).toHaveLength(1);
  });

  it('takes at most 8 photos', async () => {
    const fake = await startFake();
    serve(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'inspect_photos', { ids: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    expect(out.isError).toBe(true);
  });
});
