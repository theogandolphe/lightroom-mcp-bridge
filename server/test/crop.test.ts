import { describe, expect, it } from 'vitest';
import {
  displayToCrop,
  type Frame,
  GOLDEN,
  guidePoints,
  previewToDisplay,
  rectFromSettings,
  settingsFromRect,
  solveCrop
} from '../src/crop/geometry.js';
import { guidesSvg } from '../src/image/guides.js';
import { parseRatio, planCrop } from '../src/tools/crop.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const LAND: Frame = { width: 7008, height: 4672, orientation: 'AB' };
const VERT: Frame = { width: 4672, height: 7008, orientation: 'DA' };
const NO_CROP = { CropLeft: 0, CropTop: 0, CropRight: 1, CropBottom: 1, CropAngle: 0, orientation: 'AB' };

function inside(frame: Frame, rect: { cx: number; cy: number; w: number; h: number; angle: number }): boolean {
  for (const [u, v] of [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1]
  ] as const) {
    const [x, y] = previewToDisplay(rect, u, v);
    if (x < -0.01 || y < -0.01 || x > frame.width + 0.01 || y > frame.height + 0.01) return false;
  }
  return true;
}

describe('crop geometry (measured on Lightroom 15.6)', () => {
  it('reproduces the crop Lightroom made for a 10° straighten on a 3:2 landscape photo', () => {
    // Lightroom: straightenAngle 10 → CropAngle −10, L 0.0581 T 0.20917 R 0.9419 B 0.79083, 5628 × 3752 px.
    const rect = solveCrop(LAND, 1.5, -10, []);
    expect(rect).not.toBeNull();
    expect(Math.round(rect?.w ?? 0)).toBe(5628);
    expect(Math.round(rect?.h ?? 0)).toBe(3752);
    const s = settingsFromRect(rect as NonNullable<typeof rect>, LAND);
    expect(s.CropLeft).toBeCloseTo(0.0581, 4);
    expect(s.CropTop).toBeCloseTo(0.20917, 4);
    expect(s.CropRight).toBeCloseTo(0.9419, 4);
    expect(s.CropBottom).toBeCloseTo(0.79083, 4);
    const back = rectFromSettings({ CropLeft: 0.0581, CropTop: 0.20917, CropRight: 0.9419, CropBottom: 0.79083, CropAngle: -10 }, LAND);
    expect(back.w).toBeCloseTo(5628, -1);
    expect(back.h).toBeCloseTo(3752, -1);
  });

  it('reads a crop of a photo shot vertically in the camera frame ("DA")', () => {
    // Lightroom: L 0.1 T 0.2 R 0.5 B 0.9 on a DA photo → 3270 × 2803 px, display x 0.2–0.9, y 0.5–0.9.
    const rect = rectFromSettings({ CropLeft: 0.1, CropTop: 0.2, CropRight: 0.5, CropBottom: 0.9, CropAngle: 0 }, VERT);
    expect(Math.round(rect.w)).toBe(3270);
    expect(Math.round(rect.h)).toBe(2803);
    expect(rect.cx / VERT.width).toBeCloseTo(0.55, 6);
    expect(rect.cy / VERT.height).toBeCloseTo(0.7, 6);
    // Lightroom: a 4:5 crop at CropAngle 5 written as L 0.150696 T 0 R 0.849304 B 1 → 4228 × 5284 px.
    const r = solveCrop(VERT, 0.8, 5, []);
    const s = settingsFromRect(r as NonNullable<typeof r>, VERT);
    expect(s.CropLeft).toBeCloseTo(0.150696, 5);
    expect(s.CropRight).toBeCloseTo(0.849304, 5);
    expect(Math.round(r?.w ?? 0)).toBe(4228);
    expect(Math.round(r?.h ?? 0)).toBe(5284);
  });

  it('round-trips settings in every orientation', () => {
    for (const orientation of ['AB', 'BC', 'CD', 'DA'] as const) {
      const frame: Frame = orientation === 'AB' || orientation === 'CD' ? LAND : { ...VERT, orientation };
      const rect = { cx: frame.width * 0.4, cy: frame.height * 0.55, w: frame.width * 0.5, h: frame.height * 0.4, angle: 7 };
      const back = rectFromSettings({ ...settingsFromRect(rect, { ...frame, orientation }) }, { ...frame, orientation });
      expect(back.cx).toBeCloseTo(rect.cx, 0);
      expect(back.cy).toBeCloseTo(rect.cy, 0);
      expect(back.w).toBeCloseTo(rect.w, 0);
      expect(back.h).toBeCloseTo(rect.h, 0);
      expect(back.angle).toBeCloseTo(7, 6);
    }
  });

  it('puts a subject exactly on a power point, inside the picture, at any angle', () => {
    const subject: [number, number] = [5000, 1500];
    for (const angle of [0, -4, 9]) {
      for (const point of guidePoints(['thirds', 'golden'])) {
        const rect = solveCrop(LAND, 0.8, angle, [{ point: subject, x: point.x, y: point.y }]);
        if (!rect) continue;
        const [u, v] = displayToCrop(rect, subject);
        expect(u).toBeCloseTo(point.x, 6);
        expect(v).toBeCloseTo(point.y, 6);
        expect(inside(LAND, rect)).toBe(true);
      }
    }
    expect(GOLDEN).toBeCloseTo(0.381966, 6);
  });
});

