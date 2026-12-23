import { describe, expect, it } from 'vitest';
import { gradingLabels, isOutputKey, renderedKind } from '../src/tools/rendered.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings, type Store } from './settings-store.js';

/** Photo 1 is a raw copy, 2 a PSD, 3 a TIFF. */
const FILES: Record<number, string> = { 1: 'DSC02001.ARW', 2: 'DSC02001-Edit.psd', 3: 'DSC02004-Edit.tif' };

function serve(fake: FakeLightroom): { store: Store; history: string[] } {
  const store: Store = {
    1: { Exposure2012: 0.4, Contrast2012: 20, Vibrance: 15, GrainAmount: 12, PostCropVignetteAmount: -10 },
    2: { Exposure2012: 0, Contrast2012: 0, Vibrance: 0, GrainAmount: 0, PostCropVignetteAmount: 0 },
    3: { Exposure2012: 0, Contrast2012: 0, Vibrance: 0, GrainAmount: 0, PostCropVignetteAmount: 0 }
  };
  const log = withSettings(fake, store);
  const read = fake.handlers.get_develop_settings;
  fake.handlers.get_develop_settings = async (payload, message) => {
    const out = (await read?.(payload, message)) as { photos?: Array<{ id: number; fileName?: string }> };
    for (const photo of out.photos ?? []) photo.fileName = FILES[photo.id] ?? photo.fileName;
    return out;
  };
  return { store, history: log.history };
}

const writes = (fake: FakeLightroom) => fake.received.filter((m) => ['apply_settings', 'apply_preset', 'paste_settings', 'mask_write'].includes(m.name)).length;

