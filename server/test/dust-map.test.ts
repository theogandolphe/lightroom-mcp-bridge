/**
 * The dust map on its own: which specks two frames confirm, and the surveys on disk.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Point } from '../src/masks/geometry.js';
import {
  apertureOf,
  bodyKey,
  confirmedBy,
  dayClusters,
  dayCoverage,
  dayOf,
  DustStore,
  framesWithSpeck,
  isSensorFrame,
  judgeSpecks,
  lightroomDustAreas,
  sameBody,
  type Survey
} from '../src/retouch/dust-map.js';

const SENSOR = { width: 7008, height: 4672 };

function survey(id: number, time: string, aperture: number | undefined, specks: Point[], extra: Partial<Survey> = {}): Survey {
  return {
    id,
    path: `D:/shoot/DSC${id}.ARW`,
    body: 'ILCE-7M4',
    serial: '4012345',
    day: '2026-08-03',
    time: `2026-08-03T${time}:00.000+01:00`,
    aperture,
    sensor: SENSOR,
    geometry: '{}',
    sensitivity: 'normal',
    render: { width: 2400, height: 1600 },
    specks: specks.map((c) => ({ x: c[0], y: c[1], d: 12, depth: 6, aim: { center: c, source: [c[0] + 0.02, c[1]], radius: 0.003 } })),
    at: '2026-12-06T18:00:00.000Z',
    ...extra
  };
}

/** A point `px` sensor pixels to the right of `p`. */
const right = (p: Point, px: number): Point => [p[0] + px / SENSOR.width, p[1]];

describe('reading Lightroom', () => {
  it('reads the aperture, the day and the kind of file', () => {
    expect(apertureOf('1/250 sec at ƒ / 22')).toBe(22);
    expect(apertureOf('1/60 sec at f/2.8')).toBe(2.8);
    expect(apertureOf('1/60 sec')).toBeUndefined();
    expect(apertureOf(undefined)).toBeUndefined();
    expect(dayOf('2026-07-30T09:34:29.260+01:00')).toBe('2026-07-30');
    expect(dayOf(undefined)).toBeUndefined();
    expect(isSensorFrame('RAW') && isSensorFrame('DNG')).toBe(true);
    expect(isSensorFrame('PSD') || isSensorFrame('JPG') || isSensorFrame(undefined)).toBe(false);
    expect(bodyKey(' ILCE-7M4 ')).toBe('ILCE-7M4');
    expect(bodyKey(undefined)).toBe('unknown camera');
  });

  it('tells two bodies of one model apart by serial number, when both are known', () => {
    expect(sameBody({ body: 'A', serial: '1' }, { body: 'A', serial: '1' })).toBe(true);
    expect(sameBody({ body: 'A', serial: '1' }, { body: 'A', serial: '2' })).toBe(false);
    expect(sameBody({ body: 'A', serial: '1' }, { body: 'A' })).toBe(true);
    expect(sameBody({ body: 'A' }, { body: 'B' })).toBe(false);
  });
});

