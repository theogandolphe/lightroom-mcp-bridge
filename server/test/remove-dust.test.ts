/**
 * remove_dust (Lightroom) against the fake Lightroom, whose full-size renders draw a dusty sky: the specks sit at
 * camera positions, and with the lens profile and Upright on they are drawn where those warps move them (a radial
 * bend and a small turn). Heal spots stored in RetouchAreas take a speck away when their center (camera frame) covers
 * it, as Lightroom does. Also the pairing of the two searches on its own.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import type { Point } from '../src/masks/geometry.js';
import { fitWarp, pairSpots, warpState } from '../src/retouch/dust.js';
import { finderScale } from '../src/tools/dust.js';
import { readSpots } from '../src/retouch/spots.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

/** The fake's warp (lens profile + Upright): radial bend k around the center, then a turn of `turn` degrees. */
function warp(p: Point, k = 0.09, turn = 1.2): Point {
  const u = (p[0] - 0.5) * 1.5;
  const v = p[1] - 0.5;
  const f = 1 + k * (u * u + v * v);
  const a = (turn * Math.PI) / 180;
  const x = u * f * Math.cos(a) - v * f * Math.sin(a);
  const y = u * f * Math.sin(a) + v * f * Math.cos(a);
  return [0.5 + x / 1.5, 0.5 + y];
}

describe('warps and pairing', () => {
  it('names the warps that move pixels, and the lens profile only when it is on', () => {
    expect(warpState({ PerspectiveUpright: 0, PerspectiveScale: 100, LensProfileEnable: 0, LensProfileDistortionScale: 100 }).active).toEqual([]);
    const on = warpState({ PerspectiveUpright: 3, PerspectiveScale: 104, LensProfileEnable: 1, LensProfileDistortionScale: 100, LensManualDistortionAmount: 0 });
    expect(on.active).toEqual(['Upright', 'Transform scale', 'lens profile distortion']);
    expect(on.neutral).toEqual({ PerspectiveUpright: 0, PerspectiveScale: 100, LensProfileDistortionScale: 0 });
    expect(on.saved).toEqual({ PerspectiveUpright: 3, PerspectiveScale: 104, LensProfileDistortionScale: 100 });
  });

  it('pairs the specks of the unwarped render with the delivered ones through a lens bend and a turn', () => {
    // A grid of specks about 7 % apart, some missing on either side (an edge, a faint one).
    const camera: Point[] = [];
    for (let i = 0; i < 6; i++) for (let j = 0; j < 4; j++) camera.push([0.08 + i * 0.165 + (j % 2) * 0.03, 0.1 + j * 0.25 + (i % 3) * 0.02]);
    const delivered = camera.map((p) => warp(p));
    const unwarped = camera.slice(2);
    const fit = fitWarp(unwarped, delivered);
    expect(['cubic', 'quadratic']).toContain(fit.kind);
    expect(fit.rms).toBeLessThan(0.002);
    const paired = pairSpots(delivered, unwarped, fit);
    expect(paired.slice(0, 2)).toEqual([undefined, undefined]);
    paired.slice(2).forEach((index, i) => expect(index).toBe(i));
  });

  it('searches a crop of a raw at the scale of the whole sensor, and a rendered file at its own', () => {
    const raw = { format: 'RAW', dimensions: { width: 7008, height: 4672 } };
    expect(finderScale(raw, { width: 7008, height: 4672 })).toBeCloseTo(2, 5);
    expect(finderScale({ ...raw, croppedDimensions: { width: 2711, height: 3389 } }, { width: 2711, height: 3389 })).toBeCloseTo(2, 5);
    // A reduced render keeps the ratio, never below 1 (the finder never enlarges).
    expect(finderScale(raw, { width: 3504, height: 2336 })).toBeCloseTo(1, 5);
    expect(finderScale(raw, { width: 2400, height: 1600 })).toBe(1);
    expect(finderScale({ format: 'PSD', dimensions: { width: 7008, height: 4672 } }, { width: 7008, height: 4672 })).toBeUndefined();
  });

  it('pairs one or two specks by a shift, and nothing that is too far', () => {
    const one = fitWarp([[0.3, 0.3]], [[0.31, 0.305]]);
    expect(one.kind).toBe('shift');
    expect(pairSpots([[0.31, 0.305]], [[0.3, 0.3]], one)).toEqual([0]);
    const far = fitWarp([[0.1, 0.1]], [[0.5, 0.5]]);
    expect(far.kind).toBe('none');
    expect(pairSpots([[0.5, 0.5]], [[0.1, 0.1]], far)).toEqual([undefined]);
  });
});