describe('crop plans', () => {
  it('parses ratios', () => {
    const cur = { cx: 0, cy: 0, w: 4, h: 5, angle: 0 };
    expect(parseRatio('4:5', cur, LAND).ratio).toBeCloseTo(0.8);
    expect(parseRatio('16x9', cur, LAND).ratio).toBeCloseTo(16 / 9);
    expect(parseRatio('keep', cur, LAND).ratio).toBeCloseTo(0.8);
    expect(parseRatio('original', cur, LAND).ratio).toBeCloseTo(1.5);
    expect(() => parseRatio('wide', cur, LAND)).toThrow();
  });

  it('places the subject on the largest-crop power point, and respects the room in front', () => {
    const base = { ratio: '4:5', guide: 'auto' as const, scale: 1 };
    const plan = planCrop(LAND, NO_CROP, { ...base, subject: { x: 0.7, y: 0.3 } });
    const [u, v] = plan.subjectAt as [number, number];
    const onGuide = (t: number): boolean => [1 / 3, 2 / 3, GOLDEN, 1 - GOLDEN].some((g) => Math.abs(g - t) < 1e-6);
    expect(onGuide(u) && onGuide(v)).toBe(true);
    const roomLeft = planCrop(LAND, NO_CROP, { ...base, subject: { x: 0.7, y: 0.3 }, space: 'left' });
    expect(roomLeft.subjectAt?.[0]).toBeGreaterThan(0.5);
    const roomRight = planCrop(LAND, NO_CROP, { ...base, subject: { x: 0.7, y: 0.3 }, space: 'right', guide: 'golden' });
    expect(roomRight.subjectAt?.[0]).toBeCloseTo(GOLDEN, 6);
  });

  it('levels a horizon from two preview points and puts it on the lower third', () => {
    // A horizon going down to the right by 3° across the uncropped landscape preview.
    const dy = (Math.tan((3 * Math.PI) / 180) * LAND.width) / LAND.height;
    const plan = planCrop(LAND, NO_CROP, {
      ratio: 'original',
      guide: 'auto',
      scale: 1,
      horizon: { x1: 0.1, y1: 0.5, x2: 0.9, y2: 0.5 + 0.8 * dy },
      horizonOn: 'lower-third'
    });
    expect(plan.rect.angle).toBeCloseTo(3, 4);
    expect(plan.notes.join(' ')).toContain('Angle -3.00°');
    const mid = previewToDisplay(rectFromSettings(NO_CROP, LAND), 0.5, 0.5 + 0.4 * dy);
    expect(displayToCrop(plan.rect, mid)[1]).toBeCloseTo(2 / 3, 4);
    expect(() => planCrop(LAND, NO_CROP, { ratio: 'keep', guide: 'auto', scale: 1, horizonOn: 'center' })).toThrow(/horizon/);
  });

  it('straightens a leaning vertical', () => {
    // A wall edge leaning 4° to the right at the top (top point further right) on the vertical photo.
    const dx = (Math.tan((4 * Math.PI) / 180) * 0.8 * VERT.height) / VERT.width;
    const noCropDA = { ...NO_CROP, orientation: 'DA' };
    const plan = planCrop(VERT, noCropDA, { ratio: '4:5', guide: 'auto', scale: 1, vertical: { x1: 0.5 + dx, y1: 0.1, x2: 0.5, y2: 0.9 } });
    expect(plan.rect.angle).toBeCloseTo(4, 4);
    expect(() =>
      planCrop(VERT, noCropDA, { ratio: '4:5', guide: 'auto', scale: 1, vertical: { x1: 0.5, y1: 0.1, x2: 0.5, y2: 0.9 }, horizon: { x1: 0.1, y1: 0.5, x2: 0.9, y2: 0.5 } })
    ).toThrow(/not both/);
  });

  it('keeps the current crop center when only the ratio changes', () => {
    const current = { CropLeft: 0.5, CropTop: 0.1, CropRight: 0.9, CropBottom: 0.7, CropAngle: 0, orientation: 'AB' };
    const plan = planCrop(LAND, current, { ratio: '1:1', guide: 'auto', scale: 1 });
    expect(plan.rect.cx / LAND.width).toBeCloseTo(0.7, 4);
    expect(plan.rect.cy / LAND.height).toBeCloseTo(0.4, 4);
    expect(plan.rect.w).toBeCloseTo(plan.rect.h, 4);
  });

  it('draws the guides as SVG lines', () => {
    const svg = guidesSvg(800, 1000, ['thirds', 'golden', 'grid']);
    expect(svg).toContain('x1="266.7"');
    expect(svg).toContain('stroke="#FFC400"');
    expect(svg).toContain('>0.5</text>');
  });
});

