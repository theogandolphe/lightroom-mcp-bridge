import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { buildPair } from '../src/image/pair.js';
import { seriesReport } from '../src/image/series.js';
import { computeStats, hueName, hueOf, statsText } from '../src/image/stats.js';
import { previewsDir } from '../src/lr/previews.js';
import { EditSession, MAX_BEFORES } from '../src/session.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings } from './settings-store.js';

type Rgb = [number, number, number];

function flat(color: Rgb, width = 200, height = 100): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: color[0], g: color[1], b: color[2] } } }).png().toBuffer();
}

/** Left half one color, right half another (PNG: no JPEG bleeding between the halves). */
async function halves(left: Rgb, right: Rgb, width = 200, height = 100): Promise<Buffer> {
  const half = await flat(right, width / 2, height);
  return sharp(await flat(left, width, height)).composite([{ input: half, left: width / 2, top: 0 }]).png().toBuffer();
}

/** Fake export: one color per photo id. */
function fakeExport(fake: FakeLightroom, colors: Record<number, Rgb>): void {
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      const color = colors[id];
      if (!color) {
        previews.push({ id, fileName: `DSC${id}.ARW`, error: 'Export failed' });
        continue;
      }
      const path = join(dir, `DSC${id}.jpg`);
      writeFileSync(path, await sharp(await flat(color, 300, 200)).jpeg().toBuffer());
      previews.push({ id, path, fileName: `DSC${id}.ARW`, source: payload.mode === 'cache' ? 'cache' : 'render' });
    }
    return { dir, previews };
  };
}

describe('color figures', () => {
  it('names hues like the color mixer', () => {
    expect(hueName(hueOf(255, 0, 0))).toBe('red');
    expect(hueName(hueOf(230, 140, 60))).toBe('orange');
    expect(hueName(hueOf(230, 220, 40))).toBe('yellow');
    expect(hueName(hueOf(40, 200, 60))).toBe('green');
    expect(hueName(hueOf(40, 200, 200))).toBe('aqua');
    expect(hueName(hueOf(40, 80, 220))).toBe('blue');
    expect(hueName(hueOf(140, 60, 220))).toBe('purple');
    expect(hueName(hueOf(220, 60, 180))).toBe('magenta');
  });

  it('measures saturation, the main colors and the mean hue', async () => {
    const stats = await computeStats(await halves([220, 130, 60], [60, 110, 220]));
    expect(stats.colors.map((c) => c.name).sort()).toEqual(['blue', 'orange']);
    expect(stats.colors[0]?.sharePct).toBeCloseTo(50, 0);
    expect(stats.saturation.mean).toBeGreaterThan(65);
    const skin = await computeStats(await flat([205, 150, 120]));
    expect(skin.meanHue.hue).toBeGreaterThan(15);
    expect(skin.meanHue.hue).toBeLessThan(30);
    expect(skin.meanHue.saturationPct).toBe(41);
    expect(statsText(skin)).toContain('(hue 21°, saturation 41 %)');
    const grey = await computeStats(await flat([128, 128, 128]));
    expect(grey.colors).toEqual([]);
    expect(statsText(grey)).toContain('No clearly colored area');
  });

  it('tells warm light (cool shadows) from a cast (everything warm)', async () => {
    const goldenHour = await computeStats(await halves([70, 80, 95], [230, 190, 140]));
    expect(goldenHour.light.highlightsWarmth).toBeGreaterThan(25);
    expect(goldenHour.light.shadowsWarmth).toBeLessThan(0);
    const cast = await computeStats(await halves([95, 75, 55], [230, 190, 140]));
    expect(cast.light.shadowsWarmth).toBeGreaterThan(10);
  });

  it('measures a rectangle of the image', async () => {
    const image = await halves([200, 60, 50], [50, 80, 200]);
    const left = await computeStats(image, { x: 0, y: 0, w: 0.4, h: 1 });
    const right = await computeStats(image, { x: 0.6, y: 0.2, w: 0.4, h: 0.5 });
    expect(left.meanRgb).toEqual({ r: 200, g: 60, b: 50 });
    expect(right.meanRgb).toEqual({ r: 50, g: 80, b: 200 });
    // A rectangle that runs past the edge is cut to the image.
    const edge = await computeStats(image, { x: 0.9, y: 0.9, w: 0.5, h: 0.5 });
    expect(edge.meanRgb.b).toBe(200);
  });

  it('puts two images side by side', async () => {
    const pair = await buildPair(await flat([255, 0, 0], 300, 200), await flat([0, 0, 255], 200, 300), 150);
    expect(pair.width).toBe(150 + 12 + 100);
    expect(pair.height).toBe(150);
  });
});

describe('series report', () => {
  it('names the photos that stand apart from the medians', async () => {
    const rows = [
      { label: '#1', stats: await computeStats(await flat([120, 120, 120])) },
      { label: '#2', stats: await computeStats(await flat([124, 122, 120])) },
      { label: '#3', stats: await computeStats(await flat([170, 168, 166])) },
      { label: '#4', stats: await computeStats(await flat([140, 120, 100])) }
    ];
    const report = seriesReport(rows);
    expect(report.outliers.map((o) => o.label)).toEqual(['#3', '#4']);
    expect(report.outliers[0]?.reasons[0]).toContain('brighter');
    expect(report.outliers[1]?.reasons.join(' ')).toContain('warmer');
    expect(report.lines[0]).not.toContain('←');
  });
});

