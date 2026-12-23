import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { computeStats, crossRegionChecks, pairChecks, regionPairChecks, statsChecks, statsText, type ImageStats } from '../src/image/stats.js';
import { checkBluesAndBlacks, checkGuardrails, warningText } from '../src/params/guardrails.js';

type Rgb = [number, number, number];

function flat(color: Rgb, width = 200, height = 100): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: color[0], g: color[1], b: color[2] } } }).png().toBuffer();
}

async function halves(left: Rgb, right: Rgb, width = 200, height = 100): Promise<Buffer> {
  const half = await flat(right, width / 2, height);
  return sharp(await flat(left, width, height)).composite([{ input: half, left: width / 2, top: 0 }]).png().toBuffer();
}

/** A band of `first` on the left (or at the bottom with `bottom`), `share` of the image, the rest `second`. */
async function strip(first: Rgb, second: Rgb, share: number, bottom = false): Promise<Buffer> {
  const width = 200;
  const height = 100;
  const band = bottom ? await flat(first, width, Math.round(height * share)) : await flat(first, Math.round(width * share), height);
  return sharp(await flat(second, width, height)).composite([{ input: band, left: 0, top: bottom ? height - Math.round(height * share) : 0 }]).png().toBuffer();
}

async function checks(color: Rgb, name?: string): Promise<string[]> {
  return statsChecks(await computeStats(await flat(color)), name);
}

