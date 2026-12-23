import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import type { ChangedArea } from '../src/image/changes.js';
import { previewsDir } from '../src/lr/previews.js';
import { readSpots, type Pixels } from '../src/retouch/spots.js';
import { cropRegion, cropsToShow, discContrast, matchSpots, objectLeft, SPOT_VERIFY, type SpotLanding, withContrast } from '../src/retouch/verify.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

const FRAME = { width: 1000, height: 500 };

/** A changed area centered on (cx, cy), w × h, all fractions. */
const area = (cx: number, cy: number, w = 0.02, h = 0.04): ChangedArea => ({ x: cx - w / 2, y: cy - h / 2, w, h, cx, cy, sharePct: 0.1, pixels: 40 });

describe('matchSpots', () => {
  // size 0.02 of a 1000 px width: radius 10 px
  it('says where each spot landed against where it was aimed', () => {
    const spots = [
      { at: [0.5, 0.5] as [number, number], size: 0.02 }, // 1: lands on its aim
      { at: [0.3, 0.3] as [number, number], size: 0.02 }, // 2: lands 20 px to the right (2 radii)
      { at: [0.8, 0.8] as [number, number], size: 0.02 }, // 3: nothing near
      { at: [0.1, 0.8] as [number, number], size: 0.02 }, // 4: the nearest change is 50 px away (outside 4 radii, inside 6 % of the width)
      { at: [0.7, 0.5] as [number, number], size: 0.02 } // 5: the change spreads over 80 px
    ];
    const areas = [area(0.502, 0.5), area(0.32, 0.3), area(0.15, 0.8), area(0.7, 0.5, 0.08, 0.08), area(0.9, 0.1)];
    const { spots: out, unexplained } = matchSpots(spots, areas, FRAME);
    expect(out.map((l) => l.verdict)).toEqual(['ok', 'off', 'nothing', 'off', 'spread']);
    expect(out.map((l) => l.flagged)).toEqual([false, true, true, true, true]);
    expect(out[0]?.offset).toMatchObject({ dx: 0.002, dy: 0, dxPx: 2, dyPx: 0, radii: 0.2 });
    expect(out[1]?.landed).toEqual([0.32, 0.3]);
    expect(out[1]?.offset).toMatchObject({ dx: 0.02, dxPx: 20, px: 20, radii: 2 });
    expect(out[1]?.note).toBe('landed 2 radii from the aim');
    expect(out[2]?.landed).toBeUndefined();
    expect(out[3]?.note).toContain('outside the search radius');
    expect(out[3]?.offset?.dxPx).toBe(50);
    expect(unexplained).toEqual([areas[4]]);
  });

  it('shares one change between spots that both touch it, and flags a spot it does not reach', () => {
    const spots = [
      { at: [0.5, 0.2] as [number, number], size: 0.02 },
      { at: [0.52, 0.2] as [number, number], size: 0.02 },
      { at: [0.55, 0.2] as [number, number], size: 0.02 }
    ];
    const joined = area(0.51, 0.2, 0.04, 0.04); // x 490–530 px: spots 1 and 2 are inside, spot 3 (550 px) is 20 px away
    const { spots: out } = matchSpots(spots, [joined], FRAME);
    expect(out[0]).toMatchObject({ verdict: 'shared', flagged: false, sharedWith: [2] });
    expect(out[1]).toMatchObject({ verdict: 'shared', flagged: false, sharedWith: [1] });
    // spot 3 is within 4 radii of the change but does not touch it, and the change is taken: nothing of its own
    expect(out[2]).toMatchObject({ verdict: 'nothing', flagged: true });
  });

  it('never takes a radius under the minimum (a dust speck still has a ring)', () => {
    const { spots: out } = matchSpots([{ at: [0.5, 0.5], size: 0.0001 }], [area(0.5 + 5 / 1000, 0.5)], FRAME);
    // 5 px off with a radius of 2 px: 2.5 radii
    expect(out[0]).toMatchObject({ verdict: 'off' });
    expect(out[0]?.offset?.radii).toBe(2.5);
    expect(SPOT_VERIFY.minRadiusPx).toBe(2);
  });
});

/** A grey picture with a disc of the given level at its center. */
function disc(level: number, size = 100, radius = 6): Pixels {
  const data = Buffer.alloc(size * size * 3, 128);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) <= radius) data.fill(level, (y * size + x) * 3, (y * size + x) * 3 + 3);
    }
  }
  return { data, width: size, height: size };
}