describe('before images of a session', () => {
  it('keeps the first render of an unchanged photo only', () => {
    const session = new EditSession();
    session.rememberBefore(1, Buffer.from('a'));
    session.rememberBefore(1, Buffer.from('b'));
    expect(session.before(1)?.toString()).toBe('a');
    session.mark([2]);
    session.rememberBefore(2, Buffer.from('late'));
    expect(session.before(2)).toBeUndefined();
    for (let id = 100; id < 100 + MAX_BEFORES; id++) session.rememberBefore(id, Buffer.from('x'));
    expect(session.before(1)).toBeUndefined();
    expect(session.before(100 + MAX_BEFORES - 1)).toBeDefined();
  });
});

describe('judging tools', () => {
  it('get_preview measures regions and outlines them', async () => {
    const fake = await startFake();
    fakeExport(fake, { 7: [205, 150, 120] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 7, regions: [{ name: 'face', x: 0.4, y: 0.1, w: 0.2, h: 0.3 }] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Region 1 "face" (x 0.4–0.6, y 0.1–0.4): luminance mean');
    expect(out.text).toMatch(/hue 2\d°, saturation 4\d %/);
    expect((out.structured?.regions as unknown[]).length).toBe(1);
    const bad = await callTool(client, 'get_preview', { id: 7, regions: [{ x: 0.4, y: 0.1, width: 0.2, h: 0.3 }] });
    expect(bad.isError).toBe(true);
  });

  it('get_preview puts the checks in the structured result (the Claude app shows only that part)', async () => {
    const fake = await startFake();
    fakeExport(fake, { 7: [20, 160, 200] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_preview', { id: 7, stats: true, regions: [{ name: 'sky', x: 0, y: 0, w: 1, h: 0.3 }] });
    expect(out.isError).toBe(false);
    // Aqua is judged on named regions only: the whole-frame list stays empty for a flat cyan frame.
    expect(out.structured?.checks).toEqual([]);
    const [sky] = out.structured?.regions as Array<{ checks: string[] }>;
    expect(sky?.checks.join(' ')).toContain('the sky reads cyan');
    expect(out.text).toContain('Check: the sky reads cyan');
  });

  it('compare_photos shows the session start against the current render', async () => {
    const fake = await startFake();
    const colors: Record<number, Rgb> = { 7: [90, 90, 90] };
    fakeExport(fake, colors);
    withSettings(fake, { 7: { Exposure2012: 0 } });
    const client = await connectMcp(fake.home);
    await callTool(client, 'get_preview', { id: 7 });
    await callTool(client, 'set_develop_settings', { ids: [7], set: { Exposure: 1 } });
    colors[7] = [170, 150, 130];
    // A render after the change must not replace the "before".
    await callTool(client, 'get_preview', { id: 7 });
    const out = await callTool(client, 'compare_photos', { id: 7, regions: [{ name: 'wall', x: 0, y: 0, w: 0.5, h: 0.5 }] });
    expect(out.isError).toBe(false);
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain('Left: the same photo at the start of this session.');
    // A flat grey frame is "soft at capture": pushing it 60 levels is reported as a change check, in the text and in the structured result.
    expect((out.structured?.checks as { change: string[] }).change.join(' ')).toContain('soft at capture');
    expect(out.text).toContain('Change — Check: soft at capture');
    expect(out.text).toMatch(/luminance mean 90 → 15\d \(\+6\d\)/);
    expect(out.text).toContain('Before — Region 1 "wall"');
    expect(out.text).toContain('After  — Region 1 "wall"');
  });

  it('compare_photos falls back to the master of a virtual copy, or says what to do', async () => {
    const fake = await startFake();
    fakeExport(fake, { 7: [170, 150, 130], 3: [90, 90, 90], 9: [10, 10, 10] });
    fake.handlers.get_photo_info = (payload) => ({
      photos: (payload.ids as number[]).map((id) => (id === 7 ? { id, virtualCopy: true, masterId: 3 } : { id }))
    });
    const client = await connectMcp(fake.home);
    const copy = await callTool(client, 'compare_photos', { id: 7 });
    expect(copy.text).toContain("Left: its master #3 (Lightroom's stored preview)");
    expect(copy.text).toContain('No "before" image was kept');
    expect(fake.received.filter((m) => m.name === 'export_previews').at(-1)?.payload).toMatchObject({ ids: [3], mode: 'cache' });
    const master = await callTool(client, 'compare_photos', { id: 9, against: 'master' });
    expect(master.isError).toBe(true);
    expect(master.text).toContain('is not a virtual copy');
    // #7 and #9 were rendered at this size by the calls above and nothing changed since: both renders are kept.
    const exports = (): number => fake.received.filter((m) => m.name === 'export_previews').length;
    const before = exports();
    const kept = await callTool(client, 'compare_photos', { id: 7, against: 9 });
    expect(exports()).toBe(before);
    expect(kept.text).toContain('Left: #9  DSC9.ARW, the exact render kept from');
    expect(kept.structured?.kept).toBe(true);
    const other = await callTool(client, 'compare_photos', { id: 7, against: 9, fresh: true });
    expect(other.text).toContain('Left: #9  DSC9.ARW');
    expect(other.text).toContain('rendered with the current Develop settings');
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [9, 7], mode: 'render' });
  });

  it('get_series_report lists the photos and the outliers', async () => {
    const fake = await startFake();
    fakeExport(fake, { 1: [120, 120, 120], 2: [124, 122, 120], 3: [190, 188, 186] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_series_report', { ids: [1, 2, 3, 4] });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Series of 3 photo(s)');
    expect(out.text).toContain('3. #3  DSC3.ARW');
    expect(out.text).toContain('← brighter');
    expect(out.text).toContain('1 photo(s) stand apart');
    expect(out.text).toContain('Not measured: #4');
    const one = await callTool(client, 'get_series_report', { ids: [1] });
    expect(one.isError).toBe(true);
  });
});
