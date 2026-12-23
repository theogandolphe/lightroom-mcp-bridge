import { describe, expect, it } from 'vitest';
import { parseMasks, type Raw, structureOf } from '../src/masks/model.js';
import { maskWarnings, quoted } from '../src/tools/mask-edit.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';

describe('set_mask_adjustments', () => {
  it('changes only the asked keys of the asked mask, with the structure check and a named step', async () => {
    const fake = await startFake();
    const original = row(10002);
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_mask_adjustments', {
      ids: [10002],
      mask: 2,
      set: { exposure: -0.3, dehaze: 10 },
      adjust: { shadows: 5 },
      name: 'Claude "linear"'
    });
    expect(out.isError).toBe(false);
    expect(writes).toHaveLength(1);
    const sent = writes[0] as { items: Array<{ id: number; masks: Raw[]; expect: unknown }>; historyName: string; snapshotIds: number[] };
    expect(sent.items[0]?.expect).toEqual(structureOf(original.maskTable));
    expect(sent.snapshotIds).toEqual([10002]);
    expect(sent.historyName).toBe("Claude – mask “Claude 'linear'”: Exposure -0.30 EV, Shadows +5, Dehaze +10, renamed from “Mask 2”");
    expect(sent.historyName).not.toContain('"');
    const masks = sent.items[0]?.masks ?? [];
    original.maskTable.forEach((correction, index) => {
      if (index !== 1) expect(masks[index]).toEqual(correction);
    });
    expect(masks[1]).toEqual({
      ...original.maskTable[1],
      LocalExposure2012: -0.075,
      LocalDehaze: 0.1,
      LocalShadows2012: 0.05,
      CorrectionName: 'Claude "linear"'
    });
    expect(out.text).toContain('2. "Claude "linear"" — linear gradient');
    expect(out.text).toContain('Snapshot "Claude – before');

    // second write in the same session: no new snapshot
    const again = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 'Claude "linear"', amount: 250 });
    expect(again.isError).toBe(false);
    expect(writes[1]).not.toHaveProperty('snapshotIds');
    expect((writes[1] as { items: Array<{ masks: Raw[] }> }).items[0]?.masks[1]?.CorrectionAmount).toBe(2);
    expect(again.text).toContain('Clamped to the slider limits: amount 250 → 200');
  });

  it('works on several photos by name, relative to each photo, with clamps and warnings', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_mask_adjustments', { ids: [10002, 10001], mask: 'Mask 1', adjust: { exposure: 1 }, set: { shadows: 150 } });
    expect(out.isError).toBe(false);
    const items = (writes[0] as { items: Array<{ masks: Raw[] }> }).items;
    expect(parseMasks(items[0]?.masks)[0]?.adjustments.exposure).toBeCloseTo(1.35, 6);
    expect(parseMasks(items[1]?.masks)[0]?.adjustments.exposure).toBeCloseTo(1.2, 6);
    expect(parseMasks(items[1]?.masks)[0]?.adjustments.shadows).toBe(100);
    expect(out.text).toContain('Shadows 150 → 100');
    expect(out.text).toContain('on a subject mask is strong');
  });

  it('refuses before writing anything when a photo lacks the mask, or when nothing is asked', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const missing = await callTool(client, 'set_mask_adjustments', { ids: [10002, 10001], mask: 'Mask 3', set: { exposure: 0.1 } });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Photo #10001: No mask "Mask 3"');
    const nothing = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 1 });
    expect(nothing.text).toContain('Nothing to change');
    const unknown = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 1, set: { vibrance: 10 } });
    expect(unknown.text).toContain('Unknown mask adjustment "vibrance"');
    const both = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 1, set: { exposure: 0.1 }, adjust: { exposure: 0.1 } });
    expect(both.text).toContain('either in "set" or in "adjust"');
    const dry = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 1, set: { exposure: 0.1 }, dry_run: true });
    expect(dry.text).toContain('Dry run');
    expect(writes).toEqual([]);
  });

  it('refuses a photo Lightroom is computing on', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [{ ...row(10002), available: false }]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 1, set: { exposure: 0.1 } });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('computing an AI edit on #10002');
    expect(writes).toEqual([]);
  });
});

