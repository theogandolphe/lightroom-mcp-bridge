import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ORIENTATIONS, type Orientation, settingsFromRect } from '../src/crop/geometry.js';
import {
  ellipseToRadial,
  linearFromTable,
  linearToTable,
  maskFrame,
  type MaskFrame,
  maskToPreview,
  previewToMask,
  radialToEllipse
} from '../src/masks/geometry.js';
import {
  adjustmentsText,
  aiComponent,
  encodeOp,
  findMask,
  findLocal,
  fromStored,
  linearComponent,
  type LocalClamp,
  type MaskOp,
  newCorrection,
  opOf,
  parseMasks,
  type Raw,
  resolveAdjustments,
  structureOf,
  toStored
} from '../src/masks/model.js';
import { callTool, connectMcp, startFake } from './helpers.js';

interface FixtureRow {
  id: number;
  dimensions: { width: number; height: number };
  crop: Record<string, unknown>;
  maskTable: Raw[];
  [key: string]: unknown;
}

const fixture = JSON.parse(readFileSync(new URL('./fixtures/mask-read.json', import.meta.url), 'utf8')) as { photos: FixtureRow[] };
const row = (id: number): FixtureRow => {
  const found = fixture.photos.find((p) => p.id === id);
  if (!found) throw new Error(`fixture ${id} missing`);
  return found;
};

describe('mask table (captured on Lightroom 15.6)', () => {
  it('reads one mask of each kind made in the UI', () => {
    const masks = parseMasks(row(10002).maskTable);
    expect(masks.map((m) => m.components.map((c) => c.kind).join('+'))).toEqual(['subject', 'linear', 'radial', 'brush', 'luminance', 'water']);
    expect(masks.map((m) => m.number)).toEqual([1, 2, 3, 4, 5, 6]);
    const first = masks[0];
    expect(first?.name).toBe('Mask 1');
    expect(first?.adjustments.exposure).toBeCloseTo(0.35, 6);
    expect(first?.adjustments.shadows).toBeCloseTo(30, 6);
    expect(first?.adjustments.contrast).toBe(0);
    expect(first?.amount).toBe(100);
  });

  it('reads combined AI masks (inverted, subtracted)', () => {
    const masks = parseMasks(row(10001).maskTable);
    const sky = findMask(masks, 'Claude sky');
    expect(sky.components.map((c) => [c.kind, c.op, c.inverted])).toEqual([
      ['sky', 'add', true],
      ['subject', 'add', true]
    ]);
    expect(sky.adjustments.exposure).toBeCloseTo(-0.3, 6);
    expect(sky.adjustments.dehaze).toBeCloseTo(10, 6);
    const last = findMask(masks, 5);
    expect(last.components.map((c) => [c.kind, c.op])).toEqual([
      ['background', 'add'],
      ['sky', 'subtract']
    ]);
    expect(findMask(masks, last.id.toLowerCase()).number).toBe(5);
    expect(() => findMask(masks, 9)).toThrow(/No mask number 9/);
    expect(() => findMask(masks, 'nope')).toThrow(/Masks: 1 "Mask 1"/);
  });

  it('gives the structure (mask ids → component ids) used to check writes', () => {
    const s = structureOf(row(10001).maskTable);
    expect(s).toHaveLength(5);
    expect(s[1]?.components).toHaveLength(2);
    expect(s[0]?.id).toMatch(/^[0-9A-F-]{36}$/);
  });
});

