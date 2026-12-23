import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { CULL, cullFrames, cullText, gate, hashDistance, measureFrame, type CullFrame, type FrameMeasure } from '../src/image/cull.js';
import { previewsDir } from '../src/lr/previews.js';
import { runSlug } from '../src/runs/journal.js';
import { nameInOrder } from '../src/tools/export.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';

/** A frame full of hard edges (blocks of random grey), optionally defocused. `seed` changes the picture. */
async function scene(seed: number, blur = 0, width = 1600, height = 1066): Promise<Buffer> {
  const cols = 40;
  const rows = 27;
  const small = Buffer.alloc(cols * rows * 3);
  let state = seed * 7919 + 13;
  for (let i = 0; i < cols * rows; i += 1) {
    state = (state * 1103515245 + 12345) % 2147483648;
    const v = 40 + (state % 180);
    small[i * 3] = v;
    small[i * 3 + 1] = v;
    small[i * 3 + 2] = v;
  }
  let image = sharp(small, { raw: { width: cols, height: rows, channels: 3 } }).resize(width, height, { kernel: 'nearest' });
  if (blur > 0) image = sharp(await image.png().toBuffer()).blur(blur);
  return image.jpeg({ quality: 90 }).toBuffer();
}

function flat(value: number): Promise<Buffer> {
  return sharp({ create: { width: 1600, height: 1066, channels: 3, background: { r: value, g: value, b: value } } }).jpeg().toBuffer();
}

const measure = (over: Partial<FrameMeasure> = {}): FrameMeasure => ({ width: 1752, height: 1168, sharpness: 60, focus: 1.7, luminance: 110, whitePct: 0, blackPct: 0, hash: '0000000000000000', ...over });
const at = (secondsAfter: number): string => new Date(Date.UTC(2026, 6, 31, 10, 0, 0) + secondsAfter * 1000).toISOString();

describe('measureFrame', () => {
  it('tells a sharp frame from the same frame defocused', async () => {
    const sharpFrame = await measureFrame(await scene(1));
    const soft = await measureFrame(await scene(1, 2));
    const softer = await measureFrame(await scene(1, 5));
    expect(sharpFrame.sharpness).toBeGreaterThan(soft.sharpness * 2);
    expect(sharpFrame.focus).toBeGreaterThan(CULL.focusDoubt);
    expect(softer.focus ?? 0).toBeLessThan(CULL.focusOut);
    expect(soft.focus ?? 0).toBeLessThan(sharpFrame.focus ?? 0);
    expect(sharpFrame.width).toBe(1600);
    expect(sharpFrame.height).toBe(1066);
  });

  it('gives the same fingerprint to a frame and its soft twin, another to another picture', async () => {
    const a = await measureFrame(await scene(1));
    const twin = await measureFrame(await scene(1, 1));
    const other = await measureFrame(await scene(2));
    expect(hashDistance(a.hash, twin.hash)).toBeLessThanOrEqual(CULL.twinBits);
    expect(hashDistance(a.hash, other.hash)).toBeGreaterThan(CULL.alikeBits);
    expect(hashDistance('ff00', '0f00')).toBe(4);
  });

  it('measures black and white frames and reports no focus where there is no edge', async () => {
    const black = await measureFrame(await flat(3));
    const white = await measureFrame(await flat(255));
    expect(black.luminance).toBeLessThan(CULL.blackLuminance);
    expect(black.focus).toBeUndefined();
    expect(white.whitePct).toBeGreaterThan(CULL.whitePct);
    expect(gate({ id: 1, measure: black })).toMatch(/nearly black/);
    expect(gate({ id: 2, measure: white })).toMatch(/burnt out/);
    expect(gate({ id: 3, measure: measure({ focus: 0.4 }) })).toMatch(/nothing in focus/);
    expect(gate({ id: 4, measure: measure() })).toBeUndefined();
    expect(gate({ id: 5, error: 'This is a video: no preview.' })).toMatch(/video/);
  });
});

