import { describe, expect, it } from 'vitest';
import { callTool, connectMcp, startFake } from './helpers.js';

const ROW = { id: 7, fileName: 'DSC07.ARW', rating: 0, virtualCopy: true };

describe('auto and reset tools', () => {
  it('auto_tone reports the values Lightroom chose and snapshots first', async () => {
    const fake = await startFake();
    fake.handlers.auto_adjust = (payload) => ({
      snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
      photos: [{ ...ROW, before: { Exposure2012: 0, Shadows2012: 0, Vibrance: 0 }, applied: { Exposure2012: 0.42, Shadows2012: 31, Vibrance: 0 }, changed: true, waitedMs: 2250 }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'auto_tone', { ids: [7] });
    expect(out.isError).toBe(false);
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7], kind: 'tone', snapshotIds: [7] });
    expect(out.text).toContain('Exposure: 0 → +0.42');
    expect(out.text).toContain('Shadows: 0 → +31');
    expect(out.text).not.toContain('Vibrance');
    expect(out.text).toContain('Snapshot "Claude – before');

    await callTool(client, 'auto_white_balance', { ids: [7] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ kind: 'whiteBalance' });
    expect(fake.received.at(-1)?.payload.snapshotIds).toBeUndefined();
  });

  it('auto tools take at most 5 photos and say when nothing changed', async () => {
    const fake = await startFake();
    fake.handlers.auto_adjust = () => ({ photos: [{ ...ROW, before: { Temperature: 5500 }, applied: { Temperature: 5500 }, changed: false }] });
    const client = await connectMcp(fake.home);
    const many = await callTool(client, 'auto_tone', { ids: [1, 2, 3, 4, 5, 6] });
    expect(many.isError).toBe(true);
    const same = await callTool(client, 'auto_white_balance', { ids: [7] });
    expect(same.text).toContain('No change');
  });

  it('reset_settings by group writes the default values through apply_settings', async () => {
    const fake = await startFake();
    fake.handlers.apply_settings = (payload) => {
      const items = payload.items as Array<{ id: number; settings: Record<string, unknown> }>;
      return { historyName: payload.historyName, snapshots: 1, settled: true, photos: items.map((i) => ({ ...ROW, id: i.id, before: {}, applied: i.settings })) };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'reset_settings', { ids: [7], groups: ['effects'], keys: ['Dehaze', 'Point curve'] });
    expect(out.isError).toBe(false);
    const payload = fake.received.at(-1)?.payload as { items: Array<{ settings: Record<string, unknown> }>; historyName: string };
    expect(payload.historyName).toBe('Claude – reset effects, Dehaze, Point curve');
    expect(payload.items[0]?.settings).toMatchObject({ GrainAmount: 0, GrainSize: 25, PostCropVignetteAmount: 0, Dehaze: 0, ToneCurvePV2012: [0, 0, 255, 255] });

    const wb = await callTool(client, 'reset_settings', { ids: [7], groups: ['whiteBalance'] });
    expect(wb.isError).toBe(true);
    expect(wb.text).toContain('Nothing in these groups');
    const temp = await callTool(client, 'reset_settings', { ids: [7], keys: ['Temperature'] });
    expect(temp.text).toContain('has no default value');
  });

  it('reset_settings all goes through the Develop module, 5 photos at most', async () => {
    const fake = await startFake();
    fake.handlers.reset_all = () => ({ snapshots: 1, photos: [{ ...ROW, before: { Exposure2012: 1.5, Dehaze: 12 }, applied: { Exposure2012: 0, Dehaze: 0 }, masks: 0 }] });
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'reset_settings', { ids: [7], all: true, dry_run: true });
    expect(dry.text).toContain('Dry run');
    expect(fake.names()).toEqual([]);
    const out = await callTool(client, 'reset_settings', { ids: [7], all: true });
    expect(out.text).toContain('1 photo(s) fully reset');
    expect(out.text).toContain('Exposure: +1.5 → 0');
    for (const args of [{ ids: [1, 2, 3, 4, 5, 6], all: true }, { ids: [7] }, { ids: [7], all: true, keys: ['Dehaze'] }]) {
      expect((await callTool(client, 'reset_settings', args)).isError, JSON.stringify(args)).toBe(true);
    }
  });
});
