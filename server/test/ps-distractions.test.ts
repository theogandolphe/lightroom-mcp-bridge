/**
 * ps_find_distractions against the fake Photoshop, whose previews draw a sky with two power lines and a short cable
 * unless the removal layer is hidden: the tool asks the plugin for the wire removal, finds the places that changed by
 * comparing renders, merges the parallel lines into one place, shows the largest at 1:1, hides finishing layers in every
 * render, and answers plainly when Photoshop finds nothing, when the plugin is too old and for people (refused).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChangedArea } from '../src/image/changes.js';
import { distractionLayerName, mergeAreas, zoomWindow, ZOOM_EDGE } from '../src/tools/ps-distractions.js';
import { FakePhotoshop } from './fake-photoshop.js';
import { callTool, connectMcp, onCleanup } from './helpers.js';

function area(x: number, y: number, w: number, h: number, pixels: number): ChangedArea {
  return { x, y, w, h, cx: x + w / 2, cy: y + h / 2, sharePct: pixels / 100, pixels };
}

describe('places to judge', () => {
  it('merges areas that touch or nearly touch, keeps the others apart, largest first', () => {
    const zones = mergeAreas([
      area(0, 0, 0.18, 0.12, 400),
      area(0, 0, 0.13, 0.1, 350),
      area(0.135, 0.385, 0.03, 0.035, 130),
      area(0.004, 0.105, 0.05, 0.02, 30),
      area(0.96, 0.345, 0.04, 0.02, 60)
    ]);
    expect(zones).toHaveLength(3);
    expect(zones[0]).toMatchObject({ x: 0, y: 0, w: 0.18, h: 0.125, pixels: 780, areas: 3 });
    // The zoom goes to the largest piece, not to the middle of the merged box.
    expect(zones[0]).toMatchObject({ fx: 0.09, fy: 0.06 });
    expect(zones.map((z) => z.pixels)).toEqual([780, 130, 60]);
    expect(mergeAreas([])).toEqual([]);
  });

  it('shows a small place whole at 1:1 and a large one by its middle, inside the frame', () => {
    const size = { width: 4485, height: 6727 };
    const small = zoomWindow({ x: 0.96, y: 0.345, w: 0.04, h: 0.02, fx: 0.98, fy: 0.355, sharePct: 0.01, pixels: 60, areas: 1 }, size);
    expect(small.whole).toBe(true);
    expect(small.bounds.right).toBe(4485);
    expect(small.bounds.right - small.bounds.left).toBe(small.bounds.bottom - small.bounds.top);
    expect(small.bounds.right - small.bounds.left).toBeGreaterThanOrEqual(300);
    const large = zoomWindow({ x: 0, y: 0.26, w: 0.31, h: 0.24, fx: 0.2, fy: 0.37, sharePct: 0.13, pixels: 1262, areas: 4 }, size);
    expect(large.whole).toBe(false);
    expect(large.bounds).toEqual({ left: 447, top: 2039, right: 447 + ZOOM_EDGE, bottom: 2039 + ZOOM_EDGE });
  });

  it('names a second run "… 2"', () => {
    const info = (names: string[]) => ({ document: { id: 1 }, layers: names.map((name, i) => ({ id: i + 1, name, depth: 0, claude: true })), selections: [] }) as any;
    expect(distractionLayerName(info([]), 'wires')).toBe('remove distractions (wires)');
    expect(distractionLayerName(info(['Claude – remove distractions (wires)']), 'wires')).toBe('remove distractions (wires) 2');
  });
});

// ---- The tool against the fake Photoshop ----------------------------------------------------------------------

const DOC = { width: 2400, height: 1600 };
/** Two power lines (40 px apart) and a short cable, as [x1, y1, x2, y2]. */
const WIRES: Array<[number, number, number, number]> = [
  [0, 300, 900, 0],
  [0, 340, 1000, 0],
  [2000, 1000, 2100, 1050]
];
const REMOVAL_LAYER = 90;

function distance(x: number, y: number, [x1, y1, x2, y2]: [number, number, number, number]): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(x - (x1 + t * dx), y - (y1 + t * dy));
}

