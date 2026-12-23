import { describe, expect, it } from 'vitest';
import { uprightName } from '../src/tools/upright.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings } from './settings-store.js';

describe('set_upright', () => {
  it('names the modes Lightroom stores', () => {
    expect([0, 1, 2, 3, 4, 5, undefined, 9].map(uprightName)).toEqual(['off', 'auto', 'full', 'level', 'vertical', 'guided', 'off', 'mode 9']);
  });

  it('writes PerspectiveUpright on the photos that change, as one named history step', async () => {
    const fake = await startFake();
    const store = {
      1: { PerspectiveUpright: 0, UprightTransformCount: 6 },
      2: { PerspectiveUpright: 4, UprightTransformCount: 6 }
    };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_upright', { ids: [1, 2], mode: 'vertical' });
    expect(out.isError).toBe(false);
    expect(store[1].PerspectiveUpright).toBe(4);
    expect(log.history).toEqual(['Claude – Upright vertical']);
    expect(out.text).toContain('Upright: off → vertical');
    expect(out.text).toContain('1 photo(s) already had Upright vertical.');
    expect(out.text).toContain('guides ["grid"]');
    expect(out.structured?.photos).toEqual([{ id: 1, before: 'off', after: 'vertical' }]);
  });

  it('reports a dry run and a photo Lightroom has not analysed, and refuses guided', async () => {
    const fake = await startFake();
    const store = { 3: { PerspectiveUpright: 0 } };
    const log = withSettings(fake, store);
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'set_upright', { ids: [3], mode: 'level', dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written. Upright would become level on 1 photo(s)');
    expect(dry.text).toContain('has not computed Upright on #3');
    expect(log.history).toEqual([]);
    const same = await callTool(client, 'set_upright', { ids: [3], mode: 'off' });
    expect(same.text).toContain('Nothing to change');
    const guided = await callTool(client, 'set_upright', { ids: [3], mode: 'guided' });
    expect(guided.isError).toBe(true);
    expect(log.history).toEqual([]);
  });
});
