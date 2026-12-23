import { describe, expect, it } from 'vitest';
import { describeFilter, describeStored } from '../src/tools/collections.js';
import { COPY_GROUPS } from '../src/tools/library.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const BASE = { id: 7, fileName: 'DSC07.ARW', rating: 0 };

describe('set_photo_text', () => {
  it('maps the arguments to the plugin fields and reports what changed', async () => {
    const fake = await startFake();
    fake.handlers.set_photo_text = (payload) => ({
      actionName: payload.actionName,
      photos: [
        {
          ...BASE,
          before: { title: 'Old', copyrightState: 'unknown' },
          text: { title: 'Lane in Lisbon', city: 'Lisbon', copyrightState: 'public domain', altText: 'A white lane' },
          gps: { latitude: 38.7075, longitude: -9.1364, altitude: 12 }
        }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_photo_text', {
      ids: [7],
      title: 'Lane in Lisbon',
      city: 'Lisbon',
      sublocation: '',
      country_code: 'PT',
      copyright_status: 'public_domain',
      alt_text: 'A white lane',
      gps: { latitude: 38.7075, longitude: -9.1364, altitude: 12 }
    });
    expect(out.isError).toBe(false);
    expect(fake.received.at(-1)?.payload).toMatchObject({
      ids: [7],
      text: { title: 'Lane in Lisbon', city: 'Lisbon', location: '', isoCountryCode: 'PT', copyrightState: 'public domain', altText: 'A white lane' },
      gps: { latitude: 38.7075, longitude: -9.1364, altitude: 12 },
      replaceGps: false,
      dryRun: false
    });
    expect(fake.received.at(-1)?.payload.clearGps).toBeUndefined();
    expect(out.text).toContain('Title: “Old” → “Lane in Lisbon”');
    expect(out.text).toContain('City: empty → “Lisbon”');
    expect(out.text).toContain('Copyright status: “unknown” → “public domain”');
    expect(out.text).toContain('Position: none → 38.7075, -9.1364, 12 m');
    expect(out.text).toContain('Edit > Undo');
  });

  it('says when a position was kept, and takes empty Lua tables', async () => {
    const fake = await startFake();
    fake.handlers.set_photo_text = (payload) => ({
      actionName: payload.actionName,
      photos: [{ ...BASE, before: [], text: [], gpsKept: true, gpsBefore: { latitude: 36.5, longitude: 25 }, gps: { latitude: 36.5, longitude: 25 } }]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_photo_text', { ids: [7], gps: { latitude: 37, longitude: 25.3 } });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Position kept: the photo already has 36.5, 25');
    expect(out.text).toContain('"replace_gps": true');
    await callTool(client, 'set_photo_text', { ids: [7], gps: { latitude: 37, longitude: 25.3 }, replace_gps: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ replaceGps: true });
    await callTool(client, 'set_photo_text', { ids: [7], clear_gps: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ clearGps: true });
    expect(fake.received.at(-1)?.payload.gps).toBeUndefined();
  });

  it('a dry run lists the current values; bad calls never reach Lightroom', async () => {
    const fake = await startFake();
    fake.handlers.set_photo_text = () => ({ dryRun: true, photos: [{ ...BASE, before: { caption: 'Now' } }] });
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'set_photo_text', { ids: [7], caption: 'New', title: 'T', dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written');
    expect(dry.text).toContain('Caption: “Now”');
    expect(dry.text).toContain('Title: empty');
    const before = fake.names().length;
    expect((await callTool(client, 'set_photo_text', { ids: [7] })).text).toContain('Nothing to write');
    expect((await callTool(client, 'set_photo_text', { ids: [7], gps: { latitude: 1, longitude: 1 }, clear_gps: true })).text).toContain('not both');
    expect((await callTool(client, 'set_photo_text', { ids: [7], gps: { latitude: 95, longitude: 1 } })).isError).toBe(true);
    expect((await callTool(client, 'set_photo_text', { ids: [7], titel: 'x' })).text).toContain('titel');
    expect((await callTool(client, 'set_photo_text', { ids: Array.from({ length: 201 }, (_, i) => i + 1), title: 'x' })).isError).toBe(true);
    expect(fake.names().length).toBe(before);
  });
});

describe('rotate_photos and metadata presets', () => {
  it('rotate_photos reports the sizes and a photo that did not turn', async () => {
    const fake = await startFake();
    fake.handlers.rotate_photos = (payload) => ({
      direction: payload.direction,
      actionName: payload.actionName,
      photos: [
        { ...BASE, sizeBefore: { width: 6000, height: 4000 }, size: { width: 4000, height: 6000 } },
        { ...BASE, id: 8, sizeBefore: { width: 6000, height: 4000 }, size: { width: 6000, height: 4000 } }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'rotate_photos', { ids: [7, 8], direction: 'left' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7, 8], direction: 'left', actionName: 'Claude – rotate left', dryRun: false });
    expect(out.text).toContain('2 photos turned a quarter turn left');
    expect(out.text).toContain('6000 × 4000 → 4000 × 6000');
    expect(out.text).toContain('1 photo still show their old size');
    expect((await callTool(client, 'rotate_photos', { ids: [7], direction: 'up' })).isError).toBe(true);
  });

  it('list_metadata_presets says how to make one when there is none; apply_metadata_preset reports the fields', async () => {
    const fake = await startFake();
    fake.handlers.list_metadata_presets = () => ({ presets: {} });
    const client = await connectMcp(fake.home);
    expect((await callTool(client, 'list_metadata_presets')).text).toContain('Edit Presets');
    fake.handlers.list_metadata_presets = () => ({ presets: [{ name: 'Copyright Jane Doe', id: 'abc' }] });
    expect((await callTool(client, 'list_metadata_presets')).text).toContain('Copyright Jane Doe');
    fake.handlers.apply_metadata_preset = (payload) => ({
      preset: { name: 'Copyright Jane Doe', id: 'abc' },
      actionName: payload.actionName,
      photos: [{ ...BASE, before: [], text: { copyright: '© Jane Doe', creator: 'Jane Doe' } }]
    });
    const out = await callTool(client, 'apply_metadata_preset', { ids: [7], preset: 'Copyright Jane Doe' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7], preset: 'Copyright Jane Doe', dryRun: false });
    expect(out.text).toContain('Preset "Copyright Jane Doe" applied to 1 photo');
    expect(out.text).toContain('Copyright: empty → “© Jane Doe”');
  });
});

describe('keywords', () => {
  it('list_keywords shows paths, counts, synonyms and the export flag', async () => {
    const fake = await startFake();
    fake.handlers.list_keywords = () => ({
      total: 3,
      keywords: [
        { id: 1, name: 'Lisbon', path: 'Places > Lisbon', synonyms: ['Νάξος'], includeOnExport: true, photos: 120 },
        { id: 2, name: 'wip', path: 'wip', synonyms: {}, includeOnExport: false, photos: 1 }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_keywords', { filter: 'a', counts: true, limit: 2 });
    expect(fake.received.at(-1)?.payload).toMatchObject({ filter: 'a', counts: true, limit: 2 });
    expect(out.text).toContain('Places > Lisbon (120 photos) — synonyms: Νάξος');
    expect(out.text).toContain('wip (1 photo) — not exported');
    expect(out.text).toContain('1 more');
  });

  it('update_keyword sends only what was given and reports old → new', async () => {
    const fake = await startFake();
    const before = { id: 5, name: 'Kite', path: 'Sport > Kite', synonyms: {}, includeOnExport: true, photos: 12 };
    fake.handlers.update_keyword = (payload) =>
      payload.dryRun
        ? { dryRun: true, before, keyword: before }
        : {
            actionName: payload.actionName,
            before,
            keyword: { ...before, name: 'Kitesurf', path: 'Sport > Kitesurf', synonyms: ['kite'], includeOnExport: true }
          };
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'update_keyword', { keyword: 'Sport > Kite', new_name: 'Kitesurf', synonyms: ['kite'], dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written. Keyword "Sport > Kite" (on 12 photos) would change');
    expect(dry.text).toContain('Name: “Kite” → “Kitesurf”');
    expect(dry.text).toContain('Synonyms: none → kite');
    const out = await callTool(client, 'update_keyword', { keyword: 'Sport > Kite', new_name: 'Kitesurf', synonyms: ['kite'] });
    const payload = fake.received.at(-1)?.payload ?? {};
    expect(payload).toMatchObject({ keyword: 'Sport > Kite', newName: 'Kitesurf', synonyms: ['kite'], dryRun: false });
    expect('includeOnExport' in payload).toBe(false);
    expect(out.text).toContain('It is now "Sport > Kitesurf"');
    const sent = fake.names().length;
    expect((await callTool(client, 'update_keyword', { keyword: 'Kite' })).text).toContain('new_name');
    expect(fake.names().length).toBe(sent);
    // no tool deletes or merges keywords
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((name) => /delete_keyword|merge_keyword/.test(name))).toEqual([]);
  });
});

describe('paste_settings', () => {
  const pasted = (payload: Record<string, unknown>): Record<string, unknown> => ({
    pasted: true,
    changed: 1,
    snapshots: Array.isArray(payload.snapshotIds) ? payload.snapshotIds.length : 0,
    actionName: payload.actionName,
    copied: payload.from === undefined ? undefined : { id: payload.from, groups: payload.groups },
    photos: [
      { ...BASE, style: 'natural', before: { Exposure2012: 0, Saturation: 0 }, applied: { Exposure2012: 0.5, Saturation: 20 }, masksBefore: 0, masksAfter: 2, needsAI: true },
      { ...BASE, id: 8, before: [], applied: [], masksBefore: 1, masksAfter: 1 }
    ]
  });

  it('copies chosen groups from a photo, takes the snapshot once, reports changes and the level', async () => {
    const fake = await startFake();
    fake.handlers.paste_settings = pasted;
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'paste_settings', { ids: [7, 8, 3], from: 3, groups: ['basic', 'masking'], replace_masks: true });
    const payload = fake.received.at(-1)?.payload ?? {};
    expect(payload).toMatchObject({ ids: [7, 8], from: 3, groups: ['basic', 'masking'], replaceMasks: true, updateAI: true, snapshotIds: [7, 8] });
    expect(payload.actionName).toBe('Claude – paste basic, masking from #3');
    expect(payload.reportKeys).toEqual(expect.arrayContaining(['Exposure2012', 'Glow', 'ReshapeAmount', 'CropAngle']));
    expect(out.text).toContain('Pasted basic, masking from #3 onto 2 photos: 1 changed');
    expect(out.text).toContain('Exposure: 0 → +0.5');
    expect(out.text).toContain('Masks: 0 → 2');
    expect(out.text).toContain('1 photo now need an AI update');
    expect(out.text).toContain('Saturation +20');
    expect(out.text).toContain('Snapshot "Claude – before');
    // second paste in the same session: no new snapshot
    await callTool(client, 'paste_settings', { ids: [7, 8], from: 3, preset: 'all' });
    const second = fake.received.at(-1)?.payload ?? {};
    expect(second.snapshotIds).toBeUndefined();
    expect(second).toMatchObject({ preset: 'all' });
  });

  it("pastes Lightroom's clipboard without from, and refuses mixed arguments before calling Lightroom", async () => {
    const fake = await startFake();
    fake.handlers.paste_settings = (payload) => ({ pasted: true, changed: 0, actionName: payload.actionName, photos: [{ ...BASE, before: {}, applied: {} }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'paste_settings', { ids: [7] });
    expect(fake.received.at(-1)?.payload.from).toBeUndefined();
    expect(out.text).toContain('Pasted the settings copied in Lightroom onto 1 photo: 0 changed');
    expect(out.text).toContain('Nothing changed');
    expect(out.text).not.toContain('Edit > Undo');
    const sent = fake.names().length;
    expect((await callTool(client, 'paste_settings', { ids: [7], groups: ['basic'] })).text).toContain('go with "from"');
    expect((await callTool(client, 'paste_settings', { ids: [7], from: 3, groups: ['basic'], preset: 'all' })).text).toContain('not both');
    expect((await callTool(client, 'paste_settings', { ids: [3], from: 3 })).text).toContain('other than the source');
    expect((await callTool(client, 'paste_settings', { ids: [7], from: 3, groups: ['glow'] })).isError).toBe(true);
    expect(fake.names().length).toBe(sent);
    expect(COPY_GROUPS).toEqual(expect.arrayContaining(['masking', 'cropTool', 'colorGrading', 'effects']));
  });
});

describe('smart previews, backup, old snapshots', () => {
  it('build_smart_previews counts what was built, what existed and what is offline', async () => {
    const fake = await startFake();
    fake.handlers.build_smart_previews = (payload) => ({
      toBuild: 1,
      dryRun: payload.dryRun ? true : undefined,
      ms: payload.dryRun ? undefined : 1100,
      photos: [
        { ...BASE, online: true, outcome: payload.dryRun ? undefined : 'created', smartPreview: payload.dryRun ? undefined : { bytes: 811800 } },
        { ...BASE, id: 8, online: true, outcome: 'existed', smartPreview: { bytes: 900000 } },
        { ...BASE, id: 9, online: false, outcome: 'offline' }
      ]
    });
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'build_smart_previews', { ids: [7, 8, 9], dry_run: true });
    expect(dry.text).toContain('Of 3 photos, 1 has a smart preview, 1 would get one, 1 cannot (original offline)');
    const out = await callTool(client, 'build_smart_previews', { ids: [7, 8, 9] });
    expect(out.text).toContain('1 smart preview built in 1.1 s; 1 existed already');
    expect(out.text).toContain('created, smart preview 0.8 MB');
    expect(out.text).toContain('1 photo skipped: the original is offline');
  });

  it('request_catalog_backup says nothing is backed up yet', async () => {
    const fake = await startFake();
    fake.handlers.request_catalog_backup = () => ({ requested: true, catalog: 'C:\\Lightroom\\Travel.lrcat' });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'request_catalog_backup');
    expect(out.text).toContain('when it next closes');
    expect(out.text).toContain('Travel.lrcat');
  });

  it('clean_snapshots is a dry run unless told otherwise, and never goes under 30 days', async () => {
    const fake = await startFake();
    const old = { id: 'a', name: 'Claude – before 2026-08-01 09:00:00', ageDays: 126 };
    fake.handlers.clean_snapshots = (payload) => ({
      olderThanDays: payload.olderThanDays,
      automatic: 9,
      kept: 8,
      found: 1,
      deleted: payload.dryRun ? 0 : 1,
      dryRun: payload.dryRun ? true : undefined,
      photos: [{ ...BASE, snapshotCount: 12, old: [payload.dryRun ? old : { ...old, deleted: true }] }, { ...BASE, id: 8, snapshotCount: 12, old: {} }]
    });
    const client = await connectMcp(fake.home);
    const dry = await callTool(client, 'clean_snapshots', { ids: [7, 8] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7, 8], olderThanDays: 30, dryRun: true });
    expect(dry.text).toContain('Dry run: nothing was deleted. 1 automatic snapshot older than 30 days would be deleted, 8 more recent would stay');
    expect(dry.text).toContain('"Claude – before 2026-08-01 09:00:00"  (126 days old)');
    const out = await callTool(client, 'clean_snapshots', { ids: [7, 8], older_than_days: 60, dry_run: false });
    expect(fake.received.at(-1)?.payload).toMatchObject({ olderThanDays: 60, dryRun: false });
    expect(out.text).toContain('1 old automatic snapshot deleted (older than 60 days); 8 more recent kept');
    expect(out.text).toContain('— deleted');
    expect(out.text).toContain('cannot be undone');
    const sent = fake.names().length;
    expect((await callTool(client, 'clean_snapshots', { ids: [7], older_than_days: 29, dry_run: false })).isError).toBe(true);
    expect((await callTool(client, 'clean_snapshots', { ids: Array.from({ length: 51 }, (_, i) => i + 1) })).isError).toBe(true);
    expect(fake.names().length).toBe(sent);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'clean_snapshots');
    expect(tool?.annotations?.destructiveHint).toBe(true);
  });
});

describe('collection updates and the Library view', () => {
  it('update_collection sends Lightroom rules and reports the old ones', async () => {
    const fake = await startFake();
    fake.handlers.update_collection = (payload) => ({
      collection: { id: 40, name: 'Selects 4★', kind: 'smart', path: 'Travel/Selects 4★', count: payload.dryRun ? 100 : 31 },
      before: { name: 'Selects', path: 'Selects', count: 100, rules: { combine: 'intersect', rules: [{ criteria: 'keywords', operation: 'all', value: 'Travel album' }] } },
      renamed: true,
      moved: true,
      rulesChanged: true,
      createdSets: payload.dryRun ? ['Travel'] : {},
      matches: 31,
      dryRun: payload.dryRun ? true : undefined,
      actionName: payload.dryRun ? undefined : payload.actionName
    });
    const client = await connectMcp(fake.home);
    const args = {
      collection: 'Selects',
      new_name: 'Selects 4★',
      new_parent: 'Travel',
      smart: { rules: [{ field: 'rating', op: '>=', value: 4 }] }
    };
    const dry = await callTool(client, 'update_collection', { ...args, dry_run: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({
      collection: 'Selects',
      newName: 'Selects 4★',
      newParent: 'Travel',
      smart: { combine: 'intersect', rules: [{ criteria: 'rating', operation: '>=', value: 4 }] },
      dryRun: true
    });
    expect(dry.text).toContain('Dry run: nothing was written. Smart collection "Selects" would change');
    expect(dry.text).toContain('Name: “Selects” → “Selects 4★”');
    expect(dry.text).toContain('Place: the top level → Travel');
    expect(dry.text).toContain('Rules: keywords all “Travel album” → rating >= 4');
    expect(dry.text).toContain('Photos: 100 → 31 (matching the new rules now)');
    expect(dry.text).toContain('Collection sets that would be created: Travel');
    const out = await callTool(client, 'update_collection', args);
    expect(out.text).toContain('It is now "Travel/Selects 4★" (id 40)');
    expect(out.text).toContain('Edit > Undo');
    await callTool(client, 'update_collection', { set: 'Old set', to_top: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ set: 'Old set', toTop: true });
    const sent = fake.names().length;
    expect((await callTool(client, 'update_collection', { collection: 'A', set: 'B', new_name: 'C' })).text).toContain('one of them');
    expect((await callTool(client, 'update_collection', { collection: 'A' })).text).toContain('Nothing to change');
    expect((await callTool(client, 'update_collection', { collection: 'A', new_parent: 'B', to_top: true })).text).toContain('not both');
    expect(fake.names().length).toBe(sent);
  });

  it('show_in_lightroom reports the source, the view and the filter', async () => {
    const fake = await startFake();
    const filter = { active: true, attribute: true, metadata: false, text: false, minRating: 5, ratingOp: '>=' };
    fake.handlers.show_in_lightroom = (payload) => ({
      source: payload.collection ? { kind: 'collection', name: 'Album', path: 'Travel/Album', id: 9 } : undefined,
      filter: payload.clearFilter ? undefined : filter,
      filterBefore: payload.clearFilter ? filter : undefined,
      filterCleared: payload.clearFilter ? true : undefined,
      selected: Array.isArray(payload.ids) ? payload.ids.length : undefined,
      requested: Array.isArray(payload.ids) ? payload.ids.length : undefined,
      view: payload.view
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'show_in_lightroom', { collection: 'Album', ids: [7, 8], view: 'compare' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ collection: 'Album', ids: [7, 8], view: 'compare' });
    expect(out.text).toContain('Lightroom now shows collection "Travel/Album"');
    expect(out.text).toContain('2 photos selected');
    expect(out.text).toContain('View: Compare');
    expect(out.text).toContain('The Library filter bar is on (attribute filter (rating >= 5))');
    const cleared = await callTool(client, 'show_in_lightroom', { clear_filter: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ clearFilter: true });
    expect(cleared.text).toContain('was turned off');
    const sent = fake.names().length;
    expect((await callTool(client, 'show_in_lightroom', {})).text).toContain('Nothing to show');
    expect((await callTool(client, 'show_in_lightroom', { collection: 'A', source: 'all_photos' })).text).toContain('one of');
    expect((await callTool(client, 'show_in_lightroom', { ids: [7], view: 'compare' })).text).toContain('two photos');
    expect(fake.names().length).toBe(sent);
  });

  it('select_photos passes clear_filter and says when the filter was turned off', async () => {
    const fake = await startFake();
    fake.handlers.select_photos = (payload) => ({
      selected: 1,
      requested: 1,
      activePhoto: BASE,
      sourceChanged: false,
      filterCleared: payload.clearFilter ? { active: true, attribute: true } : undefined
    });
    const client = await connectMcp(fake.home);
    const plain = await callTool(client, 'select_photos', { ids: [7] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [7], clearFilter: false });
    expect(plain.text).not.toContain('filter bar');
    const out = await callTool(client, 'select_photos', { ids: [7], clear_filter: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ clearFilter: true });
    expect(out.text).toContain('The Library filter bar hid the photo and was turned off');
  });

  it('describes stored rules and filters', () => {
    expect(describeStored(undefined)).toBe('no rule');
    expect(
      describeStored({ combine: 'union', rules: [{ criteria: 'rating', operation: '>=', value: 4 }, { criteria: 'captureTime', operation: 'in', value: '2026-07-01', value2: '2026-07-31' }] })
    ).toBe('rating >= 4 or captureTime in “2026-07-01” to 2026-07-31');
    expect(describeFilter({ active: false })).toBe('no filter');
    expect(describeFilter({ active: true, text: true, searchString: 'lisbon', attribute: true, labels: ['red'] })).toBe('attribute filter (label red), text filter “lisbon”');
  });
});
