import { describe, expect, it } from 'vitest';
import { buildSearch, describeSmart } from '../src/tools/collections.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';

interface FakeCollection {
  id: number;
  name: string;
  kind: 'collection' | 'smart' | 'set';
  path: string;
  photos: number[];
}

/**
 * A small Collections panel in the fake Lightroom, with the behaviour of commands/collections.lua:
 * reuse by path, sets created on the way, smart collections refused by edit_collection, nothing ever deleted.
 */
function fakeCollections(fake: FakeLightroom, initial: FakeCollection[] = []): FakeCollection[] {
  const rows = [...initial];
  let nextId = 900;
  const row = (c: FakeCollection): Record<string, unknown> => ({ id: c.id, name: c.name, kind: c.kind, path: c.path, count: c.photos.length });
  const find = (ref: unknown): FakeCollection | undefined =>
    rows.find((c) => c.kind !== 'set' && (typeof ref === 'number' ? c.id === ref : c.name === ref || c.path === ref));

  fake.handlers.list_collections = () => ({ collections: rows.map(row) });

  fake.handlers.create_collection = (payload) => {
    const kind = payload.smart ? 'smart' : 'collection';
    const createdSets: string[] = [];
    let prefix = '';
    if (typeof payload.parent === 'string') {
      for (const part of payload.parent.split('/')) {
        prefix += part;
        if (!rows.some((c) => c.kind === 'set' && c.path === prefix)) {
          createdSets.push(prefix);
          if (!payload.dryRun) rows.push({ id: nextId++, name: part, kind: 'set', path: prefix, photos: [] });
        }
        prefix += '/';
      }
    }
    const path = prefix + String(payload.name);
    const ids = ((payload.ids as number[] | undefined) ?? []).filter((id, i, list) => list.indexOf(id) === i);
    const existing = rows.find((c) => c.path === path);
    if (existing && existing.kind !== kind) {
      return { error: { code: 'INVALID_PARAMS', message: `"${path}" already exists as a ${existing.kind}: pick another name.` } };
    }
    const toAdd = existing ? ids.filter((id) => !existing.photos.includes(id)) : ids;
    const matches = payload.smart && !existing ? 101 : undefined;
    const target: FakeCollection = existing ?? { id: payload.dryRun ? 0 : nextId++, name: String(payload.name), kind, path, photos: [] };
    const countBefore = target.photos.length;
    if (!payload.dryRun) {
      if (!existing) rows.push(target);
      target.photos.push(...toAdd);
    }
    const wrote = !payload.dryRun && (!existing || toAdd.length > 0);
    return {
      collection: { ...row(target), id: existing || !payload.dryRun ? target.id : undefined, count: payload.dryRun ? countBefore : target.photos.length },
      existed: existing !== undefined,
      // an empty Lua table arrives as an object
      createdSets: createdSets.length > 0 ? createdSets : {},
      added: toAdd.length,
      alreadyIn: ids.length - toAdd.length,
      matches,
      dryRun: payload.dryRun ? true : undefined,
      actionName: wrote ? payload.actionName : undefined
    };
  };

  fake.handlers.edit_collection = (payload) => {
    const target = find(payload.collection);
    if (!target) return { error: { code: 'NOT_FOUND', message: `No collection named "${String(payload.collection)}".` } };
    if (target.kind === 'smart') {
      return { error: { code: 'INVALID_PARAMS', message: `"${target.path}" is a smart collection: its rules decide which photos it holds.` } };
    }
    const ids = payload.ids as number[];
    const inside = ids.filter((id) => target.photos.includes(id));
    const outside = ids.filter((id) => !target.photos.includes(id));
    const changed = payload.action === 'add' ? outside : inside;
    const unchanged = payload.action === 'add' ? inside : outside;
    const countBefore = target.photos.length;
    if (!payload.dryRun) {
      if (payload.action === 'add') target.photos.push(...changed);
      else target.photos = target.photos.filter((id) => !changed.includes(id));
    }
    return {
      collection: row(target),
      action: payload.action,
      countBefore,
      changed: changed.length > 0 ? changed : {},
      unchanged: unchanged.length > 0 ? unchanged : {},
      dryRun: payload.dryRun ? true : undefined,
      actionName: !payload.dryRun && changed.length > 0 ? payload.actionName : undefined
    };
  };
  return rows;
}