describe('measured checks', () => {
  it('gives each color family its mean hue', async () => {
    const stats = await computeStats(await halves([220, 130, 60], [60, 110, 220]));
    const blue = stats.colors.find((c) => c.name === 'blue');
    expect(blue?.hue).toBe(Math.round(60 * (4 + (60 - 110) / 160)));
    expect(statsText(stats)).toMatch(/blue 50 % \(hue \d+°, saturation \d+ %\)/);
  });

  it('flags a frame with a tonal range and no black, whatever its shadow mass', async () => {
    const milky = statsChecks(await computeStats(await halves([40, 40, 40], [200, 200, 200])));
    expect(milky.join(' ')).toContain('the blacks may read milky');
    expect(statsChecks(await computeStats(await halves([5, 5, 5], [200, 200, 200])))).toEqual([]);
    // High key: nothing dark in the frame, nothing to flag.
    expect(statsChecks(await computeStats(await halves([180, 180, 180], [240, 240, 240])))).toEqual([]);
    // A short histogram (haze, mist) is soft, not milky.
    expect(statsChecks(await computeStats(await halves([90, 90, 90], [150, 150, 150])))).toEqual([]);
    expect(statsText(await computeStats(await halves([40, 40, 40], [200, 200, 200])))).toContain('Check: the darkest 1 % stop at 40');
    // The flattest frames passed the old rule (too little shadow mass) and fired once they got darker.
    const flat = await computeStats(await strip([70, 70, 70], [175, 175, 175], 0.3));
    const darker = await computeStats(await strip([12, 12, 12], [175, 175, 175], 0.3));
    expect(statsChecks(flat).join(' ')).toContain('the darkest 1 % stop at 70');
    // (That frame, grey at 175 with nothing brighter, is what the round-three haze check is for: only the black check clears.)
    expect(statsChecks(darker).join(' ')).not.toContain('the darkest 1 %');
  });

  it('leaves aqua to the named regions: shallow water at 190–196° is not a fault', async () => {
    expect(await checks([20, 160, 200])).toEqual([]);
    expect((await checks([20, 160, 200], 'sky')).join(' ')).toContain('reads cyan');
    expect(await checks([60, 170, 200], 'shallows')).toEqual([]);
  });

  it('flags a color channel clipped away from the sun, and a sky that lost its gradient', async () => {
    const door = statsChecks(await computeStats(await strip([255, 120, 40], [120, 120, 120], 0.06)));
    expect(door.join(' ')).toContain('the red channel is clipped on 6 % of the frame: away from the sun');
    const sunset = statsChecks(await computeStats(await strip([255, 150, 60], [60, 50, 60], 0.3)));
    expect(sunset.join(' ')).toContain('has lost its gradient');
    expect(statsChecks(await computeStats(await strip([255, 120, 40], [120, 120, 120], 0.02)))).toEqual([]);
  });

  it('flags saturated dark tones (dark water, shade) and a warm backlight that stops short of white', async () => {
    const navy = statsChecks(await computeStats(await strip([0, 30, 110], [150, 150, 150], 0.5)));
    expect(navy.join(' ')).toContain('is dark tones at 100 % saturation');
    expect(statsChecks(await computeStats(await strip([40, 50, 60], [110, 110, 110], 0.5)))).toEqual([]);
    const beige = statsChecks(await computeStats(await strip([10, 10, 10], [215, 195, 170], 0.7, true)));
    expect(beige.join(' ')).toContain('is a plateau that stops at');
    expect(statsChecks(await computeStats(await strip([10, 10, 10], [250, 235, 215], 0.7, true)))).toEqual([]);
  });

  it('checks a sky region against 205–225°', async () => {
    expect((await checks([20, 160, 200], 'sky')).join(' ')).toContain('the sky reads cyan at 193°');
    expect(await checks([40, 110, 200], 'clear sky')).toEqual([]);
    expect((await checks([120, 60, 200], 'sky')).join(' ')).toContain('reads purple');
    // A sunset sky is not a blue sky: no hue target.
    expect(await checks([230, 140, 60], 'sky')).toEqual([]);
  });

  it('checks a sea region against 185–215° and 85 % saturation', async () => {
    expect((await checks([30, 150, 120], 'sea')).join(' ')).toContain('the water reads green at 165°');
    expect(await checks([30, 120, 160], 'deep water')).toEqual([]);
    expect((await checks([10, 80, 150], 'sea')).join(' ')).toContain('the water sits at 93 % saturation');
  });

  it('checks a sky for lavender and for saturation near the ceiling', async () => {
    expect((await checks([160, 170, 230], 'sky')).join(' ')).toContain('leans lavender at 231°');
    expect(await checks([150, 170, 230], 'sky')).toEqual([]);
    expect((await checks([10, 90, 220], 'sky')).join(' ')).toContain('% saturation: a print and sRGB risk');
  });

  it('checks skin in shade, and a face against the neck of the same person', async () => {
    expect((await checks([120, 80, 62], 'arm')).join(' ')).toContain('skin in shade at 48 % saturation');
    expect(await checks([200, 140, 108], 'arm')).toEqual([]);
    const face = await computeStats(await flat([210, 140, 125]));
    const neck = await computeStats(await flat([205, 150, 120]));
    const cross = crossRegionChecks([{ name: 'face', stats: face }, { name: 'neck', stats: neck }, { name: 'sky', stats: neck }]);
    expect(cross[0]?.join(' ')).toContain('pinker by');
    expect(cross[0]?.join(' ')).toContain('than "neck"');
    expect(cross[1]).toEqual([]);
    expect(crossRegionChecks([{ name: 'face', stats: neck }, { name: 'neck', stats: neck }])).toEqual([[], []]);
    // No body region named: nothing to compare with.
    expect(crossRegionChecks([{ name: 'face', stats: face }])).toEqual([[]]);
  });

  it('checks skin hue and saturation', async () => {
    expect(await checks([205, 150, 120], 'face')).toEqual([]);
    expect((await checks([230, 120, 60], 'face skin')).join(' ')).toContain('skin saturation 74 %');
    expect((await checks([200, 120, 140], 'cheek')).join(' ')).toContain('reads pink-red');
    expect((await checks([200, 170, 110], 'forehead')).join(' ')).toContain('reads yellow at 40°');
  });

  it('checks that glitter reaches near white and that white walls stay neutral', async () => {
    expect((await checks([200, 200, 200], 'glitter')).join(' ')).toContain('the brightest light stops at 200');
    expect(await checks([245, 245, 245], 'spray')).toEqual([]);
    expect((await checks([235, 225, 205], 'white wall')).join(' ')).toContain('the white reads cream');
    expect(await checks([230, 230, 228], 'wall')).toEqual([]);
  });

  it('flags grey haze: a bright frame that stops short of white with no color', async () => {
    // DSC02010 as delivered: median 170, brightest 1 % at 184, 5 % saturation.
    const grey = statsChecks(await computeStats(await strip([150, 152, 155], [182, 184, 186], 0.3)));
    expect(grey.join(' ')).toContain('haze or an overcast sky that reads grey, not as light');
    // The haze the seats praise reaches near white; a blue sky of the same brightness has color.
    expect(statsChecks(await computeStats(await strip([150, 152, 155], [238, 232, 224], 0.3)))).toEqual([]);
    expect(statsChecks(await computeStats(await strip([150, 152, 155], [120, 160, 195], 0.3)))).toEqual([]);
    // A town under a grey sky (median under 150) is a region question, not this check.
    expect(statsChecks(await computeStats(await strip([10, 10, 10], [176, 176, 176], 0.55))).join(' ')).not.toContain('reads grey');
  });

  it('checks the water against a warm sky, and a dark blue sky against a sunlit frame', async () => {
    const warmSky = await computeStats(await flat([215, 180, 168]));
    const coldSea = await computeStats(await flat([70, 96, 110]));
    const warmSea = await computeStats(await flat([150, 130, 118]));
    const noon = await computeStats(await flat([90, 140, 215]));
    const low = crossRegionChecks([{ name: 'sky', stats: warmSky }, { name: 'sea', stats: coldSea }, { name: 'glitter', stats: warmSea }]);
    expect(low[0]).toEqual([]);
    expect(low[1]?.join(' ')).toContain('below its sky');
    expect(low[2]).toEqual([]);
    // A midday sky is blue: the water under it has nothing to follow.
    expect(crossRegionChecks([{ name: 'sky', stats: noon }, { name: 'sea', stats: coldSea }])).toEqual([[], []]);

    const sunlit = await computeStats(await strip([40, 60, 110], [225, 225, 222], 0.4));
    const dusk = await computeStats(await strip([40, 60, 110], [120, 120, 125], 0.4));
    const lowSun = await computeStats(await strip([40, 60, 110], [235, 205, 170], 0.4));
    const darkSky = await computeStats(await flat([40, 60, 110]));
    expect(crossRegionChecks([{ name: 'sky', stats: darkSky }], sunlit)[0]?.join(' ')).toContain('reads as dusk over daylight');
    expect(crossRegionChecks([{ name: 'sky', stats: noon }], sunlit)).toEqual([[]]);
    // Dusk, a low sun, or no frame figures: a dark sky is the light of the hour.
    expect(crossRegionChecks([{ name: 'sky', stats: darkSky }], dusk)).toEqual([[]]);
    expect(crossRegionChecks([{ name: 'sky', stats: darkSky }], lowSun)).toEqual([[]]);
    expect(crossRegionChecks([{ name: 'sky', stats: darkSky }])).toEqual([[]]);
  });

  it('a region without a known name gets no check', async () => {
    expect(await checks([20, 160, 200], 'dome')).toEqual([]);
    expect(await checks([20, 160, 200], '')).toEqual([]);
  });
});

