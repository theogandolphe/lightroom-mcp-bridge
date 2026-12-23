import { describe, expect, it } from 'vitest';
import { callTool, connectMcp, startFake } from './helpers.js';
import { ROW, withSettings, type Store } from './settings-store.js';


describe('develop tools', () => {
  it('are announced as read-only or as undoable writes', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get('get_develop_settings')?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get('get_param_range')?.annotations?.readOnlyHint).toBe(true);
    const write = byName.get('set_develop_settings');
    expect(write?.annotations?.readOnlyHint).toBe(false);
    expect(write?.annotations?.destructiveHint).toBe(false);
    expect(write?.description).toContain('must not touch Lightroom');
  });

  it('get_develop_settings groups the settings and hides sliders at their default', async () => {
    const fake = await startFake();
    withSettings(fake, {
      7: { Exposure2012: 0.5, Contrast2012: 0, Shadows2012: 35, SaturationAdjustmentOrange: -10, WhiteBalance: 'As Shot', Mystery: 3 }
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_develop_settings', { ids: [7] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('#7  DSC07.ARW');
    expect(out.text).toContain('Exposure: Exposure +0.5');
    expect(out.text).toContain('Tone: Shadows +35');
    expect(out.text).toContain('Color mixer: Orange saturation -10');
    expect(out.text).not.toContain('Contrast');
    expect(out.text).not.toContain('Mystery');
    const photo = (out.structured?.photos as Array<{ settings: Record<string, Record<string, unknown>> }>)[0]!;
    expect(photo.settings.tone).toEqual({ Contrast2012: 0, Shadows2012: 35 });
    expect(photo.settings.other).toBeUndefined();

    const some = await callTool(client, 'get_develop_settings', { ids: [7], keys: ['Contrast', 'Dehaze'] });
    expect(fake.received.at(-1)?.payload.keys).toEqual(['Contrast2012', 'Dehaze']);
    expect(some.text).toContain('Tone: Contrast 0');

    const other = await callTool(client, 'get_develop_settings', { ids: [7], groups: ['other'] });
    expect(other.text).toContain('Other: Mystery 3');
  });

  it('get_param_range answers without calling Lightroom', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const one = await callTool(client, 'get_param_range', { name: 'exposure' });
    expect(one.text).toContain('Exposure2012 (Exposure): -5 to 5, default 0');
    expect(one.structured).toMatchObject({ key: 'Exposure2012', group: 'exposure', min: -5, max: 5 });
    const group = await callTool(client, 'get_param_range', { group: 'calibration' });
    expect(group.text).toContain('RedHue (Calibration red hue): -100 to 100');
    const unknown = await callTool(client, 'get_param_range', { name: 'Expozure' });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('Exposure2012');
    expect(fake.names()).toEqual([]);
  });

  it('set_develop_settings writes absolute values, clamps, snapshots once and reports the readback', async () => {
    const fake = await startFake();
    const store: Store = { 7: { Exposure2012: 1, Shadows2012: 0 } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);

    const out = await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 7, Shadows: 20 } });
    expect(out.isError).toBe(false);
    expect(store[7]).toEqual({ Exposure2012: 5, Shadows2012: 20 });
    expect(fake.names()).toEqual(['hello', 'apply_settings']);
    expect(log.history).toEqual(['Claude – Exposure +5, Shadows +20']);
    expect(log.snapshots).toHaveLength(1);
    expect(log.snapshots[0]?.ids).toEqual([7]);
    expect(log.snapshots[0]?.name).toMatch(/^Claude – before \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(out.text).toContain('1 photo(s) changed — history step "Claude – Exposure +5, Shadows +20"');
    expect(out.text).toContain('Exposure: +1 → +5');
    expect(out.text).toContain('Clamped to the slider limits: Exposure +7 → +5 (range -5 to 5)');
    expect(out.text).toContain('Snapshot "Claude – before');
    expect(out.text).toContain('Ctrl+Z');

    await callTool(client, 'set_develop_settings', { ids: [7], set: { Contrast: 10 } });
    expect(log.snapshots).toHaveLength(1);
    expect(fake.received.at(-1)?.payload.snapshotIds).toBeUndefined();
  });

  it('set_develop_settings applies relative changes photo by photo', async () => {
    const fake = await startFake();
    const store: Store = { 1: { Exposure2012: 0.2, Shadows2012: 90 }, 2: { Exposure2012: -1, Shadows2012: 10 } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_develop_settings', { ids: [1, 2], adjust: { Exposure: 0.3, Shadows: 20 }, set: { Dehaze: 8 } });
    expect(out.isError).toBe(false);
    expect(store[1]).toEqual({ Exposure2012: 0.5, Shadows2012: 100, Dehaze: 8 });
    expect(store[2]).toEqual({ Exposure2012: -0.7, Shadows2012: 30, Dehaze: 8 });
    expect(fake.names()).toEqual(['hello', 'get_develop_settings', 'apply_settings']);
    expect(log.history[0]).toBe('Claude – Dehaze +8, Exposure by +0.3, Shadows by +20');
    expect(out.text).toContain('Shadows +110 → +100');
  });

  it('dry_run reports the changes and writes nothing', async () => {
    const fake = await startFake();
    const store: Store = { 7: { Exposure2012: 1 } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 0.25 }, dry_run: true });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Dry run: nothing was written');
    expect(out.text).toContain('Exposure: +1 → +0.25');
    expect(store[7]).toEqual({ Exposure2012: 1 });
    expect(fake.names()).toEqual(['hello', 'get_develop_settings']);
    expect(log.snapshots).toEqual([]);
    // The dry run does not count as the first write of the session.
    await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 0.25 } });
    expect(log.snapshots).toHaveLength(1);
  });

  it('flags a value Lightroom did not keep', async () => {
    const fake = await startFake();
    withSettings(fake, { 7: { Exposure2012: 0 } });
    const apply = fake.handlers.apply_settings!;
    fake.handlers.apply_settings = async (payload, message) => {
      const result = (await apply(payload, message)) as { photos: Array<{ applied: Record<string, unknown> }>; settled: boolean };
      result.photos[0]!.applied.Exposure2012 = 0.1;
      result.settled = false;
      return result;
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 0.5 } });
    expect(out.text).toContain('Exposure: 0 → +0.1  (requested +0.5: Lightroom kept another value)');
    expect(out.text).toContain('1 photo(s) do not show exactly the requested values');
  });

  it('refuses bad requests before calling Lightroom', async () => {
    const fake = await startFake();
    withSettings(fake, { 7: {} });
    const client = await connectMcp(fake.home);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ids: [7] }, /Nothing to change/],
      [{ ids: [7], set: { Expozure: 1 } }, /Unknown Develop setting/],
      [{ ids: [7], set: { Exposure: 1 }, adjust: { Exposure: 1 } }, /not both/],
      [{ ids: [7], set: { CropAngle: 2 } }, /set_crop/],
      [{ ids: [7], adjust: { WhiteBalance: 1 } }, /not a slider/]
    ];
    for (const [args, pattern] of cases) {
      const out = await callTool(client, 'set_develop_settings', args);
      expect(out.isError, JSON.stringify(args)).toBe(true);
      expect(out.text).toMatch(pattern);
    }
    expect(fake.names()).toEqual([]);
    const missing = await callTool(client, 'set_develop_settings', { ids: [99], adjust: { Exposure: 1 } });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('NOT_FOUND');
  });
});
