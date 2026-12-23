import { describe, expect, it } from 'vitest';
import { copyComponent } from '../src/masks/copy.js';
import { linearFromTable, maskFrame } from '../src/masks/geometry.js';
import { findMask, invertComponents, parseMasks, type Raw } from '../src/masks/model.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';

const flags = (c: Raw): string => `${c.MaskBlendMode}/${c.MaskValue}/${c.MaskInverted ? 'inv' : '-'}`;

describe('invertComponents (De Morgan, as Lightroom 15.6 writes it)', () => {
  it("matches Lightroom's invertMask on sky ∩ subject", () => {
    // captured: before sky 0/1/- | subject 1/0/inv  →  after sky 0/1/inv | subject 0/1/inv
    const before: Raw[] = [
      { What: 'Mask/Image', MaskSubType: 2, MaskBlendMode: 0, MaskValue: 1, MaskInverted: false },
      { What: 'Mask/Image', MaskSubType: 1, MaskBlendMode: 1, MaskValue: 0, MaskInverted: true }
    ];
    const after = invertComponents(before);
    expect(after.map(flags)).toEqual(['0/1/inv', '0/1/inv']);
    expect(invertComponents(after)).toEqual(before);
  });

  it('turns add into subtract and subtract into add', () => {
    const masks = parseMasks(row(10001).maskTable);
    const mask = findMask(masks, 'Mask 2'); // background − sky
    const [inverted] = parseMasks([{ ...mask.raw, CorrectionMasks: invertComponents(mask.components.map((c) => c.raw)) }]);
    expect(inverted?.components.map((c) => [c.kind, c.op, c.inverted])).toEqual([
      ['background', 'add', true],
      ['sky', 'add', false]
    ]);
  });
});

describe('invert_mask and combine_mask', () => {
  it('inverts only the asked mask', async () => {
    const fake = await startFake();
    const original = row(10001);
    const { writes } = serveMasks(fake, [row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'invert_mask', { ids: [10001], mask: 'Mask 2' });
    expect(out.isError).toBe(false);
    const sent = (writes[0] as { items: Array<{ masks: Raw[] }>; historyName: string });
    expect(sent.historyName).toBe('Claude – invert mask “Mask 2”');
    const masks = sent.items[0]?.masks ?? [];
    expect(masks.slice(0, 4)).toEqual(original.maskTable.slice(0, 4));
    expect(out.text).toContain('"Mask 2" — background (inverted) + sky.');
  });

  it('appends a component with the asked operation, other masks untouched', async () => {
    const fake = await startFake();
    const original = row(10002);
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'combine_mask', {
      ids: [10002],
      mask: 1,
      op: 'subtract',
      kind: 'radial',
      center: { x: 0.5, y: 0.2 },
      size: { w: 0.3, h: 0.3 }
    });
    expect(out.isError).toBe(false);
    const sent = writes[0] as { items: Array<{ masks: Raw[] }>; historyName: string; updateAI: boolean };
    expect(sent.historyName).toBe('Claude – mask “Mask 1” − radial');
    expect(sent.updateAI).toBe(false);
    const masks = sent.items[0]?.masks ?? [];
    expect(masks.slice(1)).toEqual(original.maskTable.slice(1));
    const components = masks[0]?.CorrectionMasks as Raw[];
    expect(components).toHaveLength(2);
    expect(components[0]).toEqual((original.maskTable[0]?.CorrectionMasks as Raw[])[0]);
    expect(components[1]).toMatchObject({ What: 'Mask/CircularGradient', MaskBlendMode: 1, MaskValue: 0, MaskInverted: false });
    expect(out.text).toContain('"Mask 1" — subject − radial gradient centered (0.50, 0.20)');

    const ai = await callTool(client, 'combine_mask', { ids: [10002], mask: 'Mask 1', op: 'intersect', kind: 'sky' });
    expect(ai.isError).toBe(false);
    expect((writes[1] as { updateAI: boolean }).updateAI).toBe(true);
    expect(ai.text).toContain('∩ sky');
    expect(ai.text).toContain('Computed by Lightroom');
    const people = await callTool(client, 'combine_mask', { ids: [10002], mask: 1, op: 'add', kind: 'people' });
    expect(people.text).toContain('Masking > People');
  });
});

