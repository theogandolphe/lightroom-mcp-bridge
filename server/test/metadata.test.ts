import { describe, expect, it } from 'vitest';
import { callTool, connectMcp, startFake } from './helpers.js';

const BASE = { id: 7, fileName: 'DSC07.ARW', rating: 0, keywords: [] as string[] };

describe('metadata tools', () => {
  it('set_rating sends one set_metadata command and reports changed photos', async () => {
    const fake = await startFake();
    fake.handlers.set_metadata = (payload) => ({
      actionName: payload.actionName,
      created: [],
      notFound: [],
      photos: [
        { ...BASE, rating: 4, before: { ...BASE } },
        { ...BASE, id: 8, rating: 4, before: { ...BASE, id: 8, rating: 4 } }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_rating', { ids: [7, 8], rating: 4 });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7, 8], rating: 4, actionName: 'Claude – rating ★★★★', dryRun: false });
    expect(out.text).toContain('1 of 2 photo(s) changed — "Claude – rating ★★★★"');
    expect(out.text).toContain('#7  DSC07.ARW  ★★★★');
  });

  it('set_flag and set_color_label pass their value', async () => {
    const fake = await startFake();
    fake.handlers.set_metadata = () => ({ photos: [{ ...BASE, flag: 'reject', label: 'red', keywords: [] }], created: [], notFound: [] });
    const client = await connectMcp(fake.home);
    await callTool(client, 'set_flag', { ids: [7], flag: 'reject' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ flag: 'reject' });
    await callTool(client, 'set_color_label', { ids: [7], label: 'none' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ label: 'none', actionName: 'Claude – label none' });
    const bad = await callTool(client, 'set_color_label', { ids: [7], label: 'orange' });
    expect(bad.isError).toBe(true);
  });

  it('set_keywords reports created and missing keywords; plugin [] lists are accepted', async () => {
    const fake = await startFake();
    fake.handlers.set_metadata = (payload) => ({
      dryRun: payload.dryRun,
      created: ['Places > Lisbon'],
      notFound: ['old'],
      photos: [{ ...BASE, keywords: ['kitesurf', 'Lisbon'], before: { ...BASE, keywords: [] } }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_keywords', { ids: [7], add: ['kitesurf', 'Places > Lisbon'], remove: ['old'] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ add: ['kitesurf', 'Places > Lisbon'], remove: ['old'] });
    expect(out.text).toContain('— keywords: kitesurf, Lisbon');
    expect(out.text).toContain('New keywords created: Places > Lisbon.');
    expect(out.text).toContain('nothing to remove: old.');
    const dry = await callTool(client, 'set_keywords', { ids: [7], add: ['kitesurf'], dry_run: true });
    expect(dry.text).toContain('Dry run');
    expect(dry.text).toContain('Keywords that would be created');
    const none = await callTool(client, 'set_keywords', { ids: [7] });
    expect(none.isError).toBe(true);
  });
});