describe('a grade on a rendered file', () => {
  it('knows a PSD or TIFF from a raw, and the output settings from a grade', () => {
    expect(renderedKind('DSC02001-Edit.psd')).toBe('PSD');
    expect(renderedKind('big.PSB')).toBe('PSD');
    expect(renderedKind('scan.tiff')).toBe('TIFF');
    expect(renderedKind('scan.TIF')).toBe('TIFF');
    expect(renderedKind('DSC02001.ARW')).toBeUndefined();
    expect(renderedKind('DSC02001.dng')).toBeUndefined();
    expect(renderedKind('DSC02001.jpg')).toBeUndefined();
    expect(renderedKind(undefined)).toBeUndefined();
    expect(isOutputKey('GrainAmount')).toBe(true);
    expect(isOutputKey('PostCropVignetteAmount')).toBe(true);
    expect(isOutputKey('Exposure2012')).toBe(false);
    expect(gradingLabels(['GrainAmount', 'PostCropVignetteMidpoint', 'Exposure2012', 'Vibrance'])).toEqual(['Exposure', 'Vibrance']);
  });

  it('set_develop_settings: refused on a PSD and a TIFF by name, nothing written; vignette and grain pass; a raw is untouched by the rule', async () => {
    const fake = await startFake();
    const { store } = serve(fake);
    const client = await connectMcp(fake.home, { renderedGuard: true });

    const psd = await callTool(client, 'set_develop_settings', { ids: [1, 2], set: { Exposure: 0.3, Grain: 10 } });
    expect(psd.isError).toBe(true);
    expect(psd.text).toContain('nothing was written');
    expect(psd.text).toContain('#2 DSC02001-Edit.psd is a PSD');
    expect(psd.text).toContain('not Exposure');
    expect(psd.text).not.toContain('Grain amount');
    expect(psd.text).toContain('Change the raw copy, then export a new PSD.');
    expect(psd.text).not.toContain('#1');

    const tiff = await callTool(client, 'set_develop_settings', { ids: [3], adjust: { Vibrance: 5 } });
    expect(tiff.isError).toBe(true);
    expect(tiff.text).toContain('#3 DSC02004-Edit.tif is a TIFF');
    expect(tiff.text).toContain('export a new TIFF');
    expect(writes(fake)).toBe(0);
    expect(store[1]?.Exposure2012).toBe(0.4);

    const output = await callTool(client, 'set_develop_settings', { ids: [2, 3], set: { Vignette: -8, Grain: 10 } });
    expect(output.isError).toBe(false);
    expect(store[2]).toMatchObject({ PostCropVignetteAmount: -8, GrainAmount: 10 });

    const raw = await callTool(client, 'set_develop_settings', { ids: [1], set: { Exposure: 0.5 } });
    expect(raw.isError).toBe(false);
    expect(store[1]?.Exposure2012).toBe(0.5);
  });

  it('a reset still takes a second grade off a PSD', async () => {
    const fake = await startFake();
    const { store } = serve(fake);
    (store[2] as Record<string, unknown>).Contrast2012 = 25;
    const client = await connectMcp(fake.home, { renderedGuard: true });
    const out = await callTool(client, 'reset_settings', { ids: [2], groups: ['tone'] });
    expect(out.isError).toBe(false);
    expect(store[2]?.Contrast2012).toBe(0);
  });

  it('apply_preset, sync_settings, paste_settings and apply_look are refused on a PSD before any write', async () => {
    const fake = await startFake();
    serve(fake);
    fake.handlers.get_preset = () => ({ uuid: 'u1', name: 'Base', folder: 'Travel', user: true, settings: { Contrast2012: 10, GrainAmount: 12 } });
    fake.handlers.apply_preset = () => ({ error: { code: 'INTERNAL', message: 'the preset must not be applied' } });
    fake.handlers.paste_settings = (payload) => ({ pasted: true, changed: 0, actionName: payload.actionName, photos: [] });
    const client = await connectMcp(fake.home, { renderedGuard: true });

    const preset = await callTool(client, 'apply_preset', { ids: [2], preset: 'Base' });
    expect(preset.isError).toBe(true);
    expect(preset.text).toContain('The preset "Base": nothing was written');
    expect(preset.text).toContain('is a PSD');
    expect(preset.text).toContain('not Contrast');

    const sync = await callTool(client, 'sync_settings', { from: 1, to: [2, 3] });
    expect(sync.isError).toBe(true);
    expect(sync.text).toContain('are PSD or TIFF files');
    expect(sync.text).toContain('Change the raw copy, then export a new PSD.');

    const paste = await callTool(client, 'paste_settings', { ids: [2], from: 1, groups: ['basic', 'effects'] });
    expect(paste.isError).toBe(true);
    expect(paste.text).toContain('not basic');
    const pasteOutput = await callTool(client, 'paste_settings', { ids: [2], from: 1, groups: ['effects'] });
    expect(pasteOutput.isError).toBe(false);

    const look = await callTool(client, 'apply_look', { ids: [2], look: 'airy-cycladic' });
    expect(look.isError).toBe(true);
    expect(look.text).toContain('is a PSD');
    expect(fake.received.filter((m) => ['apply_settings', 'apply_preset'].includes(m.name))).toHaveLength(0);
  });

  it('edit_photo says it before any part is written; a crop alone passes the check', async () => {
    const fake = await startFake();
    serve(fake);
    const client = await connectMcp(fake.home, { renderedGuard: true });
    const out = await callTool(client, 'edit_photo', { id: 2, set: { Exposure: 0.2, Grain: 8 }, upright: 'level', masks: [{ kind: 'sky', set: { exposure: -0.3 } }] });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('This recipe: nothing was written');
    expect(out.text).toContain('Upright');
    expect(out.text).toContain('Exposure');
    expect(out.text).toContain('masks');
    expect(writes(fake)).toBe(0);
  });

  it('a mask is refused on a PSD; deleting one is not; with the guard off nothing is refused', async () => {
    const fake = await startFake();
    const psd = { ...row(10001), fileName: 'DSC02003-Edit.psd' };
    const { writes: maskWrites } = serveMasks(fake, [psd]);
    const client = await connectMcp(fake.home, { renderedGuard: true });
    const made = await callTool(client, 'create_mask', { ids: [10001], kind: 'linear', from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.4 }, set: { exposure: -0.6 } });
    expect(made.isError).toBe(true);
    expect(made.text).toContain('#10001 DSC02003-Edit.psd is a PSD');
    expect(made.text).toContain('a mask and its adjustments');
    expect(maskWrites).toHaveLength(0);
    const gone = await callTool(client, 'delete_mask', { id: 10001, mask: 1 });
    expect(gone.isError).toBe(false);
    expect(maskWrites).toHaveLength(1);

    const open = await startFake();
    const { store } = serve(open);
    const off = await connectMcp(open.home);
    const out = await callTool(off, 'set_develop_settings', { ids: [2], set: { Exposure: 0.3 } });
    expect(out.isError).toBe(false);
    expect(store[2]?.Exposure2012).toBe(0.3);
  });
});