describe('copy_masks', () => {
  it('copies with fresh ids, AI masks to recompute, gradients at the same preview place', async () => {
    const fake = await startFake();
    const source = row(10002);
    const target = row(10001);
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'copy_masks', { from: 10002, to: [10001], masks: [1, 'Mask 2', 2, 4] });
    expect(out.isError).toBe(false);
    const sent = writes[0] as { items: Array<{ masks: Raw[] }>; historyName: string; updateAI: boolean };
    expect(sent.updateAI).toBe(true);
    expect(sent.historyName).toBe('Claude – masks from #10002: “Mask 1”, “Mask 2”, “Mask 4”');
    const masks = sent.items[0]?.masks ?? [];
    expect(masks.slice(0, 5)).toEqual(target.maskTable);
    const [subject, linear, brush] = masks.slice(5);
    const src = source.maskTable;
    expect(subject?.CorrectionID).not.toBe(src[0]?.CorrectionID);
    expect(subject?.LocalExposure2012).toBe(src[0]?.LocalExposure2012);
    const ai = (subject?.CorrectionMasks as Raw[])[0] as Raw;
    expect(ai).not.toHaveProperty('MaskDigest');
    expect(ai).not.toHaveProperty('InputDigest');
    expect(ai).toMatchObject({ What: 'Mask/Image', MaskSubType: 1, MaskName: 'Subject 1' });
    expect(ai.MaskID).not.toBe((src[0]?.CorrectionMasks as Raw[])[0]?.MaskID);
    // the linear gradient reads at the same preview place on both photos (different frames)
    const before = linearFromTable(maskFrame(source as never), (src[1]?.CorrectionMasks as Raw[])[0] as Raw);
    const after = linearFromTable(maskFrame(target as never), (linear?.CorrectionMasks as Raw[])[0] as Raw);
    expect(after.from[0]).toBeCloseTo(before.from[0], 3);
    expect(after.to[1]).toBeCloseTo(before.to[1], 3);
    expect(brush?.CorrectionMasks).not.toEqual(src[3]?.CorrectionMasks); // fresh ids inside the stroke group too
    expect(JSON.stringify(brush?.CorrectionMasks).replace(/"Mask(Sync)?ID":"[^"]+"/g, '')).toBe(
      JSON.stringify(src[3]?.CorrectionMasks).replace(/"Mask(Sync)?ID":"[^"]+"/g, '')
    );
    expect(out.text).toContain('Brush strokes kept their place');
    expect(out.text).toContain('AI masks computed by Lightroom in 2.0 s');
  });

  it('refuses a source in the targets, and AI masks on more than 5 photos', async () => {
    const fake = await startFake();
    const many = [1, 2, 3, 4, 5, 6].map((id) => ({ ...row(10001), id }));
    const { writes } = serveMasks(fake, [row(10002), ...many]);
    const client = await connectMcp(fake.home);
    const self = await callTool(client, 'copy_masks', { from: 10002, to: [10002] });
    expect(self.text).toContain('cannot receive its own masks');
    const tooMany = await callTool(client, 'copy_masks', { from: 10002, to: [1, 2, 3, 4, 5, 6], masks: [1] });
    expect(tooMany.text).toContain('at most 5 photos');
    const gradients = await callTool(client, 'copy_masks', { from: 10002, to: [1, 2, 3, 4, 5, 6], masks: [2, 3], dry_run: true });
    expect(gradients.isError).toBe(false);
    expect(gradients.text).toContain('Would copy 2 mask(s) to 6 photo(s)');
    expect(writes).toEqual([]);
  });

  it('refuses AI components of an unknown kind (people, objects)', () => {
    const mf = maskFrame(row(10002) as never);
    expect(() => copyComponent({ What: 'Mask/Image', MaskSubType: 7 }, mf, mf, { ai: false, brush: false })).toThrow(/cannot be copied/);
  });
});