describe('set_crop tool', () => {
  it('writes the computed crop through apply_settings, with a dry run first', async () => {
    const fake = await startFake();
    const sent: Array<Record<string, unknown>> = [];
    fake.handlers.crop_info = (payload) => ({
      photos: (payload.ids as number[]).map((id) => ({
        id,
        fileName: `DSC0${id}.ARW`,
        rating: 0,
        dimensions: { width: 7008, height: 4672 },
        crop: { ...NO_CROP }
      }))
    });
    fake.handlers.apply_settings = (payload) => {
      sent.push(payload);
      const items = payload.items as Array<{ id: number; settings: Record<string, unknown> }>;
      return {
        snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
        photos: items.map((i) => ({ id: i.id, fileName: 'x.ARW', rating: 0, before: {}, applied: i.settings }))
      };
    };
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'set_crop', { ids: [7], ratio: '4:5', subject: { x: 0.7, y: 0.4 }, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.text).toContain('Dry run');
    expect(dry.text).toMatch(/Subject on the (thirds|golden) /);
    expect(sent).toEqual([]);

    const out = await callTool(client, 'set_crop', { ids: [7], ratio: '4:5', subject: { x: 0.7, y: 0.4 }, space: 'left' });
    expect(out.isError).toBe(false);
    const item = (sent[0]?.items as Array<{ settings: Record<string, number> }>)[0];
    expect(Object.keys(item?.settings ?? {}).sort()).toEqual(['CropAngle', 'CropBottom', 'CropLeft', 'CropRight', 'CropTop']);
    expect(sent[0]).toMatchObject({ snapshotIds: [7] });
    expect(out.text).toContain('Crop applied to 1 photo(s)');

    const many = await callTool(client, 'set_crop', { ids: [7, 8], subject: { x: 0.5, y: 0.5 } });
    expect(many.isError).toBe(true);
    const batch = await callTool(client, 'set_crop', { ids: [7, 8], ratio: '1:1' });
    expect(batch.isError).toBe(false);
  });
});
