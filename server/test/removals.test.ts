import { describe, expect, it } from 'vitest';
import { maskFrame } from '../src/masks/geometry.js';
import { filterAreas } from '../src/tools/removals.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';

const ROW = { id: 10011, fileName: 'DSC0207.ARW', rating: 0, virtualCopy: true, copyName: 'Claude P8 remove' };
const FILTER = {
  name: 'Distracting People Removal',
  areas: [{ left: 2389, top: 2519, right: 2658, bottom: 2864 }],
  crop: { left: 12, top: 8, right: 7020, bottom: 4680 }
};

describe('remove_distracting_people', () => {
  it('detects only in a dry run, then removes, with a snapshot and the places on the preview', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    const calls: Array<Record<string, unknown>> = [];
    fake.handlers.remove_people = (payload) => {
      calls.push(payload);
      const base = { photo: ROW, found: 1, people: [{ at: [0.357627, 0.570307] }], detectMs: 8200 };
      if (payload.detectOnly) return { ...base, applied: false, prefsRestored: true };
      return { ...base, applied: true, generative: payload.generative === true, callback: true, applyMs: 31000, filter: FILTER, prefsRestored: true, snapshots: payload.snapshotIds ? 1 : 0 };
    };
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'remove_distracting_people', { id: 10011, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(calls[0]).toEqual({ id: 10011, detectOnly: true });
    expect(dry.text).toContain('1 distracting person found at (0.36, 0.57)');
    expect(dry.text).toContain('Dry run: nothing was removed.');

    const out = await callTool(client, 'remove_distracting_people', { id: 10011 });
    expect(out.isError).toBe(false);
    expect(calls[1]).toMatchObject({ id: 10011, generative: false, snapshotIds: [10011] });
    expect(calls[1]).not.toHaveProperty('detectOnly');
    expect(out.text).toContain('Removed in 31 s, without Generative AI (content-aware fill) (Lightroom\'s filter "Distracting People Removal", area (0.34, 0.54)–(0.38, 0.61))');
    expect(out.text).toContain('Snapshot');
    // the session snapshot is taken once
    await callTool(client, 'remove_distracting_people', { id: 10011 });
    expect(calls[2]).not.toHaveProperty('snapshotIds');

    // Generative AI only when asked for, and said in the answer.
    const generative = await callTool(client, 'remove_distracting_people', { id: 10011, generative: true });
    expect(calls[3]).toMatchObject({ id: 10011, generative: true });
    expect(generative.text).toContain('Removed in 31 s, with Generative AI');
    expect(generative.structured).toMatchObject({ generative: true });
  });

  it('says when nobody is found and when the panel preferences could not be put back', async () => {
    const fake = await startFake();
    serveMasks(fake, [row(10011)]);
    fake.handlers.remove_people = () => ({ photo: ROW, found: 0, people: [], detectMs: 25000, applied: false, prefsRestored: false });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_distracting_people', { id: 10011 });
    expect(out.text).toContain('found no distracting person on this photo (detection 25 s): nothing was changed');
    expect(out.text).toContain('could not be put back');
  });

  it('maps the filter area from sensor pixels to the preview', () => {
    const mf = maskFrame(row(10011) as never);
    const [area] = filterAreas(mf, FILTER);
    expect(area?.from[0]).toBeCloseTo((2389 - 12) / 7008, 2);
    expect(area?.to[1]).toBeCloseTo((2864 - 8) / 4672, 2);
    expect(filterAreas(mf, undefined)).toEqual([]);
  });
});

describe('remove_reflections', () => {
  it('turns it on, changes it, reports nothing to change, and asks for a snapshot once', async () => {
    const fake = await startFake();
    const calls: Array<Record<string, unknown>> = [];
    let state = { on: false, amount: 100, quality: 'preview', enabled: true };
    fake.handlers.remove_reflections = (payload) => {
      calls.push(payload);
      const before = { ...state };
      const wanted = payload.remove ? { ...state, on: false } : { on: true, amount: payload.amount as number, quality: payload.quality as string, enabled: true };
      const changed = JSON.stringify(before) !== JSON.stringify(wanted);
      state = wanted;
      return {
        photo: ROW,
        before,
        state,
        action: !changed ? 'none' : payload.remove ? 'removed' : before.on ? 'amount' : 'applied',
        callback: changed ? true : undefined,
        panelMs: 20000,
        ms: 15000,
        filter: state.on ? { name: 'Reflections', areas: [{ blend: '644245094/1073741824' }], crop: {} } : undefined,
        ai: changed ? { ms: 6800, updated: calls.length !== 3 } : undefined,
        prefsRestored: true,
        snapshots: payload.snapshotIds ? 1 : 0
      };
    };
    const client = await connectMcp(fake.home);
    const on = await callTool(client, 'remove_reflections', { id: 10011, amount: 60 });
    expect(on.isError).toBe(false);
    expect(calls[0]).toMatchObject({ id: 10011, amount: 60, quality: 'standard', remove: false, snapshotIds: [10011] });
    expect(on.text).toContain('Reflection removal off → on, amount 60, quality standard in 15 s (panel ready after 20 s)');
    expect(on.text).toContain('Stored as Lightroom\'s filter "Reflections" at 60 %');
    expect(on.text).toContain('Lightroom then brought the photo\'s AI settings up to date in 6.8 s');
    const same = await callTool(client, 'remove_reflections', { id: 10011, amount: 60 });
    expect(same.text).toContain('Nothing to change: reflection removal is already on, amount 60, quality standard');
    expect(same.text).not.toContain('AI');
    const off = await callTool(client, 'remove_reflections', { id: 10011, remove: true });
    expect(off.text).toContain('on, amount 60, quality standard → off');
    expect(off.text).toContain('Lightroom still marks the photo for an AI update: call update_ai_masks');
    expect(calls[2]).not.toHaveProperty('snapshotIds');
  });

  it('says when the stored strength is not the amount asked', async () => {
    const fake = await startFake();
    fake.handlers.remove_reflections = () => ({
      photo: ROW,
      before: { on: true, amount: 60, quality: 'standard', enabled: true },
      state: { on: true, amount: 80, quality: 'standard', enabled: true },
      action: 'amount',
      ms: 200,
      filter: { name: 'Reflections', areas: [{ blend: '644245094/1073741824' }], crop: {} },
      prefsRestored: true
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_reflections', { id: 10011, amount: 80 });
    expect(out.text).toContain('Lightroom had stored 60 % instead of 80 % when the call ended');
  });

  it('passes an unsupported photo through as an error', async () => {
    const fake = await startFake();
    fake.handlers.remove_reflections = () => ({ error: { code: 'UNSUPPORTED', message: 'Lightroom does not offer reflection removal on this photo.' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_reflections', { id: 1 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('[UNSUPPORTED]');
  });
});