describe('before / after checks', () => {
  const stats = async (left: Rgb, right: Rgb, share = 0.5): Promise<ImageStats> => computeStats(await strip(left, right, share));

  it('says when low-sun warmth was lost', async () => {
    const before = await stats([30, 30, 40], [240, 200, 150]);
    const after = await stats([30, 30, 40], [230, 205, 175]);
    expect(pairChecks(before, after).join(' ')).toContain('low-sun warmth lost');
    expect(pairChecks(before, before)).toEqual([]);
    // A black-and-white version has no warmth to keep.
    expect(pairChecks(before, await stats([30, 30, 30], [215, 215, 215]))).toEqual([]);
  });

  it('says when a low-key frame got darker, and when a soft frame got hard', async () => {
    const lowKey = pairChecks(await stats([20, 20, 20], [130, 130, 130]), await stats([12, 12, 12], [122, 122, 122]));
    expect(lowKey.join(' ')).toContain('low-key frame darker by 8 levels');
    const soft = pairChecks(await stats([90, 95, 100], [170, 170, 170]), await stats([30, 35, 40], [175, 175, 175]));
    expect(soft.join(' ')).toContain('soft at capture');
    expect(soft.join(' ')).not.toContain('low-key');
  });

  it('says when saturation rose in the dark tones, when clipping grew, and on a named sea or skin region', async () => {
    const rose = pairChecks(await stats([30, 45, 70], [160, 160, 160]), await stats([20, 45, 80], [160, 160, 160]));
    expect(rose.join(' ')).toContain('saturation rose in the dark tones: 57 % → 75 %');
    const clip = pairChecks(await stats([250, 120, 40], [120, 120, 120], 0.1), await stats([255, 120, 40], [120, 120, 120], 0.1));
    expect(clip.join(' ')).toContain('red clipping grew from 0 % to 10 %');
    const sea = [await computeStats(await flat([40, 110, 160])), await computeStats(await flat([20, 105, 165]))] as const;
    expect(regionPairChecks('sea', sea[0], sea[1]).join(' ')).toContain('points more saturated than before (75 % → 88 %');
    expect(regionPairChecks('dome', sea[0], sea[1])).toEqual([]);
    expect(regionPairChecks(undefined, sea[0], sea[1])).toEqual([]);
  });
});

describe('guardrails: blues and black point (base v5)', () => {
  const V4 = { BlueSaturation: 35, BlueHue: -15, HueAdjustmentBlue: -15, ToneCurvePV2012: [4, 23, 251, 245] };
  const V5 = { BlueSaturation: 18, BlueHue: 0, HueAdjustmentBlue: 0, ToneCurvePV2012: [0, 8, 40, 40, 80, 87, 128, 134, 192, 198, 255, 248] };

  it('flag the v4 base and accept v5', () => {
    expect(checkBluesAndBlacks(V4).map((w) => w.key)).toEqual(['BlueSaturation', 'BlueHue', 'HueAdjustmentBlue', 'ToneCurvePV2012']);
    expect(checkBluesAndBlacks(V5)).toEqual([]);
    expect(warningText(checkGuardrails(V4))).toContain('Point curve: the point curve floor holds the blacks at 23');
    expect(warningText(checkGuardrails(V4))).toMatch(/^Guardrails \(lightroom-pro-edit\): BlueSaturation \+35/);
  });

  it('read the floor at the lowest input point, whatever the order', () => {
    expect(checkBluesAndBlacks({ ToneCurvePV2012: [255, 250, 0, 22] }).map((w) => w.value)).toEqual([22]);
    expect(checkBluesAndBlacks({ ToneCurvePV2012: [0, 0, 255, 255] })).toEqual([]);
    expect(checkBluesAndBlacks({ ToneCurvePV2012: 'Linear' })).toEqual([]);
  });
});