describe('mask scales', () => {
  it('converts slider units to the table and back', () => {
    const exposure = findLocal('Exposure');
    const hue = findLocal('local_Hue');
    const colorHue = findLocal('color hue');
    expect(exposure && toStored(exposure, 1)).toBe(0.25);
    expect(exposure && fromStored(exposure, 0.0875)).toBeCloseTo(0.35, 9);
    expect(hue && toStored(hue, -90)).toBe(-0.5);
    expect(colorHue && toStored(colorHue, 200)).toBe(200);
    expect(findLocal('shadows')?.key).toBe('LocalShadows2012');
  });

  it('Lightroom 16: mask color grading is stored at slider value, mask glow as a fraction', () => {
    const hue = findLocal('gradeShadowsHue');
    const sat = findLocal('gradeHighlightsSat');
    const glow = findLocal('glow');
    expect(hue?.key).toBe('LocalColorGradeShadowHue');
    expect(hue && toStored(hue, 220)).toBe(220);
    expect(sat?.key).toBe('LocalColorGradeHighlightSat');
    expect(sat && toStored(sat, 35)).toBe(35);
    expect(findLocal('gradeMidtonesLum')?.key).toBe('LocalColorGradeMidtoneLum');
    expect(findLocal('gradeGlobalHue')?.key).toBe('LocalColorGradeGlobalHue');
    expect(findLocal('gradeBlending')).toMatchObject({ key: 'LocalColorGradeBlending', defaultValue: 50 });
    expect(findLocal('gradeBalance')).toMatchObject({ key: 'LocalColorGradeBalance', min: -100, max: 100 });
    expect(glow?.key).toBe('LocalGlow');
    expect(glow && toStored(glow, 40)).toBe(0.4);
    expect(glow && fromStored(glow, 0.25)).toBe(25);
    const clamped: LocalClamp[] = [];
    expect(resolveAdjustments({ gradeShadowsHue: 400, gradeShadowsSaturation: 30, glow: 20 }, clamped)).toEqual({
      gradeShadowsHue: 360,
      gradeShadowsSaturation: 30,
      glow: 20
    });
    expect(clamped).toHaveLength(1);
    expect(adjustmentsText({ gradeShadowsHue: 220, gradeShadowsSaturation: 30, gradeBalance: -20, glow: 20 })).toMatch(/220°.*30.*-20/);
    expect(adjustmentsText({ gradeShadowsHue: 220 })).not.toContain('+220');
  });

  it('clamps adjustments and refuses unknown names', () => {
    const clamped: LocalClamp[] = [];
    const out = resolveAdjustments({ exposure: 6, shadows: 20 }, clamped);
    expect(out).toEqual({ exposure: 4, shadows: 20 });
    expect(clamped).toEqual([expect.objectContaining({ name: 'exposure', requested: 6, used: 4 })]);
    expect(() => resolveAdjustments({ vibrance: 10 }, [])).toThrow();
  });
});

describe('mask combinations', () => {
  const cases: Array<[MaskOp, boolean]> = [
    ['add', false],
    ['add', true],
    ['subtract', false],
    ['intersect', false]
  ];
  it.each(cases)('%s (inverted %s) reads back as written', (op, invert) => {
    expect(opOf(encodeOp(op, invert))).toEqual({ op, inverted: invert });
  });

  it('writes the same blend fields as Lightroom (add 0/1, subtract 1/0, intersect = subtract inverted)', () => {
    expect(encodeOp('add')).toEqual({ MaskBlendMode: 0, MaskValue: 1, MaskInverted: false });
    expect(encodeOp('subtract')).toEqual({ MaskBlendMode: 1, MaskValue: 0, MaskInverted: false });
    expect(encodeOp('intersect')).toEqual({ MaskBlendMode: 1, MaskValue: 0, MaskInverted: true });
    // intersect with the inverse = subtract
    expect(opOf(encodeOp('intersect', true))).toEqual({ op: 'subtract', inverted: false });
  });

  it('builds a new correction that parses back', () => {
    const correction = newCorrection({
      name: 'Claude sky',
      adjustments: { exposure: -0.5, dehaze: 10 },
      components: [aiComponent('sky'), aiComponent('subject', 'subtract'), linearComponent([0.5, 0], [0.5, 0.4], 'intersect')]
    });
    const [mask] = parseMasks([correction]);
    expect(mask?.name).toBe('Claude sky');
    expect(mask?.adjustments.exposure).toBeCloseTo(-0.5, 9);
    expect(mask?.adjustments.dehaze).toBeCloseTo(10, 9);
    expect(mask?.components.map((c) => [c.kind, c.op])).toEqual([
      ['sky', 'add'],
      ['subject', 'subtract'],
      ['linear', 'intersect']
    ]);
    expect(correction.CorrectionID).not.toBe(mask?.components[0]?.id);
  });
});