describe('delete_mask', () => {
  it('sends every other mask unchanged', async () => {
    const fake = await startFake();
    const original = row(10001);
    const { writes } = serveMasks(fake, [row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'delete_mask', { id: 10001, mask: 'Claude AI test Inverted' });
    expect(out.isError).toBe(false);
    const sent = writes[0] as { items: Array<{ masks: Raw[] }>; historyName: string };
    expect(sent.items[0]?.masks).toEqual(original.maskTable.filter((c) => c.CorrectionName !== 'Claude AI test Inverted'));
    expect(sent.historyName).toBe('Claude – delete mask “Claude AI test Inverted”');
    expect(out.text).toContain('4 masks left');
    const dry = await callTool(client, 'delete_mask', { id: 10001, mask: 1, dry_run: true });
    expect(dry.text).toContain('Dry run');
    expect(writes).toHaveLength(1);
  });
});

describe('update_ai_masks', () => {
  it('updates only the photos Lightroom flags', async () => {
    const fake = await startFake();
    serveMasks(fake, [{ ...row(10002), ai: { needsUpdate: true } }, row(10001)]);
    const asked: Array<Record<string, unknown>> = [];
    fake.handlers.mask_update_ai = (payload) => {
      asked.push(payload);
      return { photos: [{ ...row(10002), ai: { needsUpdate: false }, aiUpdate: { updated: true, ms: 2300 } }], historyName: payload.historyName, snapshots: 1 };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'update_ai_masks', { ids: [10002, 10001] });
    expect(out.isError).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ ids: [10002], snapshotIds: [10002] });
    expect(out.text).toContain('AI masks updated in 2.3 s');
    expect(out.text).toContain('#10001');
    expect(out.text).toContain('up to date');
    expect(out.structured?.updated).toEqual([10002]);
  });
});

describe('helpers', () => {
  it('keeps double quotes out of history names', () => {
    expect(quoted('Sky "dark"')).toBe("“Sky 'dark'”");
  });

  it('warns on a strong subject lift and a warm local temperature only', () => {
    const subject = parseMasks(row(10002).maskTable)[0];
    const linear = parseMasks(row(10002).maskTable)[1];
    if (!subject || !linear) throw new Error('fixture');
    expect(maskWarnings(subject, { exposure: 1.2 })).toHaveLength(1);
    expect(maskWarnings(linear, { exposure: 1.2 })).toHaveLength(0);
    expect(maskWarnings(linear, { temperature: 20 })[0]).toContain('orange');
  });

  it('reports a skin mask desaturated past −10, and no other mask', () => {
    const face = { name: 'Face', components: [{ kind: 'face_skin' }] } as unknown as Parameters<typeof maskWarnings>[0];
    const body = { name: 'Arms', components: [{ kind: 'body_skin' }] } as unknown as Parameters<typeof maskWarnings>[0];
    const water = { name: 'Sea', components: [{ kind: 'water' }] } as unknown as Parameters<typeof maskWarnings>[0];
    expect(maskWarnings(face, { saturation: -10 })).toEqual([]);
    expect(maskWarnings(face, { saturation: -18 })[0]).toContain('on the skin mask "Face" is past -10');
    expect(maskWarnings(face, { saturation: -18 })[0]).toContain('Applied as asked.');
    expect(maskWarnings(body, { saturation: -12 })).toHaveLength(1);
    expect(maskWarnings(water, { saturation: -18 })).toEqual([]);
  });

  it('counts the point color samples of a skin mask in the −10 floor (Travel 2026 v3, #10022)', () => {
    const face = { name: 'Face', components: [{ kind: 'face_skin' }] } as unknown as Parameters<typeof maskWarnings>[0];
    const water = { name: 'Sea', components: [{ kind: 'water' }] } as unknown as Parameters<typeof maskWarnings>[0];
    const total = maskWarnings(face, { saturation: -10 }, {}, [-35, -28]);
    expect(total).toHaveLength(1);
    expect(total[0]).toContain('a point color sample at -35 on the skin mask "Face" cut the skin by -45 in total, past -10');
    expect(total[0]).toContain('lips, beard and brows');
    expect(maskWarnings(face, { saturation: 0 }, {}, [-8])).toEqual([]);
    expect(maskWarnings(face, { saturation: -10 }, {}, [0, 20])).toEqual([]);
    expect(maskWarnings(water, { saturation: -10 }, {}, [-35])).toEqual([]);
  });
});
