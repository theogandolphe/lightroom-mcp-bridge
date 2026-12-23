import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { maskFrame, previewToMask } from '../src/masks/geometry.js';
import type { Raw } from '../src/masks/model.js';
import { buildSpot, chooseSource, decodePreview, rankSources, readSpots, spotOnPreview } from '../src/retouch/spots.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

/** A grey preview with a red block on the left half of the middle band and a dark dot in the middle. */
async function testPreview(): Promise<Buffer> {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400">' +
    '<rect width="600" height="400" fill="rgb(150,150,150)"/>' +
    '<rect x="0" y="120" width="270" height="160" fill="rgb(200,40,40)"/>' +
    '<circle cx="300" cy="200" r="6" fill="rgb(20,20,20)"/></svg>';
  return sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer();
}

describe('spot model', () => {
  it('builds a heal spot in the format Lightroom stores, and reads it back on the preview', () => {
    const mf = maskFrame(row(10011) as never);
    const spot = buildSpot({ type: 'heal', center: previewToMask(mf, [0.33, 0.57]), source: previewToMask(mf, [0.37, 0.57]), radius: 0.02 });
    expect(spot).toMatchObject({ HealVersion: 2, SpotType: 'heal', spotType: 'heal', Method: 'gaussian', SourceState: 'sourceAutoComputed', Seed: 2, radius: 0.02 });
    expect(spot.SourceX).toBe(spot.sourceX);
    expect(spot.OffsetY).toBe(spot.sourceY);
    const mask = (spot.Masks as Raw[])[0];
    expect(mask).toMatchObject({ What: 'Mask/Ellipse', X: spot.centerX, Y: spot.centerY, SizeX: 0.02, SizeY: 0.02, Alpha: 0, CenterValue: 1, PerimeterValue: 0 });
    const back = spotOnPreview(mf, spot);
    expect(back.at[0]).toBeCloseTo(0.33, 3);
    expect(back.from[0]).toBeCloseTo(0.37, 3);
    expect(readSpots({})).toEqual([]);
  });

  it('chooses a source that matches the surroundings, inside the frame and clear of other spots', async () => {
    const px = await decodePreview(await testPreview());
    const from = chooseSource(px, [0.5, 0.5], 0.04);
    // grey around the dot: the red block on the left is never chosen
    expect(from[0]).toBeGreaterThan(0.45);
    const near = chooseSource(px, [0.99, 0.5], 0.04);
    expect(near[0]).toBeLessThan(0.99);
    const avoided = chooseSource(px, [0.5, 0.5], 0.04, [{ at: from, size: 0.2 }]);
    expect(Math.hypot(avoided[0] - from[0], avoided[1] - from[1])).toBeGreaterThan(0.05);
  });

  it('continues a line that crosses the spot and keeps clear of a fitting on the wall', async () => {
    // a wall with a dark ledge line at y = 200 crossing the spot, a fitting just right of the spot
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400">' +
      '<rect width="600" height="400" fill="rgb(200,200,200)"/>' +
      '<rect x="0" y="197" width="600" height="6" fill="rgb(60,60,60)"/>' +
      '<circle cx="300" cy="200" r="8" fill="rgb(180,30,30)"/>' +
      '<rect x="345" y="170" width="8" height="60" fill="rgb(90,90,90)"/></svg>';
    const px = await decodePreview(await sharp(Buffer.from(svg)).jpeg({ quality: 95 }).toBuffer());
    const [best] = rankSources(px, [0.5, 0.5], 0.04);
    expect(best?.point[1]).toBeCloseTo(0.5, 2);
    // the fitting at x 345–353 is not in the source disc
    const sx = (best?.point[0] ?? 0) * 600;
    expect(Math.abs(sx - 349)).toBeGreaterThan(12 + 4);
  });
});

describe('remove_spots', () => {
  it('adds heal spots after the existing ones, choosing missing sources on the preview', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const existing = buildSpot({ type: 'heal', center: [0.1, 0.1], source: [0.15, 0.1], radius: 0.01 });
    const store: Record<number, Record<string, unknown>> = { 10011: { RetouchAreas: [existing] } };
    const log = withSettings(fake, store);
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'p.jpg');
      writeFileSync(path, await testPreview());
      return { dir, previews: [{ id: 10011, path, fileName: 'DSC.ARW', source: 'render' }] };
    };
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'remove_spots', { id: 10011, spots: [{ x: 0.5, y: 0.5, size: 0.04 }], dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written. 1 spot(s) would be added (history step "Claude – heal 1 spot")');
    expect(dry.text).toContain('(source chosen on the preview)');
    expect(log.history).toEqual([]);

    const out = await callTool(client, 'remove_spots', {
      id: 10011,
      spots: [
        { x: 0.5, y: 0.5, size: 0.04 },
        { x: 0.8, y: 0.2, from: { x: 0.85, y: 0.2 }, opacity: 80 }
      ],
      type: 'clone'
    });
    expect(out.isError).toBe(false);
    const spots = readSpots(store[10011]?.RetouchAreas);
    expect(spots).toHaveLength(3);
    expect(spots[0]).toEqual(existing);
    expect(spots[1]).toMatchObject({ SpotType: 'clone', Opacity: 1 });
    expect(spots[2]).toMatchObject({ SpotType: 'clone', Opacity: 0.8 });
    expect(log.history).toEqual(['Claude – clone 2 spots']);
    expect(out.text).toContain('2 spot(s) added');
    expect(out.text).toContain('clone at (0.80, 0.20), size 0.03, from (0.85, 0.20), opacity 80');
    expect(out.text).toContain('already had 1 spot(s): they are kept');
    expect(out.text).not.toContain('not the');
    expect(out.structured?.sourcesChosen).toEqual([1]);
  });

  it('writes generative spots as heal spots and has Lightroom convert them, without rendering a preview', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const existing = buildSpot({ type: 'heal', center: [0.1, 0.1], source: [0.15, 0.1], radius: 0.01 });
    const store: Record<number, Record<string, unknown>> = { 10011: { RetouchAreas: [existing] } };
    withSettings(fake, store);
    let rendered = false;
    fake.handlers.export_previews = () => {
      rendered = true;
      return { previews: [] };
    };
    const converts: Array<Record<string, unknown>> = [];
    fake.handlers.convert_spots = (payload) => {
      converts.push(payload);
      return {
        photo: { id: 10011, fileName: 'DSC.ARW' },
        spots: [
          { index: 2, ok: true, type: 'heal_patchmatch', fill: 'firefly', variations: 2 },
          { index: 3, ok: false, error: 'Lightroom could not select the spot: no' }
        ],
        ms: 14000,
        prefsRestored: true
      };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_spots', { id: 10011, spots: [{ x: 0.3, y: 0.5 }, { x: 0.7, y: 0.5 }], type: 'generative' });
    expect(out.isError).toBe(false);
    expect(rendered).toBe(false);
    expect(readSpots(store[10011]?.RetouchAreas).slice(1).map((s) => s.SpotType)).toEqual(['heal', 'heal']);
    expect(converts).toEqual([{ id: 10011, first: 2, count: 2, generative: true }]);
    expect(out.text).toContain('1 of 2 spot(s) turned into Generative Remove (Adobe Firefly) in 14 s, 2 other variation(s)');
    expect(out.text).toContain('Spot 2 stayed a heal spot');
    expect(out.text).toContain('can invent detail');
    expect(out.structured?.converted).toBe(1);
  });
});
