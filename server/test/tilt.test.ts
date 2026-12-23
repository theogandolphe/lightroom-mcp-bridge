/**
 * The tilt measure of the measured review: a horizon and upright lines drawn at known angles are read back, and the
 * limits speak where they should. The limits themselves were set on the delivered frames of Travel 2026 v3.
 */
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { measureTilt, TILT, tiltText } from '../src/image/tilt.js';

const W = 1000;
const H = 667;
const DEG = Math.PI / 180;

/** A sky over a sea whose horizon is turned by `horizon` degrees (clockwise positive), with walls leaning by `lean`. */
async function scene(options: { horizon?: number; lean?: number; walls?: number[] }): Promise<Buffer> {
  const data = Buffer.alloc(W * H * 3);
  const slope = Math.tan((options.horizon ?? 0) * DEG);
  const leanSlope = Math.tan((options.lean ?? 0) * DEG);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      let value = options.horizon === undefined ? 150 : y < 300 + slope * (x - W / 2) ? 205 : 70;
      // Walls: light bands between two upright edges; a clockwise lean moves the top to the right.
      for (const wall of options.walls ?? []) {
        const left = wall * W - leanSlope * (y - H / 2);
        if (x >= left && x < left + 90) value = 235;
      }
      // A little grain, so the edges are not perfect steps.
      value += ((x * 7 + y * 13) % 5) - 2;
      const i = (y * W + x) * 3;
      data[i] = value;
      data[i + 1] = value;
      data[i + 2] = value;
    }
  }
  return sharp(data, { raw: { width: W, height: H, channels: 3 } }).jpeg({ quality: 88 }).toBuffer();
}

describe('the tilt measure', () => {
  it('reads a horizon back within a tenth of a degree, and speaks from the limit', async () => {
    for (const angle of [0, 0.3, -0.4, 0.8, -1.6, 3]) {
      const tilt = await measureTilt(await scene({ horizon: angle }));
      expect(tilt.horizon, `horizon at ${angle}`).toBeDefined();
      expect(Math.abs((tilt.horizon?.angle ?? 99) - angle)).toBeLessThanOrEqual(0.1);
      expect(tilt.horizon?.coverage ?? 0).toBeGreaterThanOrEqual(0.9);
      expect(tilt.over).toBe(Math.abs(angle) >= TILT.horizonLimit);
    }
    const off = await measureTilt(await scene({ horizon: 0.8 }));
    expect(off.findings[0]).toContain('+0.8° off level (clockwise; limit 0.5°)');
    expect(off.findings[0]).toContain('if it is the horizon, straighten it');
    expect(tiltText(off)).toContain('longest level line +0.8° over');
  });

  it('reads the lean of upright lines, and judges only them when the frame has some', async () => {
    const plumb = await measureTilt(await scene({ walls: [0.2, 0.55, 0.8], lean: 0 }));
    expect(plumb.verticals.length).toBeGreaterThanOrEqual(3);
    expect(Math.abs(plumb.verticalLean ?? 99)).toBeLessThanOrEqual(0.1);
    expect(plumb.over).toBe(false);

    const leaning = await measureTilt(await scene({ walls: [0.2, 0.55, 0.8], lean: 1.6 }));
    expect(Math.abs((leaning.verticalLean ?? 99) - 1.6)).toBeLessThanOrEqual(0.15);
    expect(leaning.over).toBe(true);
    expect(leaning.findings[0]).toContain('the upright lines lean +1.6° from plumb (clockwise; limit 1°)');

    const other = await measureTilt(await scene({ walls: [0.2, 0.55, 0.8], lean: -1.2 }));
    expect(other.verticalLean ?? 0).toBeLessThan(-1);

    // A level line in a frame with walls is a ledge in perspective: reported, not judged.
    const ledge = await measureTilt(await scene({ horizon: 1.5, walls: [0.1, 0.85], lean: 0 }));
    expect(ledge.verticalLean).toBeDefined();
    expect(ledge.over).toBe(false);
    if (ledge.horizon) expect(tiltText(ledge)).toContain('not judged');
  });

  it('says so when the frame has no long line', async () => {
    const empty = await measureTilt(await scene({}));
    expect(empty.horizon).toBeUndefined();
    expect(empty.verticalLean).toBeUndefined();
    expect(empty.over).toBe(false);
    expect(tiltText(empty)).toBe('Tilt: no long level line; no long upright line.');
  });
});
