import { readFileSync } from 'node:fs';
import type { Raw } from '../src/masks/model.js';
import type { FakeLightroom } from './fake-lightroom.js';

export interface FixtureRow {
  id: number;
  maskTable: Raw[];
  [key: string]: unknown;
}

const fixture = JSON.parse(readFileSync(new URL('./fixtures/mask-read.json', import.meta.url), 'utf8')) as { photos: FixtureRow[] };
const curveFixture = JSON.parse(readFileSync(new URL('./fixtures/mask-local-curve.json', import.meta.url), 'utf8')) as FixtureRow;

/**
 * A fresh copy of a photo captured on Lightroom 15.6: #10002 (AB, cropped, 6 masks), #10001 (DA, cropped, AI masks),
 * #10011 (AB, uncropped, one radial mask with a main and a red curve and one point color sample).
 */
export function row(id: number): FixtureRow {
  const found = [...fixture.photos, curveFixture].find((p) => p.id === id);
  if (!found) throw new Error(`fixture ${id} missing`);
  return structuredClone(found);
}

/**
 * Fake plugin: mask_read serves the current state, mask_write stores what it gets and returns it as the new state.
 * With updateAI, AI components without a bitmap get a digest, as Lightroom's updateAISettings does.
 */
export function serveMasks(fake: FakeLightroom, rows: FixtureRow[]): { writes: Array<Record<string, unknown>>; state: Map<number, FixtureRow> } {
  const state = new Map(rows.map((r) => [r.id, r]));
  const writes: Array<Record<string, unknown>> = [];
  fake.handlers.mask_read = (payload) => ({
    photos: (payload.ids as number[]).map((id) => {
      const r = state.get(id);
      if (!r) throw new Error(`unknown ${id}`);
      return r;
    })
  });
  fake.handlers.mask_write = (payload) => {
    writes.push(payload);
    const items = payload.items as Array<{ id: number; masks: Raw[] }>;
    for (const item of items) {
      const masks = structuredClone(item.masks);
      let computed = false;
      if (payload.updateAI) {
        for (const correction of masks) {
          for (const component of (correction.CorrectionMasks as Raw[]) ?? []) {
            if (component.What === 'Mask/Image' && component.MaskDigest === undefined) {
              component.MaskDigest = 'D1G35T';
              computed = true;
            }
          }
        }
      }
      state.set(item.id, {
        ...(state.get(item.id) as FixtureRow),
        maskTable: masks,
        ...(computed ? { aiUpdate: { updated: true, ms: 2000 } } : {})
      });
    }
    return {
      photos: items.map((i) => state.get(i.id)),
      historyName: payload.historyName,
      snapshots: ((payload.snapshotIds as unknown[] | undefined) ?? []).length,
      settled: true
    };
  };
  return { writes, state };
}