describe('mask geometry', () => {
  it("reads the user's linear and radial gradients where the UI shows them", () => {
    const r = row(10002);
    const mf = maskFrame(r);
    const masks = parseMasks(r.maskTable);
    const linear = linearFromTable(mf, masks[1]?.components[0]?.raw ?? {});
    expect(linear.from[0]).toBeCloseTo(0.495, 2);
    expect(linear.from[1]).toBeCloseTo(0.001, 2);
    expect(linear.to[0]).toBeCloseTo(0.4965, 2);
    expect(linear.to[1]).toBeCloseTo(0.463, 2);
    const e = radialToEllipse(mf, masks[2]?.components[0]?.raw ?? {});
    expect(e.center[0]).toBeCloseTo(0.48, 2);
    expect(e.center[1]).toBeCloseTo(0.51, 2);
    expect(e.width).toBeCloseTo(0.27, 2);
    expect(e.height).toBeCloseTo(0.62, 2);
    expect(e.angle).toBeCloseTo(35, 0);
  });

  function frameFor(orientation: Orientation, angle: number): MaskFrame {
    const raw = orientation === 'AB' || orientation === 'CD' ? { width: 7008, height: 4672 } : { width: 4672, height: 7008 };
    const display = orientation === 'AB' || orientation === 'CD' ? raw : { width: raw.height, height: raw.width };
    const frame = { ...display, orientation };
    // a 4:5 crop off-center, turned by `angle`
    const crop = settingsFromRect({ cx: display.width * 0.45, cy: display.height * 0.55, w: display.height * 0.5 * 0.8, h: display.height * 0.5, angle }, frame);
    return maskFrame({ dimensions: raw, crop: { ...crop, orientation } });
  }

  for (const orientation of ORIENTATIONS) {
    for (const angle of [0, 8, -12]) {
      it(`round-trips points, gradients and ellipses (${orientation}, crop angle ${angle}°)`, () => {
        const mf = frameFor(orientation, angle);
        for (const p of [
          [0, 0],
          [1, 1],
          [0.25, 0.8],
          [1.3, -0.2]
        ] as Array<[number, number]>) {
          const back = maskToPreview(mf, previewToMask(mf, p));
          expect(back[0]).toBeCloseTo(p[0], 3);
          expect(back[1]).toBeCloseTo(p[1], 3);
        }
        // the preview's center lands inside the uncropped photo
        const c = previewToMask(mf, [0.5, 0.5]);
        expect(c[0]).toBeGreaterThan(0);
        expect(c[0]).toBeLessThan(1);
        const l = { from: [0.5, 0.05] as [number, number], to: [0.5, 0.45] as [number, number] };
        const t = linearToTable(mf, l);
        const read = linearFromTable(mf, { FullX: t.full[0], FullY: t.full[1], ZeroX: t.zero[0], ZeroY: t.zero[1] });
        expect(read.from[1]).toBeCloseTo(0.05, 3);
        expect(read.to[1]).toBeCloseTo(0.45, 3);
        const ellipse = { center: [0.4, 0.6] as [number, number], width: 0.3, height: 0.5, angle: 20 };
        const radial = ellipseToRadial(mf, ellipse);
        const e = radialToEllipse(mf, { ...radial });
        expect(e.center[0]).toBeCloseTo(0.4, 3);
        expect(e.center[1]).toBeCloseTo(0.6, 3);
        expect(e.width).toBeCloseTo(0.3, 3);
        expect(e.height).toBeCloseTo(0.5, 3);
        expect(e.angle).toBeCloseTo(20, 1);
      });
    }
  }

  it('refuses mirrored photos and photos without a size', () => {
    expect(() => maskFrame({ dimensions: { width: 10, height: 10 }, crop: { orientation: 'BA' } })).toThrow(/mirrored/);
    expect(() => maskFrame({ dimensions: null, crop: {} })).toThrow(/size/);
  });
});

describe('list_masks', () => {
  it('lists masks with kinds, adjustments and positions', async () => {
    const fake = await startFake();
    const asked: unknown[] = [];
    fake.handlers.mask_read = (payload) => {
      asked.push(payload);
      return { photos: [row(10002)] };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_masks', { id: 10002 });
    expect(out.isError).toBe(false);
    expect(asked).toEqual([{ ids: [10002] }]);
    expect(out.text).toContain('6 mask(s)');
    expect(out.text).toContain('1. "Mask 1" — subject. Exposure +0.35 EV, Shadows +30.');
    expect(out.text).toContain('3. "Mask 3" — radial gradient centered (0.48, 0.51), 0.27 × 0.62, angle 35°');
    expect(out.text).toContain('6. "Mask 6" — water.');
    const masks = out.structured?.masks as Array<Record<string, unknown>>;
    expect(masks).toHaveLength(6);
    expect(masks[0]).toMatchObject({ number: 1, name: 'Mask 1', adjustments: { exposure: 0.35, shadows: 30 } });
    expect((masks[1]?.components as Array<Record<string, unknown>>)[0]).toHaveProperty('linear');
  });

  it('warns when AI masks are out of date', async () => {
    const fake = await startFake();
    fake.handlers.mask_read = () => ({ photos: [{ ...row(10001), ai: { needsUpdate: true } }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_masks', { id: 10001 });
    expect(out.text).toContain('use update_ai_masks');
    expect(out.structured?.needsAIUpdate).toBe(true);
  });
});
