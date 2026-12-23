/**
 * The delivery gate: one journal record per photo, the Final digest taken by create_snapshot
 * with "run", and export_photos with "run" refusing what is open, unrecorded or changed since its Final.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { changedKeys, measuredProblems, panelProblems, recordProblems, settingsDigest, stableJson, startingPresetName } from '../src/runs/gate.js';
import { runsDir } from '../src/runs/journal.js';
import { readStarted, recordStarted } from '../src/runs/started.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const PARENT = process.platform === 'win32' ? 'D:\\Exports' : '/exports';
const PANELS_DECIDED = { lens: 'no profile for this test body', transform: 'horizon level as shot, checked on the grid', crop: 'full frame holds the composition', toneCurve: 'tone set by the sliders', colorMixer: 'colors right as shot', colorGrading: 'neutral by intent', calibration: 'the profile is right', effects: 'no vignette or grain on this frame' };
const READY = { dust: '14 healed, none left', verdict: "the rider's face: sharp", review: '4a: ten questions, no check left', open: [], panels: PANELS_DECIDED };

describe('settings digest', () => {
  it('does not depend on key order, and names the settings that differ', () => {
    const a = { Exposure2012: 0.35, MaskGroupBasedCorrections: [{ CorrectionName: 'Sky', LocalExposure2012: -0.1 }], RetouchAreas: [] };
    const b = { RetouchAreas: [], MaskGroupBasedCorrections: [{ LocalExposure2012: -0.1, CorrectionName: 'Sky' }], Exposure2012: 0.35 };
    expect(stableJson(a)).toBe(stableJson(b));
    expect(settingsDigest(a).digest).toBe(settingsDigest(b).digest);
    const c = { ...a, Exposure2012: 0.4, RetouchAreas: ['spot'], GrainAmount: 12 };
    expect(settingsDigest(c).digest).not.toBe(settingsDigest(a).digest);
    expect(changedKeys(settingsDigest(a).keys, settingsDigest(c).keys)).toEqual(['Exposure2012', 'GrainAmount', 'RetouchAreas']);
  });

  it('says what a record lacks: an open list never written is not an empty one', () => {
    expect(recordProblems(undefined)).toEqual(['no record in the journal (run_journal "photo")']);
    expect(recordProblems({})).toHaveLength(4);
    expect(recordProblems({ ...READY, open: ['a speck left on the sky, top right'] })).toEqual(['open: a speck left on the sky, top right']);
    expect(recordProblems(READY)).toEqual([]);
  });
});

describe('the delivery gate', () => {
  async function setup() {
    const fake = await startFake();
    const settings: Record<number, Record<string, unknown>> = {
      5: { Exposure2012: 0.35, Contrast2012: 10, MaskGroupBasedCorrections: [{ CorrectionName: 'Sky' }], RetouchAreas: [] },
      6: { Exposure2012: -0.2, Contrast2012: 0 },
      7: { Exposure2012: 0 }
    };
    fake.handlers.get_develop_settings = (payload) => ({
      photos: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, settings: settings[id] ?? {} }))
    });
    fake.handlers.create_snapshot = (payload) => ({
      photos: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, rating: 0, virtualCopy: true, copyName: 'Coast 31-07 - select', snapshot: payload.name }))
    });
    fake.handlers.set_photo_text = (payload) => ({ dryRun: true, photos: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, before: { copyright: '© Jane Doe' } })) });
    fake.handlers.export_photos = (payload) => ({
      dir: payload.dir,
      created: true,
      format: payload.format,
      seconds: 2,
      files: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, path: join(payload.dir as string, `DSC0${id}.jpg`), bytes: 1_048_576 }))
    });
    // Renders: a plain frame unless a test gives the photo a picture of its own; a 16-bit TIFF when the gamut is asked.
    const pictures: Record<number, Buffer> = {};
    const sources: Record<number, string> = {};
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const previews = [];
      for (const id of payload.ids as number[]) {
        const tiff = payload.format === 'tiff16';
        const path = join(dir, `${id}.${tiff ? 'tif' : 'jpg'}`);
        const image = pictures[id] ? sharp(pictures[id]) : sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 150, g: 128, b: 112 } } });
        writeFileSync(path, tiff ? await image.toColourspace('rgb16').tiff().toBuffer() : await image.jpeg().toBuffer());
        previews.push({ id, path, fileName: `DSC0${id}.ARW`, source: sources[id] ?? 'render' });
      }
      return { dir, previews };
    };
    const client = await connectMcp(fake.home);
    const exportsSent = (): number => fake.received.filter((entry) => entry.name === 'export_photos').length;
    const review = (ids: number[]) => callTool(client, 'review_photos', { ids, run: 'Coast 31-07' });
    return { fake, client, settings, exportsSent, pictures, sources, review };
  }

  it('keeps one record per photo and says where it stands', async () => {
    const { client, fake } = await setup();
    await callTool(client, 'run_journal', { action: 'start', run: 'Coast 31-07' });
    const first = await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { role: 'select', dust: '14 healed, none left' } });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('Delivery gate: held back');
    expect(first.text).toContain('its open list was never written');
    expect(first.text).toContain('no 1:1 verdict');
    expect(first.structured).toMatchObject({ ready: false, record: { role: 'select', dust: '14 healed, none left' } });

    // Fields are merged, null removes one, the server's own fields cannot be written by hand.
    const second = await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { ...READY, role: null } });
    expect(second.text).toContain('Delivery gate: held back — no measured review (review_photos with "run")');
    expect((second.structured as { record: Record<string, unknown> }).record.role).toBeUndefined();
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { final: { digest: 'x' } } })).text).toContain('written by the server');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { measured: { digest: 'x' } } })).text).toContain('"measured" is written by the server');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { preset: 7 } })).text).toContain('"preset" is the name of the preset');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { open: 'nothing' } })).text).toContain('"open" is a list');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { dust: '' } })).text).toContain('"dust" is a short sentence');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07' })).text).toContain('"photo" (the photo id) is required');

    // Read back, alone and as a section; the section cannot be replaced by hand.
    const read = await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5 });
    expect(read.structured).toMatchObject({ record: { dust: '14 healed, none left', open: [] } });
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 99 })).text).toContain('no record for photo #99');
    expect((await callTool(client, 'run_journal', { action: 'get', run: 'Coast 31-07', section: 'photos', key: '5' })).text).toContain('14 healed');
    expect((await callTool(client, 'run_journal', { action: 'set', run: 'Coast 31-07', section: 'photos', value: {} })).text).toContain('write to it with action "photo"');
    expect((await callTool(client, 'run_journal', { action: 'set', run: 'Coast 31-07', section: 'cull', value: {} })).text).toContain('is written by cull_photos');
    expect(fake.received.filter((entry) => entry.name !== 'ping')).toEqual([]);

    // The measured review is the server's: once written, the record is ready for its Final.
    await callTool(client, 'review_photos', { ids: [5], run: 'Coast 31-07' });
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5 })).text).toContain('the record is ready; the Final snapshot is still to take');
  });

  it('holds back what is open, unrecorded or without a Final, and exports nothing', async () => {
    const { client, exportsSent, review } = await setup();
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: READY });
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 6, value: { ...READY, open: ['a clone disc on the wall at 1:1'] } });
    await review([5, 6]);
    const final = await callTool(client, 'create_snapshot', { ids: [6], name: 'Claude - Final Coast 31-07 - Coast 31-07 - select', run: 'Coast 31-07' });
    expect(final.text).toContain('Final recorded in the run "Coast 31-07" for 1 of 1 photo(s)');

    const out = await callTool(client, 'export_photos', { ids: [5, 6, 7], folder: '2 Publish', parent: PARENT, run: 'Coast 31-07' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('3 of 3 photo(s) are held back, nothing was exported');
    expect(out.text).toContain('#5: no Final snapshot taken for this run');
    expect(out.text).toContain('#6: open: a clone disc on the wall at 1:1.');
    expect(out.text).toContain('#7: no record in the journal');
    expect(out.text).toContain('No photo is ready.');
    expect(exportsSent()).toBe(0);

    // A run that does not exist holds everything; without "run" the export is not gated.
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'x', parent: PARENT, run: 'Lisbon' })).text).toContain('no run named "Lisbon"');
    expect(exportsSent()).toBe(0);
    expect((await callTool(client, 'export_photos', { ids: [5, 6, 7], folder: 'working look', parent: PARENT })).isError).toBe(false);
    expect(exportsSent()).toBe(1);
  });

  it('delivers a ready photo, then refuses it after a write made past its Final and names the settings', async () => {
    const { fake, client, settings, exportsSent, review } = await setup();
    for (const photo of [5, 6]) await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo, value: READY });
    await review([5, 6]);
    const final = await callTool(client, 'create_snapshot', { ids: [5, 6], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(final.structured).toMatchObject({ run: 'Coast 31-07', finals: [5, 6] });
    // The plugin never sees "run".
    expect(fake.received.filter((entry) => entry.name === 'create_snapshot').at(-1)?.payload).toEqual({ ids: [5, 6], name: 'Claude - Final Coast 31-07' });
    const finalsFile = join(runsDir(fake.home), 'coast-31-07.finals.json');
    expect(existsSync(finalsFile)).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(finalsFile, 'utf8')) as object)).toEqual(['5', '6']);
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5 })).text).toContain('Delivery gate: ready, Final "Claude - Final Coast 31-07" recorded');

    const delivered = await callTool(client, 'export_photos', { ids: [5, 6], folder: '2 Publish', parent: PARENT, run: 'Coast 31-07' });
    expect(delivered.isError).toBe(false);
    expect(delivered.text).toContain('Delivery gate of the run "Coast 31-07" passed');
    expect(exportsSent()).toBe(1);
    const record = (await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5 })).structured as { record: { delivered?: { path: string } } };
    expect(record.record.delivered?.path).toBe(join(PARENT, '2 Publish', 'DSC05.jpg'));

    // A dust pass after the Final (it happened on a real run): spots and one slider changed on #5.
    settings[5] = { ...settings[5], RetouchAreas: [{ SpotType: 'heal' }], Contrast2012: 14 };
    const late = await callTool(client, 'export_photos', { ids: [5, 6], folder: '2 Publish v2', parent: PARENT, run: 'Coast 31-07' });
    expect(late.isError).toBe(true);
    expect(late.text).toContain('1 of 2 photo(s) are held back');
    expect(late.text).toContain('#5: its measured review of ');
    expect(late.text).toContain('is older than its last Develop write: review_photos again');
    expect(late.text).toContain('changed since its Final snapshot "Claude - Final Coast 31-07" (Contrast2012, RetouchAreas): take a new Final');
    expect(late.text).toContain('Ready: #6.');
    expect(exportsSent()).toBe(1);

    // A Final is not taken on a review that predates the write; reviewed again, a new Final lets it through.
    const stale = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(stale.text).toContain('No Final taken: 1 of 1 photo(s) are not reviewed');
    expect(stale.text).toContain('review_photos again');
    expect((await review([5])).text).toContain('reviewed, but the photo changed since its Final "Claude - Final Coast 31-07": take the Final again');
    await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect((await callTool(client, 'export_photos', { ids: [5, 6], folder: '2 Publish v2', parent: PARENT, run: 'Coast 31-07' })).isError).toBe(false);
    expect(exportsSent()).toBe(2);
  });

  it('takes no Final when the settings cannot be read, or the run does not exist', async () => {
    const { fake, client } = await setup();
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: READY });
    fake.handlers.get_develop_settings = () => ({ error: { code: 'INTERNAL', message: 'no settings' } });
    const out = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(out.isError).toBe(true);
    expect((await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Lisbon', run: 'Lisbon' })).text).toContain('No run named "Lisbon"');
    expect(fake.received.filter((entry) => entry.name === 'create_snapshot')).toEqual([]);
    // Without "run" a snapshot is a plain snapshot: no check.
    expect((await callTool(client, 'create_snapshot', { ids: [5], name: 'Warm try' })).isError).toBe(false);
  });

  it('takes a Final only when every panel is set or has a reason, the horizon included', async () => {
    const { fake, client, settings, exportsSent, review } = await setup();
    // #5: lens, curve, mixer, grading, calibration, effects set; Upright off and the full frame (the case of 62 photos on a real run).
    settings[5] = {
      LensProfileEnable: 1,
      ParametricShadows: -8,
      SaturationAdjustmentBlue: -10,
      SplitToningShadowHue: 40,
      SplitToningShadowSaturation: 8,
      BlueSaturation: 18,
      PostCropVignetteAmount: -10,
      PerspectiveUpright: 0
    };
    // #9: a PSD, nothing set on itself; its raw copy #5 holds the edit.
    settings[9] = {};
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { ...READY, panels: undefined } });
    await review([5, 9]);
    const refused = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('No Final taken: 1 of 1 photo(s)');
    expect(refused.text).toContain('Transform left at rest with no reason (panels.transform)');
    expect(refused.text).toContain('Crop left at rest with no reason (panels.crop)');
    expect(refused.text).not.toContain('panels.toneCurve');
    expect(fake.received.filter((entry) => entry.name === 'create_snapshot')).toEqual([]);

    // A Transform reason that says nothing of the alignment is not one; reasons merge panel by panel.
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { transform: 'not needed here' } } })).isError).toBe(false);
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { crop: 'the full frame holds the rider and the kite' } } });
    const vague = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(vague.text).toContain('does not say how the horizon or verticals were checked');
    expect(vague.text).not.toContain('panels.crop)');

    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { transform: 'horizon measured level on the grid (0.1°)' } } });
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 9, value: { ...READY, panels: undefined } });
    const psd = await callTool(client, 'create_snapshot', { ids: [5, 9], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(psd.text).toContain('#9: Lens corrections left at rest');
    expect(psd.text).toContain('names its raw copy in "source"');
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 9, value: { source: 5 } });
    const final = await callTool(client, 'create_snapshot', { ids: [5, 9], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(final.structured).toMatchObject({ finals: [5, 9] });

    // A reason taken away after the Final holds the photo back at export.
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { crop: null } } });
    const out = await callTool(client, 'export_photos', { ids: [5, 9], folder: '2 Publish', parent: PARENT, run: 'Coast 31-07' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('#5: Crop left at rest with no reason (panels.crop)');
    expect(out.text).toContain('#9: Crop left at rest with no reason');
    expect(exportsSent()).toBe(0);

    // Wrong keys or empty reasons are refused when written.
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { horizon: 'level' } } })).text).toContain('wrong: horizon');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { crop: '' } } })).text).toContain('wrong: crop');
    expect((await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 9, value: { source: 1.5 } })).text).toContain('"source" is the id');
  });

  it('counts a panel left as the preset set it like one left at rest', async () => {
    const { fake, client, settings, review } = await setup();
    const preset = { ParametricShadows: -8, SaturationAdjustmentBlue: -10, BlueSaturation: 18, PostCropVignetteAmount: -10, GrainAmount: 12 };
    fake.handlers.get_preset = (payload) =>
      payload.preset === 'Warm Base'
        ? { uuid: 'A1', name: 'Warm Base', group: 'Travel', settings: preset }
        : { error: { code: 'NOT_FOUND', message: `No Develop preset named "${String(payload.preset)}".` } };
    // The curve, mixer, calibration and effects are the preset's; lens, transform, crop and grading are the photo's own.
    settings[5] = { ...preset, LensProfileEnable: 1, PerspectiveUpright: 1, HasCrop: true, CropLeft: 0.1, CropRight: 0.9, CropTop: 0, CropBottom: 1, SplitToningShadowHue: 40, SplitToningShadowSaturation: 8 };
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { ...READY, panels: undefined } });

    // Without a starting preset the gate cannot tell: every panel is "set".
    expect((await review([5])).text).toContain('reviewed; its Final is still to take');

    // Named in the record (or given to review_photos, or applied through the bridge): the four panels need a reason.
    const named = await callTool(client, 'review_photos', { ids: [5], run: 'Coast 31-07', preset: 'Warm Base' });
    expect(named.text).toContain('Tone curve left as the preset "Warm Base" set it with no reason (panels.toneCurve: what this picture needs there, or why the preset\'s values fit it)');
    expect(named.text).toContain('Calibration left as the preset "Warm Base" set it');
    expect(named.text).not.toContain('panels.lens');
    expect((named.structured as { photos: Array<{ ready: boolean; problems: string[] }> }).photos[0]?.problems).toHaveLength(4);
    const refused = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('Effects left as the preset "Warm Base" set it');
    expect(fake.received.filter((entry) => entry.name === 'create_snapshot')).toEqual([]);

    // A reason may say the preset fits; a panel worked for the picture needs none.
    settings[5] = { ...settings[5], ParametricShadows: -14 };
    await callTool(client, 'run_journal', {
      action: 'photo',
      run: 'Coast 31-07',
      photo: 5,
      value: { panels: { colorMixer: 'blue at -10 keeps the sea under the sky', calibration: 'the base blues fit this light', effects: 'vignette -10 and grain 12 fit the frame' } }
    });
    expect((await review([5])).text).toContain('reviewed; its Final is still to take');
    expect((await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' })).isError).toBe(false);

    // A preset that cannot be read is said, and "none" turns the comparison off.
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { preset: 'Gone' } });
    expect((await review([5])).text).toContain('the preset "Gone" its edit started from could not be read');
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { preset: 'none' } });
    expect((await review([5])).text).not.toContain('could not be read');
  });

  it('knows the starting preset from the record, its source, or what the bridge applied', async () => {
    const { fake } = await setup();
    await recordStarted(fake.home, [5, 6], 'Warm Base');
    await recordStarted(fake.home, [6], 'Low Sun');
    expect(readStarted(fake.home)).toEqual({ '5': 'Warm Base', '6': 'Low Sun' });
    const started = readStarted(fake.home);
    expect(startingPresetName({}, started, 5)).toBe('Warm Base');
    expect(startingPresetName({ '5': { preset: 'Other' } }, started, 5)).toBe('Other');
    expect(startingPresetName({ '5': { preset: 'none' } }, started, 5)).toBeUndefined();
    expect(startingPresetName({ '9': { source: 6 } }, started, 9)).toBe('Low Sun');
    expect(startingPresetName({}, started, 7)).toBeUndefined();
    // Both states and the Transform rule, on plain data.
    const preset = { name: 'Warm Base', settings: { PerspectiveUpright: 1, GrainAmount: 12 } };
    const problems = panelProblems({ PerspectiveUpright: 1, GrainAmount: 12, LensProfileEnable: 1 }, { panels: { transform: 'as the preset' } }, undefined, preset);
    expect(problems).toContain('the reason for Transform as the preset "Warm Base" set it does not say how the horizon or verticals were checked (panels.transform)');
    expect(problems.some((line) => line.startsWith('Effects left as the preset "Warm Base" set it with no reason'))).toBe(true);
    expect(problems.some((line) => line.startsWith('Crop left at rest with no reason'))).toBe(true);
  });

  it('holds a tilt over its limit until panels.transform answers the figure', async () => {
    const { client, pictures, review } = await setup();
    // A sea horizon turned 1.2° clockwise.
    const W = 900;
    const H = 600;
    const raw = Buffer.alloc(W * H * 3);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) raw.fill(y < 280 + Math.tan((1.2 * Math.PI) / 180) * (x - W / 2) ? 200 : 75, (y * W + x) * 3, (y * W + x) * 3 + 3);
    }
    pictures[5] = await sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: READY });
    const first = await review([5]);
    expect(first.text).toContain('Tilt: longest level line +1.2° over');
    expect(first.text).toContain('Check: the longest level line');
    expect(first.text).toContain('the measured tilt is over its limit');
    const tilt = (first.structured as { photos: Array<{ measured: { tilt: { horizon: number; over: boolean } } }> }).photos[0]?.measured.tilt;
    expect(tilt?.over).toBe(true);
    expect(Math.abs((tilt?.horizon ?? 0) - 1.2)).toBeLessThanOrEqual(0.1);
    // READY's reason ("horizon level as shot, checked on the grid") names no figure: it does not answer a measure.
    const refused = await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('panels.transform does not answer it');
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { panels: { transform: 'the +1.2° line is the far shore of the bay, which runs away to the right; the sea horizon is hidden' } } });
    expect((await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' })).isError).toBe(false);
    // On plain data: a missing review, a stale one, an answered tilt.
    const measured = { at: '2026-12-07T10:00:00.000Z', digest: 'abc', size: 1000, checks: [], tilt: { lean: -1.4, over: true, findings: ['the upright lines lean -1.4° from plumb'], text: 'Tilt' } };
    expect(measuredProblems({}, 'abc')).toEqual(['no measured review (review_photos with "run": the server measures the render and writes it in the record)']);
    expect(measuredProblems({ measured }, 'def')[0]).toContain('is older than its last Develop write');
    expect(measuredProblems({ measured, panels: { transform: 'verticals fine' } }, 'abc')[0]).toContain('the upright lines lean -1.4° from plumb');
    expect(measuredProblems({ measured, panels: { transform: 'the walls of this lane lean 1.4° themselves, door frames plumb' } }, 'abc')).toEqual([]);
    expect(measuredProblems({ measured }, 'abc', { panels: { transform: 'verticals straightened on the raw copy, 0.2° left' } })).toEqual([]);
  });

  it('reviews any photo without a run, writes nothing, and measures only an exact render', async () => {
    const { fake, client, settings, sources, pictures } = await setup();
    settings[5] = { LensProfileEnable: 1, ParametricShadows: -8 };
    sources[6] = 'cache';
    // #7: a frame of saturated red: the gamut is measured.
    pictures[7] = await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer();
    const out = await callTool(client, 'review_photos', { ids: [5, 6, 7] });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(0);
    expect(out.text).toContain('#5 DSC05.ARW: measured on its exact 1000 px render.');
    expect(out.text).toContain('Panels not decided for this picture');
    expect(out.text).toContain('Transform left at rest with no reason');
    expect(out.text.split('#6')[0]).not.toContain('Tone curve left');
    expect(out.text).not.toContain('names its raw copy');
    expect(out.text).toContain('#6 DSC06.ARW: NOT MEASURED — Lightroom gave its stored preview instead of a render');
    expect(out.text).toContain('measured because saturation reaches 100 %');
    expect(out.text).toContain('2 of 3 photo(s) measured');
    expect(out.text).toContain('nothing was written (no run)');
    const photos = (out.structured as { photos: Array<{ id: number; measured?: { digest: string; gamut?: { over: boolean }; checks: string[] }; error?: string; undecidedPanels?: string[] }> }).photos;
    expect(photos[0]?.measured?.digest).toBe(settingsDigest(settings[5] ?? {}).digest);
    expect(photos[0]?.undecidedPanels?.length).toBeGreaterThan(3);
    expect(photos[1]?.error).toContain('stored preview');
    expect(photos[2]?.measured?.gamut).toBeDefined();
    // One render pass for the three, one 16-bit render for the saturated one; no journal file.
    const renders = fake.received.filter((entry) => entry.name === 'export_previews').map((entry) => entry.payload);
    expect(renders).toHaveLength(2);
    expect(renders[0]).toMatchObject({ ids: [5, 6, 7], maxSize: 1000, mode: 'render' });
    expect(renders[1]).toMatchObject({ ids: [7], format: 'tiff16' });
    expect(existsSync(runsDir(fake.home))).toBe(false);
    expect((await callTool(client, 'review_photos', { ids: [5], run: 'Lisbon' })).text).toContain('No run named "Lisbon"');
    // A second review of an unchanged photo reuses the kept render.
    await callTool(client, 'review_photos', { ids: [5] });
    expect(fake.received.filter((entry) => entry.name === 'export_previews')).toHaveLength(2);
  });
});