describe('cullFrames', () => {
  const frames: CullFrame[] = [
    // A burst of three, the middle one sharpest, the last one out of focus.
    { id: 1, captureTime: at(0), measure: measure({ sharpness: 50, hash: 'aaaa000000000000' }) },
    { id: 2, captureTime: at(1), measure: measure({ sharpness: 80, hash: 'aaaa000000000001' }) },
    { id: 3, captureTime: at(2), measure: measure({ sharpness: 20, focus: 0.3, hash: 'aaaa000000000003' }) },
    // The same pose shot again 30 s later: same moment.
    { id: 4, captureTime: at(32), measure: measure({ sharpness: 70, hash: 'aaaa000000000007' }) },
    // Another picture 40 s later: a new moment of the same beat, with a doubtful focus.
    { id: 5, captureTime: at(72), measure: measure({ sharpness: 40, focus: 0.7, hash: 'ffff00000000ffff' }) },
    // Ten minutes later: a new beat, and a look-alike of the first moment.
    { id: 6, captureTime: at(700), measure: measure({ sharpness: 90, hash: 'aaaa000000000000' }) },
    { id: 7, captureTime: at(900), error: 'no stored preview' }
  ];

  it('groups by time and likeness, ranks by sharpness, gates and finds look-alikes', () => {
    // Given out of order: the result follows capture time.
    const result = cullFrames([...frames].reverse(), 2);
    expect(result.frames).toBe(7);
    expect(result.beats.map((b) => b.moments.map((m) => m.ids))).toEqual([[[1, 2, 3, 4], [5]], [[6]], [[7]]]);
    const first = result.beats[0]?.moments[0];
    expect(first?.finalists).toEqual([2, 4]);
    expect(first?.rest).toEqual([1]);
    expect(first?.ranked.map((r) => r.relative)).toEqual([100, 88, 63]);
    expect(result.out).toEqual([
      { id: 3, reason: 'nothing in focus (focus 0.3)' },
      { id: 7, reason: 'no stored preview' }
    ]);
    expect(result.doubts.map((d) => d.id)).toEqual([5]);
    expect(result.alike).toEqual([[2, 6]]);
    expect(result.finalists).toEqual([2, 4, 5, 6]);
  });

  it('says it in a few lines', () => {
    const text = cullText(cullFrames(frames, 1)).join('\n');
    expect(text).toContain('7 frame(s) in 3 beat(s) and 4 moment(s)');
    expect(text).toContain('moment 1, 4 frames: #2; behind: #4 #1 (1 under 70 % of the sharpest)');
    expect(text).toContain('  singles: #5');
    expect(text).toContain('  singles: (#7 out)');
    expect(text).toContain('Out at the gates: #3 nothing in focus (focus 0.3); #7 no stored preview.');
    expect(text).toContain('keep one of each group: #2 = #6');
  });
});

/** A fake shoot: `pictures` maps a photo id to the JPEG Lightroom has stored for it (none = no stored preview). */
function fakeShoot(fake: FakeLightroom, rows: Array<Record<string, unknown>>, pictures: Record<number, Buffer>): { calls: Array<{ mode: unknown; ids: number[] }> } {
  const calls: Array<{ mode: unknown; ids: number[] }> = [];
  fake.handlers.list_photos = (payload) => {
    const offset = (payload.offset as number) ?? 0;
    return { source: { kind: 'folder', path: payload.folderPath }, sourceTotal: rows.length, total: rows.length, offset, limit: 200, photos: rows.slice(offset, offset + 200) };
  };
  fake.handlers.export_previews = (payload) => {
    const ids = payload.ids as number[];
    calls.push({ mode: payload.mode, ids });
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    return {
      previews: ids.map((id) => {
        const picture = pictures[id];
        // A frame without a stored preview is only there once rendered.
        if (!picture || (payload.mode === 'cache' && id === 13)) return { id, error: 'No stored preview in Lightroom (no preview available).' };
        const path = join(dir, `${id}.jpg`);
        writeFileSync(path, picture);
        return { id, path, source: payload.mode === 'cache' ? 'cache' : 'render' };
      })
    };
  };
  return { calls };
}

