import { describe, expect, it } from 'vitest';
import { LrError } from '../src/lr/errors.js';
import { errorResult } from '../src/tools/context.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const row = { id: 7, fileName: 'DSC07.ARW', virtualCopy: true, copyName: 'test' };

describe('denoise', () => {
  it('applies Denoise, changes the amount and removes it', async () => {
    const fake = await startFake();
    let state = { denoise: false, amount: 50 };
    fake.handlers.denoise = (payload) => {
      const before = { ...state };
      let action = 'none';
      if (payload.remove) {
        if (state.denoise) action = 'removed';
        state = { ...state, denoise: false };
      } else if (state.denoise) {
        if (state.amount !== payload.amount) action = 'amount';
        state = { denoise: true, amount: payload.amount as number };
      } else {
        action = 'applied';
        state = { denoise: true, amount: payload.amount as number };
      }
      return { photo: row, before, enhance: state, action, ms: action === 'applied' ? 176_000 : 12, ai: action === 'none' ? undefined : { ms: 2600, updated: true }, snapshots: payload.snapshotIds ? 1 : 0 };
    };
    const client = await connectMcp(fake.home);
    const first = await callTool(client, 'denoise', { id: 7, amount: 40 });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('AI Denoise applied at 40 in 176 s.');
    expect(first.text).toContain('Denoise: off → on, amount 40');
    expect(first.text).toContain('AI masks of the photo were recomputed in 2.6 s');
    expect(first.text).toContain('Snapshot "Claude – before');
    expect(fake.received.at(-1)?.payload).toMatchObject({ id: 7, amount: 40, remove: false, snapshotIds: [7] });

    const second = await callTool(client, 'denoise', { id: 7, amount: 60 });
    expect(second.text).toContain('Denoise amount 40 → 60.');
    expect(second.text).not.toContain('Snapshot');
    expect(fake.received.at(-1)?.payload.snapshotIds).toBeUndefined();

    const same = await callTool(client, 'denoise', { id: 7, amount: 60 });
    expect(same.text).toContain('Nothing to change: Denoise is already on, amount 60.');
    const removed = await callTool(client, 'denoise', { id: 7, remove: true });
    expect(removed.text).toContain('AI Denoise removed.');
    expect(removed.structured).toMatchObject({ action: 'removed', running: false });
    expect((await callTool(client, 'denoise', { id: 7, amount: 0 })).isError).toBe(true);
    expect((await callTool(client, 'denoise', { ids: [7] })).isError).toBe(true);
  });

  it('answers "still computing" and gives the result on the next call; a second photo waits its turn in Lightroom', async () => {
    const fake = await startFake();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.handlers.denoise = async (payload) => {
      await gate;
      return { photo: { ...row, id: payload.id }, before: { denoise: false, amount: 50 }, enhance: { denoise: true, amount: 50 }, action: 'applied', ms: 150_000, snapshots: 1 };
    };
    const client = await connectMcp(fake.home, { longWaitMs: 80 });
    const started = await callTool(client, 'denoise', { id: 7 });
    expect(started.isError).toBe(false);
    expect(started.text).toContain('Lightroom is computing Denoise on #7');
    expect(started.structured).toMatchObject({ running: true });

    // A second photo is sent too: the plugin computes them one after the other (its lane for the Develop module).
    const other = await callTool(client, 'denoise', { id: 8 });
    expect(other.isError).toBe(false);
    expect(other.structured).toMatchObject({ id: 8, running: true });
    expect(other.text).toContain('1 other computation is ahead of it');
    expect(other.text).toContain('edits of other photos go on meanwhile');
    // A call that times out meanwhile says what Lightroom is computing.
    const timeout = new LrError('PLUGIN_TIMEOUT', 'The Lightroom plugin is not responding');
    expect(JSON.stringify(errorResult(timeout).content)).toContain('Lightroom is still busy with AI Denoise on #7 (started');
    expect(JSON.stringify(errorResult(new LrError('NOT_FOUND', 'No photo')).content)).toContain('No photo [NOT_FOUND]');

    const again = await callTool(client, 'denoise', { id: 7 });
    expect(again.structured).toMatchObject({ running: true });
    expect(fake.received.filter((m) => m.name === 'denoise')).toHaveLength(2);
    release?.();
    const done = await callTool(client, 'denoise', { id: 7 });
    expect(done.text).toContain('AI Denoise applied at 50 in 150 s.');
    expect(done.text).toContain('Snapshot "Claude – before');
    expect((await callTool(client, 'denoise', { id: 8 })).structured).toMatchObject({ id: 8, action: 'applied', running: false });
    // Once done, timeouts are plain again.
    expect(JSON.stringify(errorResult(timeout).content)).toContain('not responding [PLUGIN_TIMEOUT]');
  });

  it('reports a refusal and forgets the job', async () => {
    const fake = await startFake();
    fake.handlers.denoise = () => ({ error: { code: 'LR_ERROR', message: 'Lightroom did not apply Denoise on this photo. Denoise needs a raw file.' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'denoise', { id: 7 });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('needs a raw file. [LR_ERROR]');
    const next = await callTool(client, 'denoise', { id: 7 });
    expect(next.isError).toBe(true);
    expect(fake.received.filter((m) => m.name === 'denoise')).toHaveLength(2);
  });
});

describe('enhance', () => {
  it('turns Super Resolution on and off, reports the size, refuses an unknown kind', async () => {
    const fake = await startFake();
    let on = false;
    fake.handlers.enhance = (payload) => {
      const before = { denoise: false, rawDetails: true, superResolution: on };
      const wanted = !payload.remove;
      const action = on === wanted ? 'none' : wanted ? 'applied' : 'removed';
      on = wanted;
      const small = { width: 7008, height: 4033 };
      const big = { width: 14016, height: 8066 };
      return {
        photo: row, kind: payload.kind, before, enhance: { ...before, superResolution: on }, action, ms: action === 'applied' ? 17_800 : 40,
        ai: action === 'none' ? undefined : { ms: 1200, updated: true }, sizeBefore: before.superResolution ? big : small, size: on ? big : small,
        snapshots: payload.snapshotIds ? 1 : 0
      };
    };
    const client = await connectMcp(fake.home);
    const first = await callTool(client, 'enhance', { id: 7, kind: 'super_resolution' });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('Super Resolution turned on in 18 s.');
    expect(first.text).toContain('Super Resolution: off → on');
    expect(first.text).toContain('Size (after crop): 7008 × 4033 px → 14016 × 8066 px.');
    expect(first.text).toContain('four times the pixels');
    expect(first.text).toContain('Snapshot "Claude – before');
    expect(fake.received.at(-1)?.payload).toMatchObject({ id: 7, kind: 'superRes', remove: false, snapshotIds: [7] });
    const same = await callTool(client, 'enhance', { id: 7, kind: 'super_resolution' });
    expect(same.text).toContain('Nothing to change: Super Resolution is already on.');
    const off = await callTool(client, 'enhance', { id: 7, kind: 'super_resolution', remove: true });
    expect(off.text).toContain('Super Resolution turned off.');
    expect(off.structured).toMatchObject({ action: 'removed', size: { width: 7008 } });
    expect((await callTool(client, 'enhance', { id: 7, kind: 'denoise' })).isError).toBe(true);
    expect((await callTool(client, 'enhance', { id: 7, kind: 'raw_details', amount: 50 })).isError).toBe(true);
  });

  it('queues behind a Denoise job of another photo, and refuses past the limit', async () => {
    const fake = await startFake();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.handlers.denoise = async () => {
      await gate;
      return { photo: row, before: { denoise: false }, enhance: { denoise: true, amount: 50 }, action: 'applied' };
    };
    const client = await connectMcp(fake.home, { longWaitMs: 50 });
    expect((await callTool(client, 'denoise', { id: 7 })).structured).toMatchObject({ running: true });
    fake.handlers.enhance = async () => {
      await gate;
      return { photo: row, before: {}, enhance: { rawDetails: true }, action: 'applied' };
    };
    const other = await callTool(client, 'enhance', { id: 8, kind: 'raw_details' });
    expect(other.isError).toBe(false);
    expect(other.structured).toMatchObject({ id: 8, running: true });
    expect(other.text).toContain('1 other computation is ahead of it');
    for (let id = 9; id < 19; id++) expect((await callTool(client, 'denoise', { id })).structured).toMatchObject({ running: true });
    const full = await callTool(client, 'denoise', { id: 30 });
    expect(full.isError).toBe(true);
    expect(full.text).toContain('12 Denoise / Enhance computations are already waiting');
    expect(full.text).toContain('Denoise on #7');
    release?.();
  });
});

describe('plugin errors', () => {
  it('reads a raised code back from an INTERNAL error (plugin whose Errors.lua predates the code)', async () => {
    const { pluginError } = await import('../src/lr/client.js');
    const raised = pluginError({ code: 'INTERNAL', message: 'CLB:LR_ERROR:Lightroom refused the Denoise change (toggleEnhance: denoise).\nSecond line.' });
    expect(raised.code).toBe('LR_ERROR');
    expect(raised.message).toBe('Lightroom refused the Denoise change (toggleEnhance: denoise).\nSecond line.');
    expect(pluginError({ code: 'INTERNAL', message: 'commands/x.lua:12: attempt to index a nil value' }).code).toBe('INTERNAL');
    expect(pluginError({ code: 'NOT_FOUND', message: 'CLB:LR_ERROR:x' }).code).toBe('NOT_FOUND');
    expect(pluginError(undefined).code).toBe('INTERNAL');
  });
});
