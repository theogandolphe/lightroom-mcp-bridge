/**
 * ps_remove_dust against the fake Photoshop, whose previews render a synthetic dusty sky for the region and size asked:
 * the tool finds the spots where they are, hides finishing layers for the search, removes them all in one selection of
 * ellipses and one fill, and says when the plugin is too old.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { densestWindow, dustScale, planDustTiles, spotEllipse } from '../src/image/dust-search.js';
import { FakePhotoshop } from './fake-photoshop.js';
import { callTool, connectMcp, onCleanup } from './helpers.js';

describe('dust tiles and ellipses', () => {
  it('searches a 33 MP photo at half size and a small one at full size', () => {
    expect(dustScale({ width: 7008, height: 4672 })).toBe(2);
    expect(dustScale({ width: 2400, height: 1600 })).toBe(1);
    expect(dustScale({ width: 20000, height: 14000 })).toBe(4);
  });

  it('shares the area out between tiles of at most 4096 px, each with a margin of context', () => {
    const size = { width: 8306, height: 4672 };
    const tiles = planDustTiles({ left: 0, top: 0, right: 8306, bottom: 4672 }, size, 2);
    expect(tiles).toHaveLength(6);
    for (const t of tiles) {
      expect(t.region.right - t.region.left).toBeLessThanOrEqual(4096);
      expect(t.region.bottom - t.region.top).toBeLessThanOrEqual(4096);
      expect(t.region.left).toBeLessThanOrEqual(t.core.left);
      expect(t.region.right).toBeGreaterThanOrEqual(t.core.right);
    }
    const cores = tiles.reduce((sum, t) => sum + (t.core.right - t.core.left) * (t.core.bottom - t.core.top), 0);
    expect(cores).toBe(8306 * 4672);
    expect(tiles[0]).toEqual({ core: { left: 0, top: 0, right: 2769, bottom: 2336 }, region: { left: 0, top: 0, right: 2961, bottom: 2528 } });
    const sky = planDustTiles({ left: 0, top: 0, right: 7008, bottom: 1500 }, { width: 7008, height: 4672 }, 2);
    expect(sky.map((t) => t.core.bottom)).toEqual([1500, 1500]);
    expect(sky[0]?.region.bottom).toBe(1692);
  });

  it('removes twice the spot, at least 45 finder pixels, inside the frame, and zooms where most spots are', () => {
    const size = { width: 7008, height: 4672 };
    expect(spotEllipse({ x: 1000, y: 800, d: 60, depth: 3, roughness: 0.5 }, size, 2)).toEqual({ left: 940, top: 740, right: 1060, bottom: 860 });
    expect(spotEllipse({ x: 10, y: 800, d: 20, depth: 3, roughness: 0.5 }, size, 2)).toEqual({ left: 0, top: 755, right: 55, bottom: 845 });
    const spots = [{ x: 6500, y: 400 }, { x: 6700, y: 600 }, { x: 6600, y: 300 }, { x: 1000, y: 3000 }].map((p) => ({ ...p, d: 40, depth: 3, roughness: 0.5 }));
    const box = densestWindow(spots, size, 1335);
    expect(box.right).toBe(7008);
    expect(box.right - box.left).toBe(1335);
    expect(spots.filter((s) => s.x >= box.left && s.y >= box.top && s.y < box.bottom)).toHaveLength(3);
  });
});

// ---- The tool against the fake Photoshop ----------------------------------------------------------------------

const DOC = { width: 2400, height: 1600 };
/** Dust (x, y, depth in levels, radius in px) and a bird (deep). */
const DUST: Array<[number, number, number, number]> = [
  [300, 200, 8, 8],
  [1500, 300, 6, 10],
  [2000, 1200, 7, 7]
];
const BIRD: [number, number, number, number] = [800, 600, 90, 3];

/** Noise that depends on the document pixel only, so overlapping renders agree. */
function hash(x: number, y: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function sky(x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  let v = 120 + (40 * y) / DOC.height + 5 * (hash(xi, yi) + hash(yi + 7919, xi) - 1);
  for (const [cx, cy, depth, radius] of [...DUST, BIRD]) {
    const r2 = (x - cx) ** 2 + (y - cy) ** 2;
    if (r2 < 16 * radius * radius) v -= depth * Math.exp(-r2 / (2 * radius * radius));
  }
  return Math.max(0, Math.min(255, v));
}

async function renderSky(bounds: { left: number; top: number; right: number; bottom: number } | undefined, size: number): Promise<{ jpeg: Buffer; width: number; height: number }> {
  const b = bounds ?? { left: 0, top: 0, right: DOC.width, bottom: DOC.height };
  const rw = b.right - b.left;
  const rh = b.bottom - b.top;
  const k = Math.min(1, size / Math.max(rw, rh));
  const width = Math.max(1, Math.round(rw * k));
  const height = Math.max(1, Math.round(rh * k));
  const raw = Buffer.alloc(width * height * 3);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const v = Math.round(sky(b.left + (i + 0.5) / k, b.top + (j + 0.5) / k));
      raw.fill(v, (j * width + i) * 3, (j * width + i) * 3 + 3);
    }
  }
  return { jpeg: await sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer(), width, height };
}