/** The sky, with the wires unless the removal layer shows. */
async function renderSky(bounds: { left: number; top: number; right: number; bottom: number } | undefined, size: number, wires: boolean): Promise<Buffer> {
  const b = bounds ?? { left: 0, top: 0, right: DOC.width, bottom: DOC.height };
  const rw = b.right - b.left;
  const rh = b.bottom - b.top;
  const k = Math.min(1, size / Math.max(rw, rh));
  const width = Math.max(1, Math.round(rw * k));
  const height = Math.max(1, Math.round(rh * k));
  const raw = Buffer.alloc(width * height * 3);
  for (let j = 0; j < height; j++) {
    for (let i = 0; i < width; i++) {
      const x = b.left + (i + 0.5) / k;
      const y = b.top + (j + 0.5) / k;
      let v = 200 - (40 * y) / DOC.height;
      if (wires && WIRES.some((w) => distance(x, y, w) < 3)) v -= 90;
      raw.fill(Math.round(v), (j * width + i) * 3, (j * width + i) * 3 + 3);
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality: 92 }).toBuffer();
}

const exportsDir = mkdtempSync(join(tmpdir(), 'clb-ps-distractions-'));
const psdPath = join(exportsDir, 'Travel 26 - 114712 - removals', 'DSC02002.psd');
const previousExportDir = process.env.CLB_EXPORT_DIR;

beforeAll(() => {
  process.env.CLB_EXPORT_DIR = exportsDir;
  mkdirSync(join(exportsDir, 'Travel 26 - 114712 - removals'), { recursive: true });
  writeFileSync(psdPath, 'fake psd');
});

afterAll(() => {
  if (previousExportDir === undefined) delete process.env.CLB_EXPORT_DIR;
  else process.env.CLB_EXPORT_DIR = previousExportDir;
});

async function setup(options: { answer?: 'removed' | 'nothing' | 'old'; path?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'clb-psdistract-'));
  const photoshop = new FakePhotoshop(home);
  photoshop.start();
  onCleanup(() => photoshop.stop());
  const calls: Array<[string, Record<string, any>]> = [];
  const layers: Array<Record<string, unknown>> = [
    { id: 20, name: 'Claude', kind: 'group', depth: 0, claude: true },
    { id: 80, name: 'Claude – sharpen', kind: 'pixel', depth: 1, parentID: 20, claude: true },
    { id: 7, name: 'Claude – remove five power lines', kind: 'pixel', depth: 1, parentID: 20, claude: true },
    { id: 1, name: 'Background', kind: 'pixel', depth: 0, isBackground: true, claude: false }
  ];
  const info = () => ({
    document: { id: 3, name: 'DSC02002.psd', path: options.path ?? psdPath, width: DOC.width, height: DOC.height, saved: true, claimed: false },
    layers,
    selections: []
  });
  photoshop.handlers.doc_info = () => info();
  photoshop.handlers.preview = async (p) => {
    calls.push(['preview', p]);
    const hidden = (p.hideLayerIDs as number[] | undefined) ?? [];
    const removed = layers.some((l) => l.id === REMOVAL_LAYER) && !hidden.includes(REMOVAL_LAYER);
    const jpeg = await renderSky(p.bounds as any, p.size as number, !removed);
    return { documentID: 3, width: 0, height: 0, level: 0, jpegBase64: jpeg.toString('base64'), ms: 5 };
  };
  photoshop.handlers.find_distractions = (p) => {
    calls.push(['find_distractions', p]);
    if (options.answer === 'old') return { error: { code: 'UNKNOWN_COMMAND', message: 'Unknown Photoshop plugin command: find_distractions' } };
    if (options.answer === 'nothing') return { error: { code: 'NOT_FOUND', message: "Couldn't find any wire distractions. (-25920)" } };
    layers.splice(3, 0, { id: REMOVAL_LAYER, name: `Claude – ${p.name}`, kind: 'pixel', depth: 1, parentID: 20, claude: true });
    return { ...info(), layerID: REMOVAL_LAYER, kind: p.kind, ms: 30400 };
  };
  const client = await connectMcp(home, { psAttachTimeoutMs: 3000 });
  return { client, calls };
}

