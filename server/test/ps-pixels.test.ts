/**
 * The Photoshop pixel tools against the fake Photoshop: fractions become document pixels, the
 * plugin gets what the probes confirmed, only Claude's documents are changed, and each tool returns an image.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { coverage, maskBox, placeMask } from '../src/image/selection.js';
import { centerSquare, dodgeBurnCurve, MAX_EXTEND_SHARE, planExtend, pluginSettings, toBounds, toPoints, zoomAround } from '../src/tools/ps-pixels.js';
import { FakePhotoshop } from './fake-photoshop.js';
import { callTool, connectMcp, onCleanup } from './helpers.js';

const SIZE = { width: 7008, height: 4672 };

describe('geometry', () => {
  it('turns fractions into document pixels inside the frame', () => {
    expect(toBounds({ x: 0.25, y: 0.5, w: 0.5, h: 0.25 }, SIZE)).toEqual({ left: 1752, top: 2336, right: 5256, bottom: 3504 });
    expect(toBounds({ x: 0.9, y: 0.9, w: 0.5, h: 0.5 }, SIZE)).toEqual({ left: 6307, top: 4205, right: 7008, bottom: 4672 });
    expect(toPoints([[0, 0], [0.5, 1], [1, 0.5]], SIZE)).toEqual([{ x: 0, y: 0 }, { x: 3504, y: 4672 }, { x: 7008, y: 2336 }]);
  });

  it('zooms around an area with a margin, and on the middle for finishing', () => {
    expect(zoomAround({ left: 3000, top: 1500, right: 3400, bottom: 1900 }, SIZE)).toEqual({ left: 2900, top: 1400, right: 3500, bottom: 2000 });
    expect(zoomAround({ left: 0, top: 0, right: 100, bottom: 100 }, SIZE)).toEqual({ left: 0, top: 0, right: 300, bottom: 300 });
    expect(centerSquare(SIZE)).toEqual({ left: 3154, top: 1986, right: 3854, bottom: 2686 });
  });

  it('plans an extension on one axis, anchored away from the new strips', () => {
    const wide = planExtend(SIZE, '16:9', 'right');
    expect(wide).toMatchObject({ width: 8306, height: 4672, horizontal: 'left', vertical: 'center' });
    expect(wide.strips).toEqual([{ left: 7006, top: 0, right: 8306, bottom: 4672 }]);
    expect(wide.share).toBeCloseTo(1 - 7008 / 8306, 5);
    const both = planExtend({ width: 4000, height: 5000 }, '9:16', 'both');
    expect(both).toMatchObject({ width: 4000, height: 7111, horizontal: 'center', vertical: 'center' });
    expect(both.strips).toEqual([{ left: 0, top: 0, right: 4000, bottom: 1057 }, { left: 0, top: 6053, right: 4000, bottom: 7111 }]);
    expect(planExtend({ width: 4000, height: 5000 }, '9:16', 'top').strips).toEqual([{ left: 0, top: 0, right: 4000, bottom: 2113 }]);
    expect(planExtend(SIZE, '4:5', 'both').share).toBeGreaterThan(MAX_EXTEND_SHARE);
    expect(() => planExtend(SIZE, '16:9', 'top')).toThrow(/grows in width/);
    expect(() => planExtend(SIZE, '3:2', 'both')).toThrow(/already/);
    expect(() => planExtend(SIZE, '4x5', 'both')).toThrow(/form/);
  });

  it('makes dodge and burn curves that move only the midtones', () => {
    expect(dodgeBurnCurve(40)).toEqual([[0, 0], [128, 148], [255, 255]]);
    expect(dodgeBurnCurve(-100)).toEqual([[0, 0], [128, 78], [255, 255]]);
  });

  it('maps the tool settings to the probed descriptor settings', () => {
    expect(pluginSettings('curves', { points: [[0, 0], [255, 255]], channel: 'rgb' })).toEqual({ points: [[0, 0], [255, 255]], channel: 'composite' });
    expect(pluginSettings('selective_color', { corrections: [{ color: 'reds', cyan: 5, magenta: 0, yellow: -5, black: 0 }] })).toEqual({
      corrections: [{ colors: 'radius', cyan: 5, magenta: 0, yellow: -5, black: 0 }]
    });
    expect(pluginSettings('gradient_map', { stops: [{ color: '#ffffff', at: 1 }, { color: '#102030', at: 0 }] })).toEqual({
      stops: [{ r: 16, g: 32, b: 48, at: 0 }, { r: 255, g: 255, b: 255, at: 1 }]
    });
  });
});

describe('selection mask', () => {
  it('puts the selection box Photoshop returns back on the full frame', async () => {
    // A 10 × 5 document whose right half (x 5–10) is selected; Photoshop returns only that box, at scale 1.
    const box = Buffer.alloc(5 * 5, 255);
    const full = await placeMask({ width: 5, height: 5, sourceBounds: { left: 5, top: 0, right: 10, bottom: 5 }, maskBase64: box.toString('base64') }, 10, 5, 20, 10);
    expect(coverage(full)).toBeCloseTo(0.5, 5);
    expect(maskBox(full, 20, 10)).toEqual({ x: 0.5, y: 0, w: 0.5, h: 1 });
    expect(maskBox(Buffer.alloc(200), 20, 10)).toBeNull();
  });
});

// ---- Tools against the fake Photoshop --------------------------------------------------------------------------

const exportsDir = mkdtempSync(join(tmpdir(), 'clb-ps-pixels-'));
const psdPath = join(exportsDir, 'Claude P9 tests', 'DSC01234.psd');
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

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'clb-pspx-'));
  const photoshop = new FakePhotoshop(home);
  photoshop.start();
  onCleanup(() => photoshop.stop());
  const calls: Array<[string, Record<string, any>]> = [];
  const info = (id: number) => ({
    document: { id, name: 'DSC01234.psd', path: id === 3 ? psdPath : 'D:\\Work\\Poster.psd', width: 7008, height: 4672, saved: false, claimed: false },
    layers: [
      { id: 20, name: 'Claude', kind: 'group', depth: 0, claude: true },
      { id: 41, name: 'Claude – warm skin', kind: 'curves', depth: 1, parentID: 20, claude: true },
      { id: 1, name: 'Background', kind: 'pixel', depth: 0, isBackground: true, claude: false }
    ],
    selections: ['sky']
  });
  photoshop.handlers.doc_info = (p) => info((p.documentID as number) ?? 3);
  const jpeg = await sharp({ create: { width: 120, height: 80, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  photoshop.handlers.preview = (p) => {
    calls.push(['preview', p]);
    return { documentID: p.documentID, width: 120, height: 80, jpegBase64: jpeg.toString('base64'), ms: 5 };
  };
  const mask = Buffer.alloc(60 * 20, 255).toString('base64');
  photoshop.handlers.select = (p) => {
    calls.push(['select', p]);
    return { ...info(3), channel: 'Claude – ' + p.name, bounds: { left: 0, top: 0, right: 7008, bottom: 1855 }, mask: { width: 60, height: 20, sourceBounds: { left: 0, top: 0, right: 7008, bottom: 1855 }, maskBase64: mask }, ms: 3400 };
  };
  photoshop.handlers.delete_selection = (p) => {
    calls.push(['delete_selection', p]);
    return info(3);
  };
  photoshop.handlers.adjust = (p) => {
    calls.push(['adjust', p]);
    return { ...info(3), layerIDs: (p.layers as unknown[]).map((_, i) => 50 + i), ms: 30 };
  };
  photoshop.handlers.remove = (p) => {
    calls.push(['remove', p]);
    return { ...info(3), layerID: 60, bounds: { left: 2716, top: 1486, right: 3870, bottom: 2412 }, method: p.method, ms: 12500 };
  };
  photoshop.handlers.extend = (p) => {
    calls.push(['extend', p]);
    return { ...info(7), document: { ...info(7).document, width: p.width, height: p.height, claimed: true }, sourceDocumentID: 3, layerID: 70, ms: 2000 };
  };
  photoshop.handlers.finish = (p) => {
    calls.push(['finish', p]);
    return { ...info(3), layerIDs: { sharpen: 80, grain: 81 }, replaced: 1, ms: 900 };
  };
  const client = await connectMcp(home, { psAttachTimeoutMs: 3000 });
  return { client, calls };
}

describe('ps_select', () => {
  it('sends shapes in pixels and returns the selection drawn in red with its coverage', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_select', { doc: 3, name: 'left face', kind: 'ellipse', area: { x: 0.2, y: 0.1, w: 0.1, h: 0.2 }, feather: 60 });
    expect(result.isError).toBe(false);
    const sent = calls.find((c) => c[0] === 'select')?.[1];
    expect(sent).toMatchObject({ documentID: 3, name: 'left face', kind: 'ellipse', bounds: { left: 1402, top: 467, right: 2102, bottom: 1402 }, feather: 60, mode: 'replace' });
    expect(result.text).toContain('Saved the selection "left face" (ellipse)');
    expect(result.text).toMatch(/40(\.\d)? % of the frame/);
    expect(result.text).toContain('Saved selections (ps_select): sky');
    expect(result.images).toHaveLength(1);
  });

  it('fills luminosity defaults, checks what each kind needs, and refuses a document Claude did not open', async () => {
    const { client, calls } = await setup();
    await callTool(client, 'ps_select', { doc: 3, name: 'shadows', kind: 'luminosity', range: 'shadows' });
    expect(calls.find((c) => c[0] === 'select')?.[1]).toMatchObject({ range: 'shadows', lower: 0, upper: 70, fuzziness: 20 });
    expect((await callTool(client, 'ps_select', { doc: 3, name: 'x', kind: 'polygon' })).text).toContain('needs points');
    expect((await callTool(client, 'ps_select', { doc: 3, name: 'x', kind: 'luminosity', range: 'midtones', lower: 200, upper: 100 })).text).toContain('lower must be below upper');
    const theirs = await callTool(client, 'ps_select', { doc: 9, name: 'sky', kind: 'sky' });
    expect(theirs.isError).toBe(true);
    expect(theirs.text).toContain('NOT_ALLOWED');
  });
});

describe('ps_add_adjustment and ps_dodge_burn', () => {
  it('adds one masked adjustment and returns before / after with the new layer hidden', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_add_adjustment', { doc: 3, name: 'darken sky', selection: 'sky', curves: { points: [[0, 0], [128, 100], [255, 255]] }, blend: 'luminosity' });
    expect(result.isError).toBe(false);
    expect(calls.find((c) => c[0] === 'adjust')?.[1]).toEqual({
      documentID: 3,
      historyName: 'darken sky',
      layers: [{ name: 'darken sky', kind: 'curves', settings: { points: [[0, 0], [128, 100], [255, 255]], channel: 'composite' }, selection: 'sky', feather: 0, blendMode: 'luminosity' }]
    });
    const previews = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    expect(previews[0]).toMatchObject({ hideLayerIDs: [50] });
    expect(previews[1]?.hideLayerIDs).toBeUndefined();
    expect(result.text).toContain('Left: before');
  });

  it('needs exactly one kind and refuses the names kept for removal and finishing', async () => {
    const { client } = await setup();
    expect((await callTool(client, 'ps_add_adjustment', { doc: 3, name: 'x' })).isError).toBe(true);
    expect((await callTool(client, 'ps_add_adjustment', { doc: 3, name: 'x', levels: {}, hue_saturation: {} })).isError).toBe(true);
    const reserved = await callTool(client, 'ps_add_adjustment', { doc: 3, name: 'sharpen sky', levels: { gamma: 1.2 } });
    expect(reserved.text).toContain('reserved');
  });

  it('dodges and burns soft ellipses, one curves layer each, in one step', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_dodge_burn', {
      doc: 3,
      areas: [
        { name: 'face', area: { x: 0.25, y: 0.15, w: 0.1, h: 0.2 }, amount: 40 },
        { selection: 'sky', amount: -30 }
      ]
    });
    expect(result.isError).toBe(false);
    const sent = calls.find((c) => c[0] === 'adjust')?.[1] ?? {};
    expect(sent.historyName).toBe('dodge and burn');
    expect(sent.layers[0]).toEqual({
      name: 'dodge face',
      kind: 'curves',
      settings: { points: [[0, 0], [128, 148], [255, 255]], channel: 'composite' },
      blendMode: 'luminosity',
      shape: { kind: 'ellipse', bounds: { left: 1752, top: 701, right: 2453, bottom: 1635 }, feather: 140 }
    });
    expect(sent.layers[1]).toMatchObject({ name: 'burn sky', selection: 'sky', feather: 0, blendMode: 'luminosity' });
    expect(result.text).toContain('"dodge face" (layer 50, amount 40)');
  });
});

describe('ps_remove', () => {
  it('removes inside a polygon with content-aware by default, and zooms on the area', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_remove', { doc: 3, name: 'seated people', points: [[0.39, 0.32], [0.55, 0.32], [0.55, 0.51]] });
    expect(result.isError).toBe(false);
    expect(calls.find((c) => c[0] === 'remove')?.[1]).toEqual({
      documentID: 3,
      name: 'remove seated people',
      method: 'content_aware',
      shape: { kind: 'polygon', points: [{ x: 2733, y: 1495 }, { x: 3854, y: 1495 }, { x: 3854, y: 2383 }], expand: 12 }
    });
    const zoom = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    expect(zoom[0]).toMatchObject({ hideLayerIDs: [60], bounds: { left: 2428, top: 1084, right: 4159, bottom: 2815 } });
    expect(result.text).toContain('Content-Aware Fill (local)');
  });

  it('says when Remove may use the cloud, and needs exactly one area', async () => {
    const { client } = await setup();
    const result = await callTool(client, 'ps_remove', { doc: 3, selection: 'sky', method: 'remove' });
    expect(result.text).toContain("may have used Adobe's cloud");
    const both = await callTool(client, 'ps_remove', { doc: 3, selection: 'sky', area: { x: 0, y: 0, w: 0.1, h: 0.1 } });
    expect(both.text).toContain('exactly one of selection, points or area');
  });
});

describe('ps_extend and ps_finish', () => {
  it('extends on a new document with the planned canvas and strips, and refuses too much invention', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_extend', { doc: 3, ratio: '16:9', side: 'right' });
    expect(result.isError).toBe(false);
    expect(calls.find((c) => c[0] === 'extend')?.[1]).toEqual({
      documentID: 3, name: 'extend 16:9', title: 'DSC01234 16x9', width: 8306, height: 4672, horizontal: 'left', vertical: 'center',
      strips: [{ left: 7006, top: 0, right: 8306, bottom: 4672 }]
    });
    expect(result.text).toContain('Made doc 7, 8306×4672 (16:9)');
    expect(result.text).toContain('Not saved yet');
    const tooMuch = await callTool(client, 'ps_extend', { doc: 3, ratio: '4:5' });
    expect(tooMuch.isError).toBe(true);
    expect(tooMuch.text).toContain('crop toward that ratio');
  });

  it('sharpens and adds grain with defaults, zooming 1:1 on the middle', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_finish', { doc: 3, sharpen: {}, grain: {} });
    expect(result.isError).toBe(false);
    expect(calls.find((c) => c[0] === 'finish')?.[1]).toEqual({
      documentID: 3,
      sharpen: { method: 'smart', amount: 80, radius: 1, noiseReduction: 0 },
      grain: { amount: 4 }
    });
    const zoom = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    expect(zoom[0]).toMatchObject({ size: 700, hideLayerIDs: [80, 81], bounds: { left: 3154, top: 1986, right: 3854, bottom: 2686 } });
    expect(result.text).toContain('replaced 1 earlier finishing layer');
    expect((await callTool(client, 'ps_finish', { doc: 3 })).isError).toBe(true);
  });
});