// ---- The tool -----------------------------------------------------------------------------------------------------

const W = 2400;
const H = 1600;
/** x, y (camera fractions), depth (levels), radius (px of the render). */
type Speck = [number, number, number, number];
/** Sensor dust. */
const DUST: Speck[] = [
  [0.12, 0.14, 7, 8],
  [0.62, 0.19, 6, 10],
  [0.84, 0.72, 7, 7]
];
/** A far bird: deep, left alone. */
const BIRD: Speck = [0.4, 0.4, 90, 3];
/** A mark of the scene (plaster, fabric): soft and faint like dust, but it moves with the scene. */
const MARK: Speck = [0.3, 0.7, 7, 8];
const [D0, D1, D2] = DUST as [Speck, Speck, Speck];

function hash(x: number, y: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** The sky as rendered: specks not healed by a stored spot, drawn where the warps (if on) put them. */
async function renderSky(settings: Record<string, unknown>, all: readonly Speck[]): Promise<Buffer> {
  const warped = warpState(settings).active.length > 0;
  const spots = readSpots(settings.RetouchAreas).map((s) => ({ x: s.centerX as number, y: s.centerY as number, r: (s.radius as number) * 7008 }));
  const specks = all
    .filter(([x, y]) => !spots.some((s) => Math.hypot((s.x - x) * 7008, (s.y - y) * 4672) < s.r))
    .map(([x, y, depth, radius]) => {
      const [px, py] = warped ? warp([x, y]) : [x, y];
      return [px * W, py * H, depth, radius] as const;
    });
  const raw = Buffer.alloc(W * H * 3);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      let v = 120 + (40 * j) / H + 5 * (hash(i, j) + hash(j + 7919, i) - 1);
      for (const [cx, cy, depth, radius] of specks) {
        const r2 = (i + 0.5 - cx) ** 2 + (j + 0.5 - cy) ** 2;
        if (r2 < 16 * radius * radius) v -= depth * Math.exp(-r2 / (2 * radius * radius));
      }
      raw.fill(Math.max(0, Math.min(255, Math.round(v))), (j * W + i) * 3, (j * W + i) * 3 + 3);
    }
  }
  return sharp(raw, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

/** One frame of the fake shoot: when, at which aperture, what lies on its sensor and in its scene. */
interface Frame {
  id: number;
  time: string;
  aperture: number;
  specks: Speck[];
  virtualCopy?: boolean;
  format?: string;
  settings?: Record<string, unknown>;
}

const at = (hhmm: string): string => `2026-08-03T${hhmm}:00.000+01:00`;
const ONE: Frame[] = [{ id: 10011, time: at('10:00'), aperture: 11, specks: [...DUST, BIRD] }];
const WARPED = { PerspectiveUpright: 3, LensProfileEnable: 1, LensProfileDistortionScale: 100 };

/**
 * `ai`: when Lightroom flags the photo's AI masks as out of date: "before" the call, "atWrite" of the spots, or
 * "atRender" (a moment after the write, when the render after is asked). Flagged, the fake gives its stored preview
 * (small, source "cache") as the plugin does, until mask_update_ai.
 */
async function setup(initial: Record<string, unknown>, options: { failRender?: number; ai?: 'before' | 'atWrite' | 'atRender'; frames?: Frame[] } = {}) {
  const frames = options.frames ?? ONE;
  const plan = new Map(frames.map((f) => [f.id, f]));
  const fake = await startFake();
  const masks = serveMasks(
    fake,
    frames.map((f) => ({ ...row(10011), id: f.id, virtualCopy: f.virtualCopy ?? true, captureTime: f.time, format: f.format ?? 'RAW' }))
  );
  let flagged = options.ai === 'before';
  let armed = false;
  fake.handlers.mask_read = (payload) => ({
    photos: (payload.ids as number[]).map((id) => ({ ...(masks.state.get(id) as Record<string, unknown>), ai: { needsUpdate: flagged } }))
  });
  fake.handlers.get_photo_info = (payload) => ({
    photos: (payload.ids as number[]).map((id) => {
      const f = plan.get(id) as Frame;
      return {
        id,
        fileName: `DSC${id}.${f.format === 'PSD' ? 'psd' : 'ARW'}`,
        virtualCopy: f.virtualCopy ?? true,
        copyName: (f.virtualCopy ?? true) ? 'select' : undefined,
        captureTime: f.time,
        format: f.format ?? 'RAW',
        camera: 'ILCE-7M4',
        serial: '4012345',
        lens: 'FE 24-70mm F2.8 GM II',
        exposure: `1/1000 sec at ƒ / ${f.aperture}`,
        path: `D:/Travel 2026/DSC${id}.ARW`,
        dimensions: { width: 7008, height: 4672 }
      };
    })
  });
  const store: Record<number, Record<string, unknown>> = Object.fromEntries(
    frames.map((f) => [
      f.id,
      { RetouchAreas: [], PerspectiveUpright: 0, PerspectiveScale: 100, LensProfileEnable: 0, LensProfileDistortionScale: 100, CropAngle: 0, HasCrop: false, ...initial, ...f.settings }
    ])
  );
  const log = withSettings(fake, store);
  const apply = fake.handlers.apply_settings as NonNullable<typeof fake.handlers.apply_settings>;
  fake.handlers.apply_settings = (payload, message) => {
    const wroteSpots = (payload.items as Array<{ settings: Record<string, unknown> }>).some((item) => 'RetouchAreas' in item.settings);
    if (wroteSpots && options.ai === 'atWrite') flagged = true;
    if (wroteSpots && options.ai === 'atRender') armed = true;
    return apply(payload, message);
  };
  fake.handlers.mask_update_ai = (payload) => {
    log.history.push(payload.historyName as string);
    flagged = false;
    return {
      photos: (payload.ids as number[]).map((id) => ({ ...(masks.state.get(id) as Record<string, unknown>), ai: { needsUpdate: false }, aiUpdate: { updated: true, ms: 1500 } })),
      historyName: payload.historyName,
      snapshots: ((payload.snapshotIds as unknown[] | undefined) ?? []).length
    };
  };
  const renders: Array<Record<string, unknown>> = [];
  fake.handlers.export_previews = async (payload) => {
    const id = (payload.ids as number[])[0] as number;
    renders.push({ id, ...(store[id] as Record<string, unknown>) });
    if (options.failRender === renders.length) return { error: { code: 'LR_ERROR', message: 'Export failed' } };
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'p.jpg');
    if (armed) {
      armed = false;
      flagged = true;
    }
    if (flagged) {
      writeFileSync(path, await sharp({ create: { width: 400, height: 267, channels: 3, background: '#808890' } }).jpeg().toBuffer());
      return { dir, previews: [{ id, path, fileName: 'DSC.ARW', source: 'cache', warning: 'Its AI masks are out of date (Lightroom recommends an AI update), so it was not rendered.' }] };
    }
    writeFileSync(path, await renderSky(store[id] as Record<string, unknown>, plan.get(id)?.specks ?? []));
    return { dir, previews: [{ id, path, fileName: 'DSC.ARW', source: 'render' }] };
  };
  const client = await connectMcp(fake.home);
  return { client, store, log, renders, home: fake.home };
}

