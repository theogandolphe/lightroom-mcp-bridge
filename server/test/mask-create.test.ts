import { describe, expect, it } from 'vitest';
import { masksLegend, masksSvg } from '../src/image/mask-overlay.js';
import { maskFrame, previewToMask } from '../src/masks/geometry.js';
import type { Raw } from '../src/masks/model.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';

type Sent = { items: Array<{ id: number; masks: Raw[]; expect: unknown }>; historyName: string; updateAI: boolean };
const newest = (sent: Sent, index = 0): Raw => {
  const masks = sent.items[index]?.masks ?? [];
  return masks[masks.length - 1] as Raw;
};
const componentOf = (correction: Raw): Raw => (correction.CorrectionMasks as Raw[])[0] as Raw;

describe('create_mask', () => {
  it('adds a linear gradient after the other masks, converted for each photo', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', {
      ids: [10002, 10001],
      kind: 'linear',
      from: { x: 0.5, y: 0 },
      to: { x: 0.5, y: 0.4 },
      set: { exposure: -0.6 },
      name: 'Sky gradient'
    });
    expect(out.isError).toBe(false);
    const sent = writes[0] as unknown as Sent;
    expect(sent.updateAI).toBe(false);
    expect(sent.historyName).toBe('Claude – linear mask “Sky gradient”: Exposure -0.60 EV');
    expect(sent.items[0]?.masks).toHaveLength(7);
    expect(sent.items[0]?.masks.slice(0, 6)).toEqual(row(10002).maskTable);
    const correction = newest(sent);
    expect(correction).toMatchObject({ What: 'Correction', CorrectionName: 'Sky gradient', CorrectionAmount: 1, LocalExposure2012: -0.15 });
    const mf = maskFrame(row(10002) as never);
    const full = previewToMask(mf, [0.5, 0]);
    const zero = previewToMask(mf, [0.5, 0.4]);
    expect(componentOf(correction)).toMatchObject({ What: 'Mask/Gradient', FullX: full[0], FullY: full[1], ZeroX: zero[0], ZeroY: zero[1], MaskBlendMode: 0 });
    expect(correction.CorrectionReferenceY).toBeCloseTo((full[1] + zero[1]) / 2, 5);
    // the vertical photo (DA) gets other table values, and both read back where they were asked
    expect(componentOf(newest(sent, 1)).FullX).not.toBe(full[0]);
    expect(out.text.match(/linear gradient, full at \(0\.50, 0\.00\), none at \(0\.50, 0\.40\)/g)).toHaveLength(2);
  });

  it('adds a radial gradient with the effect outside', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', {
      ids: [10001],
      kind: 'radial',
      center: { x: 0.3, y: 0.6 },
      size: { w: 0.3, h: 0.2 },
      angle: 20,
      feather: 30,
      invert: true,
      set: { exposure: -0.8 }
    });
    expect(out.isError).toBe(false);
    const component = componentOf(newest(writes[0] as unknown as Sent));
    expect(component).toMatchObject({ What: 'Mask/CircularGradient', Feather: 30, MaskInverted: true, Version: 2, Midpoint: 50 });
    expect(out.text).toContain('"Radial gradient" — radial gradient centered (0.30, 0.60), 0.30 × 0.20, angle 20°, feather 30, effect outside. Exposure -0.80 EV.');
  });

  it('creates AI masks with Lightroom computing them, on 5 photos at most', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', { ids: [10002, 10001], kind: 'subject', set: { exposure: 0.3, shadows: 20 } });
    expect(out.isError).toBe(false);
    const sent = writes[0] as unknown as Sent;
    expect(sent.updateAI).toBe(true);
    const component = componentOf(newest(sent));
    expect(component).toMatchObject({ What: 'Mask/Image', MaskSubType: 1 });
    expect(component).not.toHaveProperty('MaskDigest');
    expect(out.text).toContain('"Subject" — subject. Exposure +0.30 EV, Shadows +20.');
    expect(out.text).toContain('Computed by Lightroom in 2.0 s');
    expect(out.structured?.photos).toEqual([
      expect.objectContaining({ id: 10002, mask: 7, computed: true }),
      expect.objectContaining({ id: 10001, mask: 6, computed: true })
    ]);

    const water = await callTool(client, 'create_mask', { ids: [10002], kind: 'water', invert: true });
    expect(componentOf(newest(writes[1] as unknown as Sent))).toMatchObject({ MaskSubType: 0, MaskSubCategoryID: 50007, MaskInverted: true });
    expect(water.text).toContain('water (inverted)');

    const many = await callTool(client, 'create_mask', { ids: [1, 2, 3, 4, 5, 6], kind: 'sky' });
    expect(many.isError).toBe(true);
    expect(many.text).toContain('at most 5 photos');
  });

  it('refuses kinds that need a person, and wrong or missing parameters, without writing', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const people = await callTool(client, 'create_mask', { ids: [10002], kind: 'people' });
    expect(people.isError).toBe(true);
    expect(people.text).toContain('Masking > People');
    const brush = await callTool(client, 'create_mask', { ids: [10002], kind: 'brush' });
    expect(brush.text).toContain('A brush mask needs "strokes"');
    const eraser = await callTool(client, 'create_mask', { ids: [10002], kind: 'brush', strokes: [{ points: [{ x: 0.5, y: 0.5 }], erase: true }] });
    expect(eraser.text).toContain('Every stroke is an eraser');
    const brushFrom = await callTool(client, 'create_mask', { ids: [10002], kind: 'brush', from: { x: 0, y: 0 }, strokes: [{ points: [{ x: 0.5, y: 0.5 }] }] });
    expect(brushFrom.text).toContain('from do not apply to a brush mask');
    const noTo = await callTool(client, 'create_mask', { ids: [10002], kind: 'linear', from: { x: 0.5, y: 0 } });
    expect(noTo.text).toContain('needs "from" (full effect) and "to"');
    const same = await callTool(client, 'create_mask', { ids: [10002], kind: 'linear', from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0 } });
    expect(same.text).toContain('same point');
    const foreign = await callTool(client, 'create_mask', { ids: [10002], kind: 'radial', center: { x: 0.5, y: 0.5 }, size: { w: 0.2, h: 0.2 }, from: { x: 0, y: 0 } });
    expect(foreign.text).toContain('from do not apply to a radial mask');
    const ai = await callTool(client, 'create_mask', { ids: [10002], kind: 'sky', feather: 20 });
    expect(ai.text).toContain('feather do not apply to a sky mask');
    const dry = await callTool(client, 'create_mask', { ids: [10002], kind: 'luminance', range: { from: 0.6, to: 0.8 }, dry_run: true });
    expect(dry.text).toContain('Would add 7. "Luminance range" — luminance range 0.60–0.80 (smoothness 0.25)');
    expect(writes).toEqual([]);
  });

  it('paints brush strokes as dabs along the path, in the camera frame, for dodge and burn', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', {
      ids: [10002],
      kind: 'brush',
      strokes: [
        { points: [{ x: 0.2, y: 0.5 }, { x: 0.6, y: 0.5 }], size: 0.04, hardness: 0, flow: 50 },
        { points: [{ x: 0.4, y: 0.5 }], size: 0.02, erase: true }
      ],
      set: { exposure: 0.3 },
      name: 'Dodge ridge'
    });
    expect(out.isError).toBe(false);
    const correction = newest(writes[0] as unknown as Sent);
    const component = componentOf(correction);
    expect(component).toMatchObject({ What: 'Mask/Aggregate', MaskName: 'Brush 1', MaskBlendMode: 0 });
    const paints = component.Masks as Raw[];
    expect(paints).toHaveLength(2);
    expect(paints[0]).toMatchObject({ What: 'Mask/Paint', MaskValue: 1, Flow: 0.5, CenterWeight: 0 });
    expect(paints[1]).toMatchObject({ What: 'Mask/Paint', MaskValue: 0, CenterWeight: 0.25, Flow: 1 });
    const mf = maskFrame(row(10002) as never);
    const dabs = (paints[0]?.Dabs as string[]).map((d) => d.split(' ').slice(1).map(Number) as [number, number]);
    expect(dabs.length).toBeGreaterThan(10);
    const first = previewToMask(mf, [0.2, 0.5]);
    const last = previewToMask(mf, [0.6, 0.5]);
    expect(dabs[0]?.[0]).toBeCloseTo(first[0], 5);
    expect(dabs[0]?.[1]).toBeCloseTo(first[1], 5);
    expect(dabs.at(-1)?.[0]).toBeCloseTo(last[0], 5);
    // the stroke reads back where it was asked, with its size
    expect(out.text).toContain('brush, 1 stroke and 1 eraser stroke from (0.20, 0.50), size 0.04');
    expect(out.text).toContain('Exposure +0.30 EV');
    expect(correction.CorrectionReferenceX).toBeCloseTo(first[0], 5);
    const tooMany = await callTool(client, 'create_mask', {
      ids: [10002],
      kind: 'brush',
      strokes: [{ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 1, y: 0 }, { x: 0, y: 0 }, { x: 1, y: 1 }], size: 0.003 }]
    });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain('dabs');
  });
});