describe('confirming dust', () => {
  const speck: Point = [0.3, 0.4];

  it('confirms a speck two other small-aperture frames five minutes apart show within the tolerance', () => {
    const target = survey(1, '10:00', 11, [speck]);
    const others = [survey(2, '10:06', 16, [right(speck, 12)]), survey(3, '10:12', 16, [right(speck, -12)])];
    expect(judgeSpecks(target, others)).toEqual([{ dust: true, seenOn: [2, 3] }]);
  });

  it('never counts the photo itself: one other frame is not enough', () => {
    const target = survey(1, '10:00', 22, [speck]);
    expect(judgeSpecks(target, [survey(2, '10:30', 22, [speck])])[0]).toEqual({ dust: false, seenOn: [2] });
    expect(confirmedBy([target])).toBe(false);
  });

  it('does not confirm a burst, a wide aperture, a speck too far, another day or another body', () => {
    const target = survey(1, '10:00', 11, [speck]);
    const at10 = (extra: Partial<Survey> = {}, specks: Point[] = [speck]): Survey[] => [survey(2, '10:10', 11, specks, extra), survey(3, '10:30', 11, specks, extra)];
    expect(judgeSpecks(target, [survey(2, '10:01', 11, [speck]), survey(3, '10:02', 11, [speck])])[0]).toEqual({ dust: false, seenOn: [2, 3] });
    expect(judgeSpecks(target, [survey(2, '10:10', 11, [speck]), survey(3, '10:30', 2.8, [speck])])[0]).toEqual({ dust: false, seenOn: [2, 3] });
    expect(judgeSpecks(target, at10({}, [right(speck, 25)]))[0]).toEqual({ dust: false, seenOn: [] });
    expect(judgeSpecks(target, at10({ day: '2026-08-04' }))[0]?.seenOn).toEqual([]);
    expect(judgeSpecks(target, at10({ serial: '999' }))[0]?.seenOn).toEqual([]);
  });

  it('counts the photo in the five minutes: two witnesses close together, far from it, confirm', () => {
    // A real case: the frame's witnesses were three minutes apart, eight minutes after it.
    const target = survey(1, '10:00', 22, [speck]);
    expect(judgeSpecks(target, [survey(2, '10:08', 22, [speck]), survey(3, '10:11', 22, [speck])])[0]).toEqual({ dust: true, seenOn: [2, 3] });
    expect(confirmedBy([survey(2, '10:08', 22, []), survey(3, '10:11', 22, [])])).toBe(false);
    // All three within a minute or two: one moment.
    expect(judgeSpecks(survey(1, '10:09', 22, [speck]), [survey(2, '10:08', 22, [speck]), survey(3, '10:11', 22, [speck])])[0]?.dust).toBe(false);
  });

  it('confirms a speck of a wide-aperture frame by two others, and counts copies of one raw once', () => {
    const target = survey(1, '10:00', 2.8, [speck]);
    expect(judgeSpecks(target, [survey(2, '10:10', 11, [speck]), survey(3, '10:20', 11, [speck])])[0]?.dust).toBe(true);
    // A virtual copy of the target's own raw is the same frame, and two copies of one other raw are one witness.
    const copy = survey(4, '10:00', 2.8, [speck], { path: target.path });
    expect(framesWithSpeck(target, speck, [copy])).toEqual([]);
    const twin = survey(5, '10:20', 11, [speck], { path: 'D:/shoot/DSC2.ARW' });
    expect(judgeSpecks(target, [survey(2, '10:10', 11, [speck]), twin].map((s) => ({ ...s, path: 'D:/shoot/DSC2.ARW' })))[0]?.dust).toBe(false);
  });

  it('leaves a speck whose place on the sensor is unknown undecided', () => {
    const target = survey(1, '10:00', 11, [speck]);
    delete target.specks[0]?.aim;
    expect(judgeSpecks(target, [survey(2, '10:30', 11, [speck])])).toEqual([undefined]);
  });

  it('gathers the day by place on the sensor and says what the day can confirm', () => {
    const a: Point = [0.1, 0.1];
    const b: Point = [0.7, 0.6];
    const c: Point = [0.5, 0.9];
    const surveys = [survey(1, '10:00', 11, [a, b, c]), survey(2, '10:01', 11, [right(a, 5), b]), survey(3, '10:30', 16, [right(a, 9)]), survey(4, '11:00', 2, [])];
    const spots = dayClusters(surveys);
    expect(spots[0]).toMatchObject({ dust: true, frames: [1, 2, 3] });
    expect(spots.find((s) => s.frames.length === 2)).toMatchObject({ dust: false, frames: [1, 2] });
    expect(spots.filter((s) => s.frames.length === 1)).toHaveLength(1);
    expect(dayCoverage(surveys[0] as Survey, surveys.slice(1))).toEqual({ frames: 3, small: 2, lightroomDust: 0 });
    // A place three frames show within two minutes is not dust; one of them later makes it dust for the first.
    const burst = dayClusters([survey(5, '12:00', 11, [c]), survey(6, '12:01', 11, [c]), survey(7, '12:02', 11, [c])]);
    expect(burst[0]).toMatchObject({ dust: false, frames: [5, 6, 7] });
    expect(dayClusters([survey(5, '12:00', 11, [c]), survey(6, '12:06', 11, [c]), survey(7, '12:07', 11, [c])])[0]?.dust).toBe(true);
    expect(dayCoverage(surveys[0] as Survey, [survey(8, '12:00', 11, [], { lightroomDust: 13 })])).toEqual({ frames: 1, small: 1, lightroomDust: 1 });
    // A second copy of raw 7 (Lightroom's Dust Removal off there) shows the spot too: still one frame, never two.
    const copies = dayClusters([survey(5, '12:00', 11, [c]), survey(6, '12:06', 11, [c]), survey(7, '12:07', 11, []), survey(9, '12:07', 11, [c], { path: 'D:/shoot/DSC7.ARW' })]);
    expect(copies[0]).toMatchObject({ dust: true });
    expect(copies[0]?.frames).toHaveLength(3);
    expect(dayClusters([survey(5, '12:00', 11, [c]), survey(9, '12:07', 11, [c], { path: 'D:/shoot/DSC5.ARW' })])[0]).toMatchObject({ dust: false, frames: [9] });
  });
});

describe("Lightroom's own Dust Removal", () => {
  it('counts the areas of the Dust Removal filter and nothing else', () => {
    const dust = { FilterID: 6, Title: '$$$/CRaw/Filter/DustRemoval/FilterPanelTitle=Dust Removal', Images: Array.from({ length: 13 }, () => ({})) };
    const denoise = { FilterID: 1, Title: 'Denoise', Images: [{}] };
    expect(lightroomDustAreas({ Filters: [denoise, dust] })).toBe(13);
    expect(lightroomDustAreas({ Filters: [{ Title: 'x/DustRemoval/y' }] })).toBe(1);
    expect(lightroomDustAreas({ Filters: [denoise] })).toBe(0);
    expect(lightroomDustAreas([])).toBe(0);
    expect(lightroomDustAreas(undefined)).toBe(0);
  });
});

describe('the surveys on disk', () => {
  it('keeps one file per body, replaces a photo survey and finds a day', async () => {
    const home = mkdtempSync(join(tmpdir(), 'clb-dust-map-'));
    const store = new DustStore(home);
    await Promise.all([store.put(survey(1, '10:00', 11, [[0.1, 0.1]])), store.put(survey(2, '10:30', 11, [])), store.put(survey(3, '09:00', 11, [], { day: '2026-08-02' }))]);
    await store.put(survey(1, '10:00', 11, [[0.2, 0.2]]));
    expect((await store.get('ILCE-7M4', 1))?.specks[0]?.aim?.center).toEqual([0.2, 0.2]);
    expect((await store.day('ILCE-7M4', '2026-08-03')).map((s) => s.id).sort()).toEqual([1, 2]);
    // A new store (another server) reads the same file.
    const file = JSON.parse(readFileSync(join(home, 'dust-maps', 'ILCE-7M4.json'), 'utf8')) as { surveys: Record<string, Survey> };
    expect(Object.keys(file.surveys).sort()).toEqual(['1', '2', '3']);
    expect((await new DustStore(home).day('ILCE-7M4', '2026-08-02')).map((s) => s.id)).toEqual([3]);
    expect(await new DustStore(home).get('other body', 1)).toBeUndefined();
  });
});