const centers = (store: Record<number, Record<string, unknown>>, id = 10011): Point[] => readSpots(store[id]?.RetouchAreas).map((s) => [s.centerX as number, s.centerY as number]);
const near = (list: Point[], [x, y]: Speck | Point, reach = 0.003): boolean => list.some((c) => Math.hypot(c[0] - x, c[1] - y) < reach);

describe('remove_dust', () => {
  it('lists and circles the specks on a dry run, leaves the bird alone and writes nothing', async () => {
    const { client, log } = await setup({});
    const out = await callTool(client, 'remove_dust', { id: 10011, dry_run: true, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual([]);
    expect(out.text).toContain('Found 3 spots on #10011');
    expect(out.text).toContain('3 would be healed');
    expect(out.text).toContain('Nothing was written (dry run)');
    expect(out.text).toContain('aimed on the render itself');
    const spots = out.structured?.spots as Array<{ x: number; y: number }>;
    for (const [x, y] of DUST) expect(spots.some((s) => Math.hypot(s.x - x, s.y - y) < 0.004)).toBe(true);
    expect((out.structured?.rejected as { deep: number }).deep).toBeGreaterThan(0);
    expect(out.images).toHaveLength(2);
  }, 60_000);

  it('heals nothing the dust map does not confirm, and says why', async () => {
    const { client, log } = await setup({});
    const out = await callTool(client, 'remove_dust', { id: 10011 });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual([]);
    expect(out.text).toContain('none to heal');
    expect(out.text).toContain('Fewer than two other frames of this body that day');
    expect(out.structured).toMatchObject({ found: 3, dust: 0, notDust: 3, written: false });
  }, 60_000);

  it('heals every speck in one write on a photo without geometry, then finds none of them left', async () => {
    const { client, store, log } = await setup({});
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – remove dust 3 spots']);
    const spots = centers(store);
    expect(spots).toHaveLength(3);
    for (const speck of DUST) expect(near(spots, speck)).toBe(true);
    expect(readSpots(store[10011]?.RetouchAreas).every((s) => s.SpotType === 'heal')).toBe(true);
    expect(out.text).toContain('none of the healed specks is still there');
    expect(out.structured?.stillThere).toEqual([]);
    expect(out.images).toHaveLength(2);
  }, 60_000);

  it('heals every speck inside area, whatever the map says, and nothing outside it', async () => {
    const { client, store } = await setup({});
    const out = await callTool(client, 'remove_dust', { id: 10011, area: { x: 0, y: 0, w: 1, h: 0.5 } });
    expect(out.isError).toBe(false);
    const spots = centers(store);
    expect(spots).toHaveLength(2);
    expect(near(spots, D0) && near(spots, D1)).toBe(true);
    expect(out.text).toContain('inside area');
  }, 60_000);

  it('aims on a render with the lens profile and Upright off, and puts them back in the write of the spots', async () => {
    const { client, store, log, renders } = await setup(WARPED);
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – dust search (geometry off)', 'Claude – remove dust 3 spots']);
    // The second render was made with the warps off, the others with them on.
    expect(renders.map((r) => r.PerspectiveUpright)).toEqual([3, 0, 3]);
    expect(store[10011]).toMatchObject({ PerspectiveUpright: 3, LensProfileDistortionScale: 100 });
    // Spots at the specks' camera positions, not where the warps draw them.
    const spots = centers(store);
    for (const speck of DUST) {
      expect(near(spots, speck)).toBe(true);
      const w = warp([speck[0], speck[1]]);
      expect(Math.hypot(w[0] - speck[0], w[1] - speck[1])).toBeGreaterThan(0.005);
      expect(near(spots, w)).toBe(false);
    }
    expect(out.text).toContain('Aimed on a render with Upright, lens profile distortion off');
    expect(out.text).toContain('put back in the same write as the spots');
    expect(out.text).toContain('none of the healed specks is still there');
    expect(out.structured?.geometryRestored).toBe(true);
  }, 60_000);

  it('skips the specks given by their place on the photo as delivered', async () => {
    const { client, store } = await setup(WARPED);
    const [sx, sy] = warp([D1[0], D1[1]]);
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all', skip: [{ x: sx, y: sy }] });
    expect(out.isError).toBe(false);
    const spots = centers(store);
    expect(spots).toHaveLength(2);
    expect(near(spots, D1, 0.01)).toBe(false);
    expect(out.structured?.skipped).toBe(1);
  }, 60_000);

  it('puts the geometry back when the search with it off fails', async () => {
    const { client, store, log } = await setup(WARPED, { failRender: 2 });
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(true);
    expect(log.history).toEqual(['Claude – dust search (geometry off)', 'Claude – dust search done (geometry back)']);
    expect(store[10011]).toMatchObject({ PerspectiveUpright: 3, LensProfileDistortionScale: 100 });
    expect(readSpots(store[10011]?.RetouchAreas)).toEqual([]);
  }, 60_000);

  it('lets Lightroom recompute the AI masks the new spots put out of date, then checks on a real render', async () => {
    const { client, log } = await setup({}, { ai: 'atWrite' });
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – remove dust 3 spots', 'Claude – update AI masks (after dust)']);
    expect(out.text).toContain('Lightroom recomputed them');
    expect(out.text).toContain('none of the healed specks is still there');
    expect(out.structured).toMatchObject({ healed: 3, checked: true, aiMasksUpdated: true, stillThere: [] });
    expect(out.images).toHaveLength(2);
  }, 60_000);

  it('never takes a stored preview for the render after: a flag that comes late is updated and rendered again', async () => {
    const { client, log, renders } = await setup({}, { ai: 'atRender' });
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – remove dust 3 spots', 'Claude – update AI masks (after dust)']);
    // Before, the refused one, the real one.
    expect(renders).toHaveLength(3);
    expect(out.structured).toMatchObject({ healed: 3, checked: true, aiMasksUpdated: true, stillThere: [] });
  }, 60_000);

  it('says the spots are written and not checked when the render after fails, instead of an error', async () => {
    const { client, store } = await setup({}, { failRender: 2 });
    const out = await callTool(client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(readSpots(store[10011]?.RetouchAreas)).toHaveLength(3);
    expect(out.text).toContain('Healed 3 dust spots');
    expect(out.text).toContain('NOT CHECKED');
    expect(out.structured).toMatchObject({ written: true, healed: 3, checked: false, stillThere: null });
    expect(out.images).toHaveLength(1);
  }, 60_000);

  it('refuses a dry run on a photo Lightroom does not render, and updates its AI masks first on a real run', async () => {
    const dry = await setup({}, { ai: 'before' });
    const refused = await callTool(dry.client, 'remove_dust', { id: 10011, dry_run: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('update_ai_masks');
    expect(dry.log.history).toEqual([]);
    expect(dry.renders).toHaveLength(0);

    const real = await setup({}, { ai: 'before' });
    const out = await callTool(real.client, 'remove_dust', { id: 10011, heal: 'all' });
    expect(out.isError).toBe(false);
    expect(real.log.history).toEqual(['Claude – update AI masks (before dust)', 'Claude – remove dust 3 spots']);
    expect(out.text).toContain('updated first');
    expect(out.structured).toMatchObject({ healed: 3, checked: true, aiMasksUpdated: true });
  }, 60_000);
});

describe('map_dust and remove_dust on the map', () => {
  /** Two frames of a burst (one minute apart) and one twenty minutes later; dust on every sensor, a mark in the burst's scene. */
  const day = (late: number): Frame[] => [
    { id: 10011, time: at('10:00'), aperture: 11, specks: [D0, D1, D2, MARK, BIRD] },
    { id: 10012, time: at('10:01'), aperture: 11, specks: [D0, D1, MARK] },
    { id: 10013, time: at('10:20'), aperture: late, specks: [D0, D1] }
  ];

  it('confirms dust seen on two small-aperture frames twenty minutes apart, not a mark repeated in a burst, and heals only the dust', async () => {
    const { client, store, log } = await setup({}, { frames: day(16) });
    const map = await callTool(client, 'map_dust', { ids: [10011, 10012, 10013] });
    expect(map.isError).toBe(false);
    expect(log.history).toEqual([]);
    const [summary] = map.structured?.days as Array<{ dust: Array<{ x: number; y: number; frames: number[] }>; seenTwice: number; frames: number; smallAperture: number }>;
    expect(summary).toMatchObject({ frames: 3, smallAperture: 3, seenTwice: 1 });
    expect(summary?.dust).toHaveLength(2);
    expect(near(summary?.dust.map((d) => [d.x, d.y] as Point) ?? [], D0, 0.004)).toBe(true);
    expect(near(summary?.dust.map((d) => [d.x, d.y] as Point) ?? [], D1, 0.004)).toBe(true);
    expect(map.text).toContain('2 dust spot(s) confirmed');
    expect(map.images).toHaveLength(1);

    const out = await callTool(client, 'remove_dust', { id: 10011 });
    expect(out.isError).toBe(false);
    expect(log.history).toEqual(['Claude – remove dust 2 spots']);
    const spots = centers(store);
    expect(spots).toHaveLength(2);
    expect(near(spots, D0) && near(spots, D1)).toBe(true);
    expect(out.structured).toMatchObject({ found: 4, dust: 2, notDust: 2 });
    expect(out.text).toContain('Healed only the specks the dust map confirms');
    expect(out.text).toContain('dust (also on #10012, #10013)');
  }, 120_000);

  it("says which frames carry Lightroom's own Dust Removal: they show only the dust it left", async () => {
    const dusted = { FilterList: { Filters: [{ FilterID: 6, Title: '$$$/CRaw/Filter/DustRemoval/FilterPanelTitle=Dust Removal', Images: [{}, {}] }] } };
    const frames = day(16).map((f) => (f.id === 10013 ? { ...f, settings: dusted } : f));
    const { client } = await setup({}, { frames });
    const map = await callTool(client, 'map_dust', { ids: [10011, 10012, 10013] });
    expect(map.isError).toBe(false);
    expect(map.text).toContain("1 with Lightroom's own Dust Removal on");
    expect(map.text).toContain("(Lightroom's Dust Removal on, 2 area(s))");
    expect((map.structured?.days as Array<{ lightroomDust: number }>)[0]?.lightroomDust).toBe(1);
    const out = await callTool(client, 'remove_dust', { id: 10013, dry_run: true });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Lightroom's own Dust Removal is on this photo (2 areas healed");
    expect(out.structured).toMatchObject({ lightroomDust: 2, dust: 2 });
  }, 120_000);

  it('confirms nothing on the burst when the only frame apart is at a wide aperture, but confirms that frame by the burst', async () => {
    const { client } = await setup({}, { frames: day(2.8) });
    const map = await callTool(client, 'map_dust', { ids: [10011, 10012, 10013] });
    expect(map.isError).toBe(false);
    const [summary] = map.structured?.days as Array<{ dust: Array<{ frames: number[] }>; seenTwice: number }>;
    // D0 and D1: on the wide frame, two small-aperture frames twenty minutes away confirm them; the mark stays a burst's.
    expect(summary?.dust.map((d) => d.frames)).toEqual([
      [10011, 10012, 10013],
      [10011, 10012, 10013]
    ]);
    expect(summary?.seenTwice).toBe(1);
    const burst = await callTool(client, 'remove_dust', { id: 10011, dry_run: true });
    expect(burst.structured).toMatchObject({ dust: 0 });
    const wide = await callTool(client, 'remove_dust', { id: 10013, dry_run: true });
    expect(wide.structured).toMatchObject({ dust: 2 });
  }, 120_000);

  it('surveys a warped copy with the geometry off and back, skips a warped master and a PSD, and remove_dust then aims from the survey', async () => {
    const frames: Frame[] = [
      { id: 10011, time: at('10:00'), aperture: 11, specks: [D0, D1, D2, BIRD], settings: WARPED },
      { id: 10012, time: at('10:20'), aperture: 16, specks: [D0, D1] },
      { id: 10013, time: at('10:30'), aperture: 16, specks: [D0, D1], virtualCopy: false, settings: WARPED },
      { id: 10014, time: at('10:40'), aperture: 16, specks: [D0, D1], format: 'PSD' },
      { id: 10015, time: at('10:50'), aperture: 16, specks: [D0, D1] }
    ];
    const { client, store, log, renders } = await setup({}, { frames });
    const map = await callTool(client, 'map_dust', { ids: [10011, 10012, 10013, 10014, 10015] });
    expect(map.isError).toBe(false);
    expect(log.history).toEqual(['Claude – dust map (geometry off)', 'Claude – dust map done (geometry back)']);
    expect(store[10011]).toMatchObject({ PerspectiveUpright: 3, LensProfileDistortionScale: 100 });
    expect(renders.some((r) => r.id === 10013 || r.id === 10014)).toBe(false);
    const photos = map.structured?.photos as Array<{ id: number; status: string; reason?: string; dust?: number }>;
    expect(photos.find((p) => p.id === 10013)).toMatchObject({ status: 'skipped' });
    expect(photos.find((p) => p.id === 10013)?.reason).toContain('a master');
    expect(photos.find((p) => p.id === 10014)).toMatchObject({ status: 'skipped' });
    expect(photos.find((p) => p.id === 10011)).toMatchObject({ status: 'surveyed', dust: 2 });

    const before = renders.length;
    const out = await callTool(client, 'remove_dust', { id: 10011 });
    expect(out.isError).toBe(false);
    expect(log.history.slice(2)).toEqual(['Claude – remove dust 2 spots']);
    // One render before, one after: no render with the geometry off.
    expect(renders.slice(before).map((r) => r.PerspectiveUpright)).toEqual([3, 3]);
    expect(out.text).toContain('Aimed from the survey on disk');
    const spots = centers(store);
    expect(spots).toHaveLength(2);
    expect(near(spots, D0) && near(spots, D1)).toBe(true);
    expect(out.text).toContain('none of the healed specks is still there');

    // A second call reuses every survey: nothing is rendered.
    const again = await callTool(client, 'map_dust', { ids: [10012] });
    expect((again.structured?.photos as Array<{ status: string }>)[0]?.status).toBe('reused');
  }, 120_000);
});