describe('mask overlay', () => {
  it('picks an object with a click (one point), as Lightroom stores its own, and has Lightroom compute it', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'create_mask', { ids: [10002], kind: 'object', strokes: [{ points: [{ x: 0.7, y: 0.62 }] }], set: { exposure: -0.3 } });
    expect(out.isError).toBe(false);
    const sent = writes[0] as unknown as Sent;
    expect(sent.updateAI).toBe(true);
    const correction = newest(sent);
    const component = componentOf(correction);
    expect(component).toMatchObject({ What: 'Mask/Image', MaskSubType: 0, MaskName: 'Object 1' });
    expect(component).not.toHaveProperty('MaskSubCategoryID');
    expect(component).not.toHaveProperty('MaskDigest');
    const gesture = (component.Gesture as Raw[])[0] as Raw;
    expect(gesture).toMatchObject({ What: 'Mask/Paint', Radius: 0, Flow: 1, CenterWeight: 0, BrushGestureInterpretation: 0, MaskValue: 1 });
    const mf = maskFrame(row(10002) as never);
    const at = previewToMask(mf, [0.7, 0.62]);
    expect(gesture.Dabs).toEqual(['r 0.048649', `d ${at[0].toFixed(6)} ${at[1].toFixed(6)}`]);
    expect(component.ReferencePoint).toBe(`${at[0].toFixed(6)} ${at[1].toFixed(6)}`);
    expect(out.text).toContain('object picked at (0.70, 0.62)');
    expect(out.text).toContain('Computed by Lightroom');
    expect(out.text).toContain('try another point or a stroke over the object');
    const objects = await callTool(client, 'create_mask', { ids: [10002], kind: 'objects' });
    expect(objects.text).toContain('Use kind "object"');
    const none = await callTool(client, 'create_mask', { ids: [10002], kind: 'object' });
    expect(none.text).toContain('An object mask needs "strokes"');
    const erase = await callTool(client, 'create_mask', { ids: [10002], kind: 'object', strokes: [{ points: [{ x: 0.5, y: 0.5 }], erase: true }] });
    expect(erase.text).toContain('points and size only');
    expect(writes).toHaveLength(1);
  });

  it('draws linear lines, the turned ellipse and AI pins, with a legend', () => {
    const masks = [
      { number: 1, name: 'Subject', components: [{ kind: 'subject', inverted: false, pin: [0.5, 0.5] as [number, number] }] },
      { number: 2, name: 'Top', components: [{ kind: 'linear', inverted: false, linear: { from: [0.5, 0] as [number, number], to: [0.5, 0.4] as [number, number] } }] },
      {
        number: 3,
        name: 'Vignette',
        components: [{ kind: 'radial', inverted: true, radial: { center: [0.3, 0.6] as [number, number], width: 0.3, height: 0.2, angle: 20, feather: 30 } }]
      },
      { number: 4, name: 'Brush', components: [{ kind: 'brush', inverted: false }] }
    ];
    const svg = masksSvg(1000, 800, masks);
    expect(svg).toContain('<ellipse cx="300.0" cy="480.0" rx="150.0" ry="80.0" transform="rotate(20.00 300.0 480.0)"');
    expect(svg).toContain('>3 out</text>');
    expect(svg).toContain('>1 subject</text>');
    expect(svg.match(/<line /g)?.length).toBeGreaterThanOrEqual(8);
    const legend = masksLegend(masks);
    expect(legend).toContain('2 "Top" (pink)');
    expect(legend).not.toContain('4 "Brush"');
    const painted = masksSvg(1000, 800, [{ number: 5, name: 'Dodge', components: [{ kind: 'brush', inverted: false, strokes: [{ points: [[0.1, 0.5], [0.3, 0.5]], size: 0.04, erase: false }, { points: [[0.2, 0.5]], size: 0.02, erase: true }] }] }]);
    expect(painted).toContain('<polyline points="100.0,400.0 300.0,400.0" fill="none" stroke="#E040FB" stroke-opacity="0.35" stroke-width="40.0"');
    expect(painted).toContain('<polyline points="200.0,400.0 200.0,400.0"');
    expect(painted).toContain('>5 brush</text>');
    expect(masksLegend([masks[3] as (typeof masks)[number]])).toContain('no gradient, brush stroke or AI pin');
  });
});

