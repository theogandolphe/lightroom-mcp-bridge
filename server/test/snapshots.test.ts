import { describe, expect, it } from 'vitest';
import { callTool, connectMcp, startFake } from './helpers.js';

const ROW = { id: 7, fileName: 'DSC07.ARW', rating: 0, virtualCopy: true, copyName: 'Copy 1' };

describe('snapshot and virtual copy tools', () => {
  it('create_snapshot reports the name used on each photo', async () => {
    const fake = await startFake();
    fake.handlers.create_snapshot = () => ({
      photos: [
        { ...ROW, snapshot: 'Warm try' },
        { ...ROW, id: 8, snapshot: 'Warm try (2)' },
        { ...ROW, id: 9, error: 'Lightroom refused the name' }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_snapshot', { ids: [7, 8, 9], name: '  Warm try ' });
    expect(fake.received.at(-1)?.payload).toEqual({ ids: [7, 8, 9], name: 'Warm try' });
    expect(out.text).toContain('Snapshot created on 2 of 3 photo(s).');
    expect(out.text).toContain('→ "Warm try (2)"');
    expect(out.text).toContain('not created: Lightroom refused the name');
  });

  it('list_snapshots copes with photos without snapshots', async () => {
    const fake = await startFake();
    fake.handlers.list_snapshots = () => ({
      photos: [{ ...ROW, snapshots: [{ id: '12', name: 'Claude – before 2026-12-04 13:49:25' }] }, { ...ROW, id: 8, snapshots: [] }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_snapshots', { ids: [7, 8] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('"Claude – before 2026-12-04 13:49:25"  (id 12)');
    expect(out.text).toContain('No snapshot.');
  });

  it('restore_snapshot asks for a safety snapshot and shows what changed', async () => {
    const fake = await startFake();
    fake.handlers.restore_snapshot = (payload) => ({
      ...ROW,
      snapshot: { id: '12', name: 'Before' },
      safetySnapshot: payload.safetyName,
      method: 'writeAccess',
      changed: true,
      before: { Exposure2012: 0.2, Shadows2012: 50, CropAngle: 0 },
      applied: { Exposure2012: 1.56, Shadows2012: 30, CropAngle: 0 },
      masksBefore: 0,
      masksAfter: 0
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'restore_snapshot', { id: 7, snapshot: 'Before' });
    expect(out.isError).toBe(false);
    const safety = fake.received.at(-1)?.payload.safetyName as string;
    expect(safety).toMatch(/^Claude – before restore \d{4}-\d{2}-\d{2} /);
    expect(out.text).toContain('Restored snapshot "Before".');
    expect(out.text).toContain('Exposure: +0.2 → +1.56');
    expect(out.text).not.toContain('Crop angle');
    expect(out.text).toContain(`saved as snapshot "${safety}"`);
  });

  it('restore_snapshot asks for every known setting and lists all that changed', async () => {
    const fake = await startFake();
    fake.handlers.restore_snapshot = () => ({
      ...ROW,
      snapshot: { id: '12', name: 'Before' },
      changed: false,
      reported: 'changes',
      before: { GrainAmount: 22, SaturationAdjustmentGreen: -30, ToneCurvePV2012: [0, 22, 255, 244] },
      applied: { GrainAmount: 12, SaturationAdjustmentGreen: -35, ToneCurvePV2012: [4, 23, 251, 245] },
      masksBefore: 2,
      masksAfter: 0
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'restore_snapshot', { id: 7, snapshot: 'Before' });
    const keys = fake.received.at(-1)?.payload.reportKeys as string[];
    expect(keys).toEqual(expect.arrayContaining(['Exposure2012', 'GrainAmount', 'SaturationAdjustmentGreen', 'ToneCurvePV2012', 'SplitToningShadowHue', 'CropAngle']));
    expect(out.text).toContain('3 setting(s) changed:');
    expect(out.text).toContain('Grain amount: 22 → 12');
    expect(out.text).toContain('Green saturation: -30 → -35');
    expect(out.text).toContain('Masks: 2 → 0');

    fake.handlers.restore_snapshot = () => ({ ...ROW, snapshot: { id: '12', name: 'Before' }, reported: 'changes', before: [], applied: [], masksBefore: 0, masksAfter: 0 });
    expect((await callTool(client, 'restore_snapshot', { id: 7, snapshot: 'Before' })).text).toContain('Every setting was already the same as in the snapshot.');
  });

  it('restore_snapshot passes on a missing snapshot', async () => {
    const fake = await startFake();
    fake.handlers.restore_snapshot = () => ({ error: { code: 'NOT_FOUND', message: 'No snapshot "x" on this photo. Its snapshots: none.' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'restore_snapshot', { id: 7, snapshot: 'x' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Its snapshots: none. [NOT_FOUND]');
  });

  it('create_virtual_copy returns the new ids and never offers to delete', async () => {
    const fake = await startFake();
    fake.handlers.create_virtual_copy = () => ({ requested: 1, copies: [{ ...ROW, id: 10003, copyName: 'Warm v3', masterId: 10032 }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_virtual_copy', { ids: [10032], name: 'Warm v3' });
    expect(out.text).toContain('1 virtual copy created:');
    expect(out.text).toContain('#10003');
    expect(out.text).toContain('(of #10032)');
    expect(out.text).toContain('remove_from_catalog');
  });

  it('a copy made in the session gets no automatic snapshot, other photos still do', async () => {
    const fake = await startFake();
    fake.handlers.create_virtual_copy = () => ({ requested: 1, copies: [{ ...ROW, id: 10003, copyName: 'Try', masterId: 10032 }] });
    fake.handlers.auto_adjust = (payload) => ({
      snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
      photos: (payload.ids as number[]).map((id) => ({ ...ROW, id, before: { Exposure2012: 0 }, applied: { Exposure2012: 0.3 }, changed: true, waitedMs: 2000 }))
    });
    const client = await connectMcp(fake.home);
    const copy = await callTool(client, 'create_virtual_copy', { ids: [10032], name: 'Try' });
    expect(copy.text).toContain('No automatic "Claude – before" snapshot is taken on these copies');
    await callTool(client, 'auto_tone', { ids: [10003, 7] });
    expect(fake.received.at(-1)?.payload.snapshotIds).toEqual([7]);
  });
});