describe('smart rules', () => {
  it('become the search descriptor Lightroom expects', () => {
    const search = buildSearch({
      match: 'all',
      rules: [
        { field: 'keyword', op: 'contains', value: 'Travel album' },
        { field: 'keyword', op: 'contains_any', value: 'kite wing' },
        { field: 'copy_name', op: 'not_empty' },
        { field: 'rating', op: '>=', value: 3 },
        { field: 'flag', op: 'is', value: 'pick' },
        { field: 'label', op: 'is_not', value: 'red' },
        { field: 'edited', value: false },
        { field: 'captured', op: 'between', value: '2026-06-10', to: '2026-06-20' },
        { field: 'captured', op: 'after', value: '2026-06-10' },
        { field: 'style', op: 'is', value: 'bold' },
        { field: 'style', op: 'is_not', value: 'artistic' }
      ]
    });
    expect(search).toEqual({
      combine: 'intersect',
      rules: [
        { criteria: 'keywords', operation: 'all', value: 'Travel album' },
        { criteria: 'keywords', operation: 'any', value: 'kite wing' },
        { criteria: 'copyname', operation: 'notEmpty', value: '' },
        { criteria: 'rating', operation: '>=', value: 3 },
        { criteria: 'pick', operation: '==', value: 1 },
        { criteria: 'labelColor', operation: '!=', value: 1 },
        { criteria: 'hasAdjustments', operation: 'isFalse', value: true },
        { criteria: 'captureTime', operation: 'in', value: '2026-06-10', value2: '2026-06-20' },
        { criteria: 'captureTime', operation: '>', value: '2026-06-10' },
        { criteria: 'sdktext:com.claude-lightroom-bridge.plugin.style', operation: 'any', value: 'bold' },
        { criteria: 'sdktext:com.claude-lightroom-bridge.plugin.style', operation: 'noneOf', value: 'artistic' }
      ]
    });
    expect(buildSearch({ match: 'any', rules: [{ field: 'text', op: 'contains', value: 'lisbon' }] }).combine).toBe('union');
    expect(buildSearch({ match: 'none', rules: [{ field: 'flag', op: 'is', value: 'reject' }] })).toEqual({
      combine: 'exclude',
      rules: [{ criteria: 'pick', operation: '==', value: -1 }]
    });
  });

  it('refuse a rule that makes no sense, in words', () => {
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'keyword', op: 'contains' }] })).toThrow(/needs a "value"/);
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'folder', op: 'is_empty' }] })).toThrow(/only applies to/);
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'title', op: 'is_empty', value: 'x' }] })).toThrow(/takes no value/);
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'captured', op: 'between', value: '2026-06-10' }] })).toThrow(/needs "to"/);
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'captured', op: 'between', value: '2026-06-10', to: '2026-06-01' }] })).toThrow(/comes after/);
    expect(() => buildSearch({ match: 'all', rules: [{ field: 'captured', op: 'on', value: '2026-06-10', to: '2026-06-12' }] })).toThrow(/between/);
  });

  it('are described in plain words', () => {
    expect(
      describeSmart({
        match: 'all',
        rules: [
          { field: 'keyword', op: 'contains', value: 'Travel album' },
          { field: 'rating', op: '>=', value: 3 },
          { field: 'style', op: 'is', value: 'bold' }
        ]
      })
    ).toBe('keyword contains “Travel album” and rating >= 3 and Claude style is Bold');
    expect(describeSmart({ match: 'any', rules: [{ field: 'copy_name', op: 'is_empty' }, { field: 'edited', value: true }] })).toBe(
      'copy name is empty or has Develop adjustments'
    );
  });
});

