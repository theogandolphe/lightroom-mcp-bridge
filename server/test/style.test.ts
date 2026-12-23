import { describe, expect, it } from 'vitest';
import { beyondLevel, levelReport, levelsSummary, maskBeyondLevel, styleLabel } from '../src/style/levels.js';
import { photoLine } from '../src/tools/catalog.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

const BASE = { id: 7, fileName: 'DSC0007.ARW', rating: 0, keywords: [] as string[] };

describe('Claude fields (style, look, notes)', () => {
  it('shows the level and look on photo lines, Polished when empty', () => {
    expect(photoLine({ id: 7, fileName: 'A.ARW', style: 'bold', look: 'Travel 26 - 1 Warm Base v3' })).toContain('[Bold, look “Travel 26 - 1 Warm Base v3”]');
    expect(photoLine({ id: 7, fileName: 'A.ARW' })).not.toContain('[');
    expect(styleLabel(undefined)).toBe('Polished (default)');
    expect(styleLabel('artistic')).toBe('Artistic');
  });

  it('get_photo_info shows the fields, or says they are not loaded yet', async () => {
    const fake = await startFake();
    let loaded = true;
    fake.handlers.get_photo_info = () => ({
      photos: [loaded ? { ...BASE, style: 'natural', notes: 'keep the turquoise', styleFields: true } : { ...BASE, styleFields: false }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_photo_info', { ids: [7] });
    expect(out.text).toContain('Claude style: Natural');
    expect(out.text).toContain('Claude notes: keep the turquoise');
    loaded = false;
    const old = await callTool(client, 'get_photo_info', { ids: [7] });
    expect(old.text).toContain('Claude fields: not loaded in Lightroom yet (reload the plugin)');
  });

  it('list_photos forwards the style filter', async () => {
    const fake = await startFake();
    fake.handlers.list_photos = () => ({ source: { kind: 'selection' }, sourceTotal: 3, total: 1, offset: 0, limit: 50, photos: [{ ...BASE, style: 'bold' }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_photos', { style: 'bold' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ style: 'bold' });
    expect(out.text).toContain('[Bold]');
    const bad = await callTool(client, 'list_photos', { style: 'wild' });
    expect(bad.isError).toBe(true);
  });

  it('set_photo_style writes through set_metadata, with a named undo step', async () => {
    const fake = await startFake();
    fake.handlers.set_metadata = (payload) => ({
      actionName: payload.actionName,
      created: [],
      notFound: [],
      photos: [{ ...BASE, style: payload.style === 'none' ? undefined : payload.style, look: payload.look || undefined, notes: payload.notes || undefined, before: { ...BASE } }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_photo_style', { ids: [7], style: 'bold', look: 'Travel 26 - 1 Warm Base v3', notes: 'sky dramatic' });
    expect(fake.received.at(-1)?.payload).toMatchObject({
      ids: [7],
      style: 'bold',
      look: 'Travel 26 - 1 Warm Base v3',
      notes: 'sky dramatic',
      actionName: 'Claude – style Bold, look “Travel 26 - 1 Warm Base v3”, notes',
      dryRun: false
    });
    expect(out.text).toContain('1 of 1 photo(s) changed');
    expect(out.text).toContain('[Bold, look “Travel 26 - 1 Warm Base v3”]  — notes: sky dramatic');
    expect(out.text).toContain('Level Bold recorded');
    await callTool(client, 'set_photo_style', { ids: [7], style: 'none', look: '' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ style: 'none', look: '', actionName: 'Claude – style cleared, look cleared' });
    const nothing = await callTool(client, 'set_photo_style', { ids: [7] });
    expect(nothing.text).toContain('Give "style", "look" or "notes"');
  });

  it('passes the plugin error when the fields are not loaded', async () => {
    const fake = await startFake();
    fake.handlers.set_metadata = () => ({ error: { code: 'RELOAD_NEEDED', message: 'The Claude fields are not loaded in Lightroom yet: reload the plugin.' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_photo_style', { ids: [7], style: 'bold' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('reload the plugin');
  });
});

describe('creative level bounds', () => {
  it('lists what goes beyond a level, with the default when the field is empty', () => {
    expect(beyondLevel('natural', { Saturation: 30, Vibrance: 8, Clarity2012: -12 })).toEqual(['Saturation +30 (±5)', 'Clarity -12 (±10)']);
    expect(beyondLevel(undefined, { Saturation: 10, PostCropVignetteAmount: -20 })).toEqual(['Vignette -20 (down to -12)']);
    expect(beyondLevel('bold', { SplitToningHighlightSaturation: 30, SplitToningShadowSaturation: 10 })).toEqual(['Color grading saturation +30 (up to +25)']);
    expect(beyondLevel('artistic', { Saturation: 100, Dehaze: 80 })).toEqual([]);
    expect(maskBeyondLevel('natural', { kinds: ['subject'], adjustments: { exposure: 0.5 } })).toEqual(['subject lift +0.5 EV (up to +0.3 EV)']);
    expect(maskBeyondLevel('natural', { kinds: ['sky'], adjustments: { exposure: 0.5, temperature: 12 } })).toEqual(['local Temp +12 (up to +8)']);
    expect(maskBeyondLevel('artistic', { kinds: ['subject'], adjustments: { exposure: 2, temperature: 60 } })).toEqual([]);
  });

  it('groups photos per level in one report line', () => {
    const lines = levelReport([
      { id: 1, style: 'natural', beyond: ['Saturation +30 (±5)'] },
      { id: 2, style: 'natural', beyond: ['Saturation +30 (±5)'] },
      { id: 3, style: undefined, beyond: ['Saturation +30 (±10)'] },
      { id: 4, style: 'bold', beyond: [] }
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Beyond the Natural level on #1, #2: Saturation +30 (±5). Applied anyway');
    expect(lines[1]).toContain('Beyond the Polished level (default: no Claude style set) on #3');
    expect(levelReport([{ id: 1, style: 'natural', beyond: ['x'] }], true)[0]).toContain('It would be applied as asked');
    expect(levelsSummary()).toContain('Natural = as seen');
  });

  it('set_develop_settings applies and reports a value beyond the level', async () => {
    const fake = await startFake();
    withSettings(fake, { 7: { Saturation: 0 }, 8: { Saturation: 0 } });
    const read = fake.handlers.get_develop_settings!;
    const apply = fake.handlers.apply_settings!;
    const styled = (rows: Array<{ id: number }>) => rows.forEach((r) => Object.assign(r, r.id === 7 ? { style: 'natural' } : { style: 'bold' }));
    fake.handlers.get_develop_settings = async (payload, message) => {
      const result = (await read(payload, message)) as { photos: Array<{ id: number }> };
      styled(result.photos);
      return result;
    };
    fake.handlers.apply_settings = async (payload, message) => {
      const result = (await apply(payload, message)) as { photos: Array<{ id: number }> };
      styled(result.photos);
      return result;
    };
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'set_develop_settings', { ids: [7, 8], set: { Saturation: 14 }, dry_run: true });
    expect(dry.text).toContain('Beyond the Natural level on #7: Saturation +14 (±5). It would be applied as asked');
    const out = await callTool(client, 'set_develop_settings', { ids: [7, 8], set: { Saturation: 14 } });
    expect(out.isError).toBeFalsy();
    expect(out.text).toContain('Beyond the Natural level on #7: Saturation +14 (±5). Applied anyway');
    expect(out.text).not.toContain('Beyond the Bold level');
    expect((fake.received.at(-1)?.payload as { items: Array<{ settings: Record<string, unknown> }> }).items[0]?.settings).toEqual({ Saturation: 14 });
    const quiet = await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 0.3 } });
    expect(quiet.text).not.toContain('Beyond the');
  });

  it('mask tools report a subject lift beyond the level', async () => {
    const fake = await startFake();
    serveMasks(fake, [{ ...row(10001), style: 'natural' }, row(10002)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', { ids: [10001, 10002], kind: 'subject', set: { exposure: 0.45 } });
    expect(out.isError).toBeFalsy();
    expect(out.text).toContain('Beyond the Natural level on #10001: subject lift +0.45 EV (up to +0.3 EV)');
    expect(out.text).toContain('Beyond the Polished level (default: no Claude style set) on #10002: subject lift +0.45 EV (up to +0.4 EV)');
  });

  it('the server instructions explain the levels', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    expect(client.getInstructions()).toContain('Creative levels');
    expect(client.getInstructions()).toContain('Bold = punchy');
  });
});