const exportsDir = mkdtempSync(join(tmpdir(), 'clb-ps-dust-'));
const psdPath = join(exportsDir, 'Claude P9 tests', 'DSC02001.psd');
const previousExportDir = process.env.CLB_EXPORT_DIR;

beforeAll(() => {
  process.env.CLB_EXPORT_DIR = exportsDir;
  mkdirSync(join(exportsDir, 'Claude P9 tests'), { recursive: true });
  writeFileSync(psdPath, 'fake psd');
});

afterAll(() => {
  if (previousExportDir === undefined) delete process.env.CLB_EXPORT_DIR;
  else process.env.CLB_EXPORT_DIR = previousExportDir;
});

async function setup(options: { dustLayer?: boolean; oldPlugin?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'clb-psdust-'));
  const photoshop = new FakePhotoshop(home);
  photoshop.start();
  onCleanup(() => photoshop.stop());
  const calls: Array<[string, Record<string, any>]> = [];
  const layers = [
    { id: 20, name: 'Claude', kind: 'group', depth: 0, claude: true },
    { id: 80, name: 'Claude – sharpen', kind: 'pixel', depth: 1, parentID: 20, claude: true },
    ...(options.dustLayer ? [{ id: 61, name: 'Claude – remove dust', kind: 'pixel', depth: 1, parentID: 20, claude: true }] : []),
    { id: 1, name: 'Background', kind: 'pixel', depth: 0, isBackground: true, claude: false }
  ];
  const info = () => ({
    document: { id: 3, name: 'DSC02001.psd', path: psdPath, width: DOC.width, height: DOC.height, saved: true, claimed: false },
    layers,
    selections: []
  });
  photoshop.handlers.doc_info = () => info();
  photoshop.handlers.preview = async (p) => {
    calls.push(['preview', p]);
    const out = await renderSky(p.bounds as any, p.size as number);
    return { documentID: 3, width: out.width, height: out.height, level: 0, jpegBase64: out.jpeg.toString('base64'), ms: 5 };
  };
  photoshop.handlers.remove = (p) => {
    calls.push(['remove', p]);
    if (options.oldPlugin) return { error: { code: 'INVALID_PARAMS', message: 'Unknown selection kind: ellipses.' } };
    return { ...info(), layerID: 90, bounds: { left: 0, top: 0, right: 2400, bottom: 1600 }, method: 'content_aware', ms: 4200 };
  };
  const client = await connectMcp(home, { psAttachTimeoutMs: 3000 });
  return { client, calls };
}

describe('ps_remove_dust', () => {
  it('finds the dust where it is on a dry run, with the sharpen layer hidden, and changes nothing', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_remove_dust', { doc: 3, dry_run: true });
    expect(result.isError).toBe(false);
    expect(calls.some((c) => c[0] === 'remove')).toBe(false);
    const previews = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    expect(previews[0]).toMatchObject({ size: 2400, bounds: { left: 0, top: 0, right: 2400, bottom: 1600 }, hideLayerIDs: [80] });
    expect(previews.every((p) => JSON.stringify(p.hideLayerIDs) === '[80]')).toBe(true);
    const spots = (result.structured as any).spots as Array<{ x: number; y: number }>;
    expect(spots).toHaveLength(DUST.length);
    for (const [x, y] of DUST) expect(spots.some((s) => Math.abs(s.x * DOC.width - x) < 4 && Math.abs(s.y * DOC.height - y) < 4)).toBe(true);
    expect((result.structured as any).rejected.deep).toBeGreaterThan(0);
    expect(result.text).toContain('Found 3 spots in doc 3');
    expect(result.text).toContain('Nothing was changed (dry run)');
    expect(result.images).toHaveLength(2);
  });

  it('removes every spot in one selection of ellipses and one fill, and says to sharpen again', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_remove_dust', { doc: 3 });
    expect(result.isError).toBe(false);
    const sent = calls.find((c) => c[0] === 'remove')?.[1];
    expect(sent).toMatchObject({ documentID: 3, name: 'remove dust', method: 'content_aware', shape: { kind: 'ellipses', expand: 5 } });
    expect(sent?.shape.ellipses).toHaveLength(3);
    for (const e of sent?.shape.ellipses ?? []) expect(e.right - e.left).toBeGreaterThanOrEqual(44);
    const previews = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    expect(previews.some((p) => JSON.stringify(p.hideLayerIDs) === '[80,90]')).toBe(true);
    expect(result.text).toContain('Removed 3 spots from doc 3 with one Content-Aware Fill (local) on layer 90 "Claude – remove dust"');
    expect(result.text).toContain('Run ps_finish again');
    expect(result.images).toHaveLength(2);
  });

  it('names a second pass "remove dust 2", searches only an area when given, and says when the plugin is too old', async () => {
    const again = await setup({ dustLayer: true });
    await callTool(again.client, 'ps_remove_dust', { doc: 3, area: { x: 0, y: 0, w: 0.5, h: 0.5 } });
    expect(again.calls.find((c) => c[0] === 'remove')?.[1].name).toBe('remove dust 2');
    expect(again.calls.find((c) => c[0] === 'remove')?.[1].shape.ellipses).toHaveLength(1);
    const old = await setup({ oldPlugin: true });
    const refused = await callTool(old.client, 'ps_remove_dust', { doc: 3 });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('RELOAD_NEEDED');
  });
});