describe('objectLeft', () => {
  const spot = { at: [0.5, 0.5] as [number, number], size: 0.12 };

  it('measures how much of the aimed object is still there', () => {
    expect(discContrast(disc(20), spot.at, spot.size)).toBeGreaterThan(150);
    expect(objectLeft(disc(20), disc(128), spot)).toMatchObject({ after: 0, leftPct: 0 });
    const half = objectLeft(disc(20), disc(74), spot);
    expect(half.leftPct).toBeGreaterThan(40);
    expect(half.leftPct).toBeLessThan(60);
    // a faint object is not measured
    expect(objectLeft(disc(122), disc(128), spot).leftPct).toBeUndefined();
  });

  it('flags a fill that left the object, most doubtful crops first', () => {
    const landing = (spot: number, verdict: SpotLanding['verdict'], flagged: boolean): SpotLanding => ({ spot, aimed: [0.5, 0.5], verdict, flagged, note: '' });
    const left = withContrast(landing(1, 'ok', false), { before: 180, after: 90, leftPct: 50 });
    expect(left).toMatchObject({ verdict: 'left', flagged: true });
    expect(withContrast(landing(1, 'ok', false), { before: 180, after: 18, leftPct: 10 })).toMatchObject({ verdict: 'ok', flagged: false });
    const shown = cropsToShow([landing(1, 'spread', true), landing(2, 'ok', false), left, landing(4, 'nothing', true), landing(5, 'off', true), landing(6, 'shared', true)]);
    expect(shown.map((l) => [l.spot, l.verdict])).toEqual([
      [4, 'nothing'],
      [1, 'left'],
      [5, 'off'],
      [1, 'spread']
    ]);
    const region = cropRegion({ ...landing(1, 'off', true), aimed: [0.99, 0.02], landed: [0.95, 0.03] }, 0.02, FRAME);
    expect(region.x + region.w).toBeLessThanOrEqual(1);
    expect(region.y).toBeGreaterThanOrEqual(0);
    expect(region.w).toBeGreaterThanOrEqual(0.08);
  });
});

/** 600 × 400 grey preview; before the spots a dark dot sits at (300, 200). */
async function picture(withDot: boolean, scale = 1): Promise<Buffer> {
  const w = 600 * scale;
  const h = 400 * scale;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">` +
    `<rect width="${w}" height="${h}" fill="rgb(150,150,150)"/>` +
    (withDot ? `<circle cx="${300 * scale}" cy="${200 * scale}" r="${8 * scale}" fill="rgb(20,20,20)"/>` : '') +
    '</svg>';
  return sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer();
}

describe('remove_spots verify', () => {
  it('compares the kept render before with the render after, and zooms on the spot that changed nothing', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const store: Record<number, Record<string, unknown>> = { 10011: { RetouchAreas: [] } };
    const log = withSettings(fake, store);
    const renders: Array<Record<string, unknown>> = [];
    fake.handlers.export_previews = async (payload) => {
      renders.push(payload);
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'p.jpg');
      const healed = readSpots(store[10011]?.RetouchAreas).length > 0;
      writeFileSync(path, await picture(!healed, payload.full ? 4 : 1));
      return { dir, previews: [{ id: 10011, path, fileName: 'DSC.ARW', source: 'render' }] };
    };
    const client = await connectMcp(fake.home);

    // the render get_preview made is the "before"
    await callTool(client, 'get_preview', { id: 10011 });
    expect(renders).toHaveLength(1);

    const out = await callTool(client, 'remove_spots', {
      id: 10011,
      spots: [
        { x: 0.5, y: 0.5, size: 0.04, from: { x: 0.6, y: 0.5 } },
        { x: 0.2, y: 0.2, size: 0.03, from: { x: 0.25, y: 0.2 } }
      ],
      verify: true
    });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – heal 2 spots']);
    // no second "before": the after render (fresh), then one full-size render for the crop
    expect(renders).toHaveLength(3);
    expect(renders[1]).toMatchObject({ maxSize: 1600, mode: 'render' });
    expect(renders[2]).toMatchObject({ full: true });
    expect(out.text).toContain('before: the exact render kept from');
    expect(out.text).toContain('1 of 2 spot(s) to check');
    expect(out.text).toMatch(/ok {4}spot 1 aimed at \(0\.500, 0\.500\)/);
    expect(out.text).toMatch(/CHECK spot 2 aimed at \(0\.200, 0\.200\).*no change found/);
    expect(out.text).toContain('Crop 1: spot 2 (nothing)');
    expect(out.images).toHaveLength(1);
    const verify = out.structured?.verify as { flagged: number[]; before: string; spots: SpotLanding[]; crops: unknown[] };
    expect(verify.before).toBe('kept');
    expect(verify.flagged).toEqual([2]);
    expect(verify.spots[0]?.verdict).toBe('ok');
    expect(Math.abs(verify.spots[0]?.offset?.dx ?? 1)).toBeLessThan(0.01);
    expect(verify.spots[0]?.contrast?.leftPct).toBeLessThan(20);
    expect(verify.crops).toHaveLength(1);
  });

  it('refuses to write when there is no render to compare with', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const store: Record<number, Record<string, unknown>> = { 10011: { RetouchAreas: [] } };
    const log = withSettings(fake, store);
    fake.handlers.export_previews = () => ({ previews: [{ id: 10011, fileName: 'DSC.ARW', error: 'Export failed: disk full' }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_spots', { id: 10011, spots: [{ x: 0.5, y: 0.5, from: { x: 0.6, y: 0.5 } }], verify: true });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('Nothing was written');
    expect(log.history).toEqual([]);
  });
});