describe('people and landscape kinds', () => {
  it('writes the codes found on Lightroom 15.6 and names the parts when read back', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002)]);
    const client = await connectMcp(fake.home);
    const cases: Array<[string, number, number, string]> = [
      ['person', 3, 13, 'person'],
      ['face_skin', 3, 2, 'face skin'],
      ['body_skin', 3, 4, 'body skin'],
      ['hair', 3, 5, 'hair'],
      ['lips', 3, 6, 'lips'],
      ['eyebrows', 3, 9, 'eyebrows'],
      ['iris', 3, 3, 'iris'],
      ['eye_whites', 3, 8, 'eye whites'],
      ['clothes', 3, 11, 'clothes'],
      ['architecture', 0, 50001, 'architecture'],
      ['vegetation', 0, 50005, 'vegetation'],
      ['ground', 0, 50003, 'ground']
    ];
    for (const [kind, subType, category, shown] of cases) {
      const out = await callTool(client, 'create_mask', { ids: [10002], kind, set: { exposure: 0.1 } });
      expect(out.isError, kind).toBe(false);
      const component = componentOf(newest(writes.at(-1) as unknown as Sent));
      expect(component, kind).toMatchObject({ What: 'Mask/Image', MaskSubType: subType, MaskSubCategoryID: category });
      expect(out.text, kind).toContain(`— ${shown}. Exposure +0.10 EV.`);
    }
    // A skin lift counts as a subject lift for the level.
    const lift = await callTool(client, 'create_mask', { ids: [10002], kind: 'face_skin', set: { exposure: 0.8 } });
    expect(lift.text).toContain('subject lift +0.8 EV');
  });

  it('keeps landscape kinds to one photo and says what "people" and "landscape" mean', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002), row(10001)]);
    const client = await connectMcp(fake.home);
    const two = await callTool(client, 'create_mask', { ids: [10002, 10001], kind: 'vegetation' });
    expect(two.isError).toBe(true);
    expect(two.text).toContain('one photo per call');
    expect((await callTool(client, 'create_mask', { ids: [10002], kind: 'people' })).text).toContain('face_skin');
    expect((await callTool(client, 'create_mask', { ids: [10002], kind: 'landscape' })).text).toContain('architecture, vegetation or ground');
    expect(writes).toHaveLength(0);
  });

  it('says a slow AI mask is still being computed instead of failing, and records the write when it is done', async () => {
    const fake = await startFake();
    const { writes } = serveMasks(fake, [row(10002)]);
    const write = fake.handlers.mask_write;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.handlers.mask_write = async (payload, msg) => {
      await gate;
      return write?.(payload, msg);
    };
    const client = await connectMcp(fake.home, { longWaitMs: 60 });
    const out = await callTool(client, 'create_mask', { ids: [10002], kind: 'water' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Lightroom is still computing the AI masks of #10002');
    expect(out.text).toContain('do not repeat the call');
    expect(out.text).toContain('[STILL_RUNNING]');
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toHaveLength(1);
    // The snapshot was taken with that write: the next change does not ask for another.
    await callTool(client, 'create_mask', { ids: [10002], kind: 'linear', from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.5 } });
    expect(writes[0]?.snapshotIds).toEqual([10002]);
    expect(writes[1]?.snapshotIds).toBeUndefined();
  });
});