describe('ps_find_distractions', () => {
  it('removes the wires on a new patch layer and shows every place that changed, the largest at 1:1', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_find_distractions', { doc: 3 });
    expect(result.isError).toBe(false);
    expect(calls.find((c) => c[0] === 'find_distractions')?.[1]).toEqual({ documentID: 3, name: 'remove distractions (wires)', kind: 'wires' });
    const previews = calls.filter((c) => c[0] === 'preview').map((c) => c[1]);
    // Before and after, with the sharpen stamp hidden in both (it would hide the fills).
    expect(previews[0]).toMatchObject({ size: 1600, hideLayerIDs: [80, REMOVAL_LAYER] });
    expect(previews[1]).toMatchObject({ size: 1600, hideLayerIDs: [80] });
    const structured = result.structured as any;
    expect(structured).toMatchObject({ removed: true, kind: 'wires', layerIDs: [REMOVAL_LAYER], generativeAI: false });
    expect(structured.summary).toContain('Generative AI: not used');
    // The two power lines are one place, the cable another.
    expect(structured.places).toHaveLength(2);
    const [lines, cable] = structured.places;
    expect(lines.x).toBeLessThan(0.01);
    expect(lines.x + lines.w).toBeGreaterThan(0.38);
    expect(lines.areas).toBeGreaterThanOrEqual(1);
    expect(cable.x).toBeGreaterThan(0.8);
    expect(cable.zoom).toMatchObject({ oneToOne: true, whole: true });
    expect(lines.zoom).toMatchObject({ oneToOne: true, whole: false });
    // Each zoom is rendered at 1:1 (size = side of the region), before (layer hidden) then after.
    const zoomRenders = previews.filter((p) => p.bounds);
    expect(zoomRenders).toHaveLength(4);
    for (const p of zoomRenders) expect(p.size).toBe(p.bounds.right - p.bounds.left);
    expect(zoomRenders.map((p) => p.hideLayerIDs)).toEqual([[80, REMOVAL_LAYER], [80], [80, REMOVAL_LAYER], [80]]);
    expect(result.images).toHaveLength(3);
    expect(result.text).toContain('Removed wires and cables with Photoshop\'s Find Distractions (Remove Tool) on layer 90 "Claude – remove distractions (wires)"');
    expect(result.text).toMatch(/in 2 places, largest first:\n1\. x 0\.00–0\.4\d, y 0\.00–0\.2\d/);
    expect(result.text).toContain('Run ps_finish again');
  });

  it('shows no zoom when zooms is 0', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_find_distractions', { doc: 3, zooms: 0 });
    expect(result.isError).toBe(false);
    expect(result.images).toHaveLength(1);
    expect(calls.filter((c) => c[0] === 'preview')).toHaveLength(2);
  });

  it('says plainly when Photoshop finds no wires, and changes nothing', async () => {
    const { client, calls } = await setup({ answer: 'nothing' });
    const result = await callTool(client, 'ps_find_distractions', { doc: 3 });
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Photoshop found no wires and cables in doc 3: nothing was changed');
    expect(result.structured).toMatchObject({ removed: false, kind: 'wires' });
    expect(calls.some((c) => c[0] === 'preview')).toBe(false);
  });

  it('asks for a Reload when the plugin has no Find Distractions, refuses people and documents that are not Claude\'s', async () => {
    const old = await setup({ answer: 'old' });
    const reload = await callTool(old.client, 'ps_find_distractions', { doc: 3 });
    expect(reload.isError).toBe(true);
    expect(reload.text).toContain('RELOAD_NEEDED');
    const people = await setup();
    const refused = await callTool(people.client, 'ps_find_distractions', { doc: 3, kind: 'people' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('[UNSUPPORTED]');
    expect(refused.text).toContain("Adobe's cloud");
    expect(people.calls.some((c) => c[0] === 'find_distractions')).toBe(false);
    const theirs = await setup({ path: 'D:\\Travel 2026\\Coast\\DSC02002.psd' });
    const mine = await callTool(theirs.client, 'ps_find_distractions', { doc: 3 });
    expect(mine.isError).toBe(true);
    expect(mine.text).toContain('NOT_ALLOWED');
    const strict = await callTool(theirs.client, 'ps_find_distractions', { doc: 3, area: { x: 0, y: 0, w: 1, h: 1 } });
    expect(strict.isError).toBe(true);
  });
});