describe('collection tools', () => {
  it('create_collection makes a collection with its photos, and list_collections shows it', async () => {
    const fake = await startFake();
    fakeCollections(fake, [{ id: 5, name: 'Travel 2026', kind: 'collection', path: 'Travel 2026', photos: [1, 2, 3] }]);
    const client = await connectMcp(fake.home);

    const out = await callTool(client, 'create_collection', { name: 'Travel album', ids: [11, 12, 12] });
    expect(out.isError).toBe(false);
    expect(fake.received.at(-1)?.name).toBe('create_collection');
    expect(fake.received.at(-1)?.payload).toMatchObject({
      name: 'Travel album',
      ids: [11, 12, 12],
      actionName: 'Claude – new collection “Travel album”',
      dryRun: false
    });
    expect(fake.received.at(-1)?.payload.smart).toBeUndefined();
    expect(out.text).toContain('Collection "Travel album" created (id 900) with 2 photos.');
    expect(out.text).toContain('collectionId 900');
    expect(out.text).toContain('Edit > Undo');
    expect(out.structured).toMatchObject({ existed: false, added: 2, createdSets: [], collection: { id: 900, kind: 'collection' } });

    const list = await callTool(client, 'list_collections');
    expect(list.text).toContain('Travel 2026  (3)  — collection, id 5');
    expect(list.text).toContain('Travel album  (2)  — collection, id 900');
  });

  it('create_collection reuses an existing collection and reports the sets it creates', async () => {
    const fake = await startFake();
    const rows = fakeCollections(fake, [{ id: 5, name: 'Album', kind: 'collection', path: 'Album', photos: [11] }]);
    const client = await connectMcp(fake.home);

    const again = await callTool(client, 'create_collection', { name: 'Album', ids: [11, 12] });
    expect(again.text).toContain('Collection "Album" already existed (id 5): 1 photo added, it now holds 2.');
    expect(again.text).toContain('1 photo of the ones given was already in it.');
    const same = await callTool(client, 'create_collection', { name: 'Album', ids: [11, 12] });
    expect(same.text).toContain('already exists (id 5, 2 photos): nothing to add.');
    expect(same.text).not.toContain('Edit > Undo');

    const nested = await callTool(client, 'create_collection', { name: 'Selects', parent: 'Trips/Travel 2026' });
    expect(nested.text).toContain('Collection "Trips/Travel 2026/Selects" created (id 902), empty.');
    expect(nested.text).toContain('New collection sets created: Trips, Trips/Travel 2026.');
    expect(rows.filter((c) => c.kind === 'set').map((c) => c.path)).toEqual(['Trips', 'Trips/Travel 2026']);
    // nothing was removed or replaced on the way
    expect(rows.find((c) => c.id === 5)?.photos).toEqual([11, 12]);
  });

  it('create_collection makes a smart collection from rules; dry_run only counts the matches', async () => {
    const fake = await startFake();
    const rows = fakeCollections(fake);
    const client = await connectMcp(fake.home);
    const smart = { rules: [{ field: 'keyword', value: 'Travel album' }, { field: 'rating', value: 3 }] };

    const dry = await callTool(client, 'create_collection', { name: 'Album (smart)', smart, dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written.');
    expect(dry.text).toContain('would be created. Rules: keyword contains “Travel album” and rating >= 3. They match 101 photos now.');
    expect(rows).toHaveLength(0);

    const out = await callTool(client, 'create_collection', { name: 'Album (smart)', smart });
    expect(fake.received.at(-1)?.payload).toMatchObject({
      actionName: 'Claude – new smart collection “Album (smart)”',
      smart: {
        combine: 'intersect',
        rules: [
          { criteria: 'keywords', operation: 'all', value: 'Travel album' },
          { criteria: 'rating', operation: '>=', value: 3 }
        ]
      }
    });
    expect(out.text).toContain('Smart collection "Album (smart)" created (id 900).');
    expect(out.text).toContain('They match 101 photos now; Lightroom keeps it up to date.');

    const again = await callTool(client, 'create_collection', { name: 'Album (smart)', smart: { rules: [{ field: 'flag', value: 'pick' }] } });
    expect(again.text).toContain('already exists (id 900, 0 photos): its rules are left as they are.');

    const clash = await callTool(client, 'create_collection', { name: 'Album (smart)', ids: [1] });
    expect(clash.isError).toBe(true);
    expect(clash.text).toContain('pick another name');
  });

  it('add_to_collection and remove_from_collection change one collection and say what stayed as it was', async () => {
    const fake = await startFake();
    const rows = fakeCollections(fake, [
      { id: 5, name: 'Album', kind: 'collection', path: 'Album', photos: [11] },
      { id: 6, name: 'Picks', kind: 'smart', path: 'Picks', photos: [11, 12] }
    ]);
    const client = await connectMcp(fake.home);

    const dry = await callTool(client, 'add_to_collection', { collection: 'Album', ids: [11, 12, 13], dry_run: true });
    expect(dry.text).toContain('Dry run: nothing was written. 2 photos would be added to collection "Album" (id 5), which holds 1 now.');
    expect(rows[0]?.photos).toEqual([11]);

    const added = await callTool(client, 'add_to_collection', { collection: 'Album', ids: [11, 12, 13] });
    expect(fake.received.at(-1)?.name).toBe('edit_collection');
    expect(fake.received.at(-1)?.payload).toMatchObject({
      collection: 'Album',
      ids: [11, 12, 13],
      action: 'add',
      actionName: 'Claude – collection “Album”: +3 photos',
      dryRun: false
    });
    expect(added.text).toContain('2 photos added to collection "Album" (id 5): it now holds 3.');
    expect(added.text).toContain('Already in it: #11.');
    expect(added.text).toContain('Added: #12, #13.');
    expect(added.structured).toMatchObject({ changed: [12, 13], unchanged: [11] });

    const nothing = await callTool(client, 'add_to_collection', { collection: 5, ids: [12] });
    expect(nothing.text).toContain('Nothing to add: collection "Album" (id 5) already holds this photo (3 photos in it).');
    expect(nothing.text).not.toContain('Edit > Undo');
    expect(nothing.structured).toMatchObject({ changed: [], unchanged: [12] });

    const removed = await callTool(client, 'remove_from_collection', { collection: 5, ids: [12, 99] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ collection: 5, action: 'remove', actionName: 'Claude – collection: −2 photos' });
    expect(removed.text).toContain('1 photo taken out of collection "Album" (id 5): it now holds 2.');
    expect(removed.text).toContain('still in the catalog');
    expect(removed.text).toContain('Not in it: #99.');
    expect(rows[0]?.photos).toEqual([11, 13]);
    // the collection is still there, and so is every other one
    expect(rows.map((c) => c.id)).toEqual([5, 6]);

    const smart = await callTool(client, 'add_to_collection', { collection: 'Picks', ids: [13] });
    expect(smart.isError).toBe(true);
    expect(smart.text).toContain('smart collection');
    const missing = await callTool(client, 'remove_from_collection', { collection: 'Nope', ids: [13] });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('[NOT_FOUND]');
  });

  it('refuses unknown arguments, too many photos, and smart rules with photo ids', async () => {
    const fake = await startFake();
    fakeCollections(fake);
    const client = await connectMcp(fake.home);
    const before = fake.names().length;

    const unknown = await callTool(client, 'create_collection', { name: 'A', replace: true });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('replace');
    const both = await callTool(client, 'create_collection', { name: 'A', ids: [1], smart: { rules: [{ field: 'flag', value: 'pick' }] } });
    expect(both.isError).toBe(true);
    expect(both.text).toContain('not both');
    const badRule = await callTool(client, 'create_collection', { name: 'A', smart: { rules: [{ field: 'rating', value: 9 }] } });
    expect(badRule.isError).toBe(true);
    const noRule = await callTool(client, 'create_collection', { name: 'A', smart: { rules: [] } });
    expect(noRule.isError).toBe(true);
    const tooMany = await callTool(client, 'add_to_collection', { collection: 'A', ids: Array.from({ length: 501 }, (_, i) => i + 1) });
    expect(tooMany.isError).toBe(true);
    const none = await callTool(client, 'remove_from_collection', { collection: 'A', ids: [] });
    expect(none.isError).toBe(true);
    // nothing reached Lightroom
    expect(fake.names().length).toBe(before);

    // there is no tool to delete or rename a collection
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['create_collection', 'add_to_collection', 'remove_from_collection']));
    expect(names.filter((name) => /delete_collection|rename_collection|remove_collection$/.test(name))).toEqual([]);
  });
});