describe('cull_photos and run_journal', () => {
  it('culls a folder, keeps the figures in the journal and reuses them', async () => {
    const fake = await startFake();
    const sharpFrame = await scene(1);
    const rows = [
      { id: 10, fileName: 'DSC0010.ARW', captureTime: at(0) },
      { id: 11, fileName: 'DSC0011.ARW', captureTime: at(1) },
      { id: 12, fileName: 'DSC0012.ARW', captureTime: at(300) },
      { id: 13, fileName: 'DSC0013.ARW', captureTime: at(600) },
      { id: 14, fileName: 'DSC0010.ARW', captureTime: at(0), virtualCopy: true, copyName: 'Edit' }
    ];
    const shoot = fakeShoot(fake, rows, { 10: await sharp(sharpFrame).linear(0.6, 40).jpeg({ quality: 90 }).toBuffer(), 11: sharpFrame, 12: await flat(2), 13: await scene(3) });
    const client = await connectMcp(fake.home);

    const out = await callTool(client, 'cull_photos', { run: 'Coast 31/07', source: 'folder', folderPath: 'D:\\Shoot' });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Cull of folder D:\\Shoot, run "Coast 31/07": 4 frame(s) measured');
    expect(out.text).toContain('1 of them rendered');
    expect(out.text).toContain('1 virtual copy left out');
    expect(out.text).toMatch(/moment 1, 2 frames: #11, #10 \d+ %/);
    expect(out.text).toMatch(/Out at the gates: #12 nearly black/);
    expect(out.text).toContain('Nothing was changed in the catalog.');
    expect(out.structured).toMatchObject({ running: false, frames: 4, measured: 4, rendered: 1, finalists: [10, 11, 13], out: [{ id: 12 }] });
    expect(shoot.calls.map((c) => c.mode)).toEqual(['cache', 'render']);
    expect(shoot.calls[1]?.ids).toEqual([13]);

    const file = join(fake.home, 'runs', `${runSlug('Coast 31/07')}.json`);
    expect(existsSync(file)).toBe(true);
    const journal = JSON.parse(readFileSync(file, 'utf8')) as { sections: { measures: Record<string, FrameMeasure>; cull: { finalists: number[] } } };
    expect(Object.keys(journal.sections.measures)).toEqual(['10', '11', '12', '13']);
    expect(journal.sections.cull.finalists).toEqual([10, 11, 13]);

    // A second call measures nothing.
    const again = await callTool(client, 'cull_photos', { run: 'Coast 31/07', source: 'folder', folderPath: 'D:\\Shoot', finalists: 1 });
    expect(again.text).toContain('0 frame(s) measured, 4 taken from the journal');
    expect(again.structured?.finalists).toEqual([11, 13]);
    expect(shoot.calls).toHaveLength(2);

    const one = await callTool(client, 'run_journal', { action: 'get', run: 'coast 31 07', section: 'measures', key: '11' });
    expect(one.text).toContain('"sharpness"');
  });

  it('answers "still measuring" on a long cull and gives the result to the next call', async () => {
    const fake = await startFake();
    const shoot = fakeShoot(fake, [{ id: 20, captureTime: at(0) }], { 20: await scene(4) });
    const exportNow = fake.handlers.export_previews as NonNullable<typeof fake.handlers.export_previews>;
    fake.handlers.export_previews = async (payload, msg) => {
      await new Promise((resolve) => setTimeout(resolve, 250));
      return exportNow(payload, msg);
    };
    const client = await connectMcp(fake.home, { longWaitMs: 60, requestTimeoutMs: 5000 });
    const first = await callTool(client, 'cull_photos', { run: 'slow', source: 'folder', folderPath: 'D:\\Shoot' });
    expect(first.text).toContain('Still measuring the run "slow"');
    expect(first.structured).toMatchObject({ running: true });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const second = await callTool(client, 'cull_photos', { run: 'slow', source: 'folder', folderPath: 'D:\\Shoot' });
    expect(second.structured).toMatchObject({ running: false, frames: 1, finalists: [20] });
    expect(shoot.calls).toHaveLength(1);
  });

  it('keeps the state of a run: start, set, merge, log, get, list', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const started = await callTool(client, 'run_journal', { action: 'start', run: 'Lisbon', brief: { purpose: 'publish set of 12' } });
    expect(started.text).toContain('Run "Lisbon" started.');
    await callTool(client, 'run_journal', { action: 'set', run: 'Lisbon', section: 'tiers', value: { heroes: [1, 2], publish: [3] } });
    await callTool(client, 'run_journal', { action: 'merge', run: 'Lisbon', section: 'edits', value: { '1': 'copy #101 edited' } });
    const merged = await callTool(client, 'run_journal', { action: 'merge', run: 'Lisbon', section: 'edits', value: { '2': 'copy #102 edited' } });
    expect(merged.text).toContain('now has 2 entries');
    await callTool(client, 'run_journal', { action: 'log', run: 'Lisbon', line: 'Heroes edited.' });

    const resumed = await callTool(client, 'run_journal', { action: 'start', run: 'lisbon', brief: 'something else' });
    expect(resumed.text).toContain('found again');
    expect(resumed.text).toContain('Its brief was kept');
    expect(resumed.text).toContain('Brief: {"purpose":"publish set of 12"}');
    expect(resumed.text).toContain('Heroes edited.');
    expect(resumed.text).toMatch(/Sections: brief \(\d+ characters\), tiers \(\d+ characters\), edits/);

    const edits = await callTool(client, 'run_journal', { action: 'get', run: 'Lisbon', section: 'edits' });
    expect(edits.structured?.value).toEqual({ '1': 'copy #101 edited', '2': 'copy #102 edited' });
    const list = await callTool(client, 'run_journal', { action: 'list' });
    expect(list.text).toContain('Lisbon');

    for (const bad of [
      { action: 'set', run: 'Lisbon', section: 'cull', value: {} },
      { action: 'merge', run: 'Lisbon', section: 'tiers', value: [1] },
      { action: 'get', run: 'Nowhere' },
      { action: 'get', run: 'Lisbon', section: 'nothing' },
      { action: 'log', run: 'Lisbon' },
      { action: 'set', run: 'Lisbon', section: 'tiers' }
    ]) {
      expect((await callTool(client, 'run_journal', bad)).isError).toBe(true);
    }
  });
});

describe('nameInOrder', () => {
  it('names exported files in the order of the ids, inside the export folder only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'clb-seq-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'clb-seq-out-'));
    for (const name of ['DSC1.jpg', 'DSC2.jpg', 'DSC3.JPG']) writeFileSync(join(dir, name), name);
    writeFileSync(join(elsewhere, 'DSC4.jpg'), 'x');
    writeFileSync(join(dir, 'Coast-03.jpg'), 'already there');
    const files = [
      { id: 1, path: join(dir, 'DSC1.jpg') },
      { id: 2, path: join(dir, 'DSC2.jpg') },
      { id: 3, path: join(dir, 'DSC3.JPG') },
      { id: 4, path: join(elsewhere, 'DSC4.jpg') },
      { id: 5 }
    ];
    const renamed = await nameInOrder(files, [2, 1, 3, 4, 5], 'Coast', dir);
    expect(renamed).toBe(2);
    expect(files[1]?.path).toBe(join(dir, 'Coast-01.jpg'));
    expect(files[0]?.path).toBe(join(dir, 'Coast-02.jpg'));
    // Never over an existing file, never outside the folder.
    expect(files[2]?.path).toBe(join(dir, 'DSC3.JPG'));
    expect(readFileSync(join(dir, 'Coast-03.jpg'), 'utf8')).toBe('already there');
    expect(existsSync(join(elsewhere, 'DSC4.jpg'))).toBe(true);
    expect(readFileSync(join(dir, 'Coast-01.jpg'), 'utf8')).toBe('DSC2.jpg');
  });
});
