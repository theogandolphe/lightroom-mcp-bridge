import { describe, expect, it } from 'vitest';
import type { Raw } from '../src/masks/model.js';
import { structureOf } from '../src/masks/model.js';
import { buildSpot, readSpots } from '../src/retouch/spots.js';
import { undoHistoryName, undoLine } from '../src/tools/undo.js';
import { diffSettings, MASKS_KEY, planUndo, sameStored, UNDO, UndoJournal } from '../src/undo/journal.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, connectParts, startFake } from './helpers.js';
import { row, serveMasks, type FixtureRow } from './mask-fixtures.js';
import { ROW, type Store, withSettings } from './settings-store.js';

/**
 * A fake Lightroom whose settings and masks are one state, as in the real one: get_develop_settings with
 * includeMasks returns the masks table too (what the undo record reads before and after each write).
 */
function serveAll(fake: FakeLightroom, store: Store, rows: FixtureRow[] = []) {
  const log = withSettings(fake, store);
  const masks = serveMasks(fake, rows);
  const plain = fake.handlers.get_develop_settings as (payload: Record<string, unknown>) => { photos?: Array<{ id: number; settings: unknown }>; error?: unknown };
  fake.handlers.get_develop_settings = (payload) => {
    const out = plain(payload);
    if (!out.photos || payload.includeMasks !== true) return out;
    for (const photo of out.photos) {
      const table = masks.state.get(photo.id)?.maskTable;
      if (table) photo.settings = { ...(Array.isArray(photo.settings) ? {} : (photo.settings as object)), [MASKS_KEY]: structuredClone(table) };
    }
    return out;
  };
  return { log, masks };
}

const spot = (x: number): Raw => buildSpot({ type: 'heal', center: [x, 0.1], source: [x + 0.05, 0.1], radius: 0.01 });

describe('undo journal', () => {
  it('takes an absent key, an empty list and an empty table for one value, and numbers by their stored value', () => {
    expect(sameStored(undefined, [])).toBe(true);
    expect(sameStored([], {})).toBe(true);
    expect(sameStored(0.3, 0.3000000001)).toBe(true);
    expect(sameStored(0.3, 0.31)).toBe(false);
    expect(sameStored({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(sameStored({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);
    expect(sameStored('0', 0)).toBe(false);
    expect(diffSettings({ a: 1, b: 2, gone: 'x', none: [] }, { a: 1, b: 3, added: true })).toEqual({
      b: { before: 2, after: 3 },
      gone: { before: 'x', after: undefined },
      added: { before: undefined, after: true }
    });
  });

  it('groups the commands of one tool call in one step, newest first, and plans the way back key by key', () => {
    const journal = new UndoJournal();
    journal.record('7', { call: 1, tool: 'set_develop_settings', command: 'apply_settings', historyName: 'Claude – Exposure +0.3', changes: { Exposure2012: { before: 0, after: 0.3 } } });
    journal.record('7', { call: 2, tool: 'edit_photo', command: 'apply_preset', changes: { Exposure2012: { before: 0.3, after: 0.5 }, Vibrance: { before: 0, after: 10 } } });
    journal.record('7', { call: 2, tool: 'edit_photo', command: 'apply_settings', changes: { Vibrance: { before: 10, after: 20 } } });
    journal.record('7', { call: 3, tool: 'set_crop', command: 'apply_settings', changes: {} });
    const steps = journal.steps('7');
    expect(steps.map((s) => [s.tool, s.entries.length])).toEqual([['edit_photo', 2], ['set_develop_settings', 1]]);
    expect(planUndo(steps.slice(0, 1))).toEqual({
      keys: ['Vibrance', 'Exposure2012'],
      target: { Vibrance: 0, Exposure2012: 0.3 },
      expected: { Vibrance: 20, Exposure2012: 0.5 },
      broken: []
    });
    expect(planUndo(steps).target).toEqual({ Vibrance: 0, Exposure2012: 0 });
    journal.drop('7', 1);
    expect(journal.steps('7').map((s) => s.tool)).toEqual(['set_develop_settings']);
    expect(journal.size.photos).toBe(1);
  });

  it('names the keys two steps do not chain on, keeps marks, and knows when a step lost its start', () => {
    const journal = new UndoJournal();
    journal.record('1', { call: 1, command: 'apply_settings', changes: { Shadows2012: { before: 0, after: 20 } } });
    journal.record('1', { call: 2, command: 'apply_settings', changes: { Shadows2012: { before: 35, after: 40 } } });
    expect(planUndo(journal.steps('1')).broken).toEqual(['Shadows2012']);
    journal.mark('1', { call: 3, tool: 'denoise', command: 'denoise', reason: 'AI Denoise' });
    expect(journal.steps('1')[0]).toMatchObject({ tool: 'denoise', barrier: 'AI Denoise' });

    for (let i = 0; i < UNDO.maxEntries + 2; i++) {
      journal.record('2', { call: 10 + Math.floor(i / 3), command: 'apply_settings', changes: { Exposure2012: { before: i, after: i + 1 } } });
    }
    const steps = journal.steps('2');
    expect(steps.flatMap((s) => s.entries)).toHaveLength(UNDO.maxEntries);
    expect(steps[steps.length - 1]?.truncated).toBe(true);
    expect(steps[0]?.truncated).toBe(false);
    expect(journal.hasOlder('2')).toBe(true);
    journal.forget('2');
    expect(journal.steps('2')).toEqual([]);
  });

  it('writes history names without double quotes and lines a reader can follow', () => {
    const journal = new UndoJournal();
    journal.record('1', { call: 1, tool: 'set_mask_adjustments', command: 'mask_write', historyName: 'Claude – mask "Sky": Exposure -0.30 EV', changes: { a: { before: 1, after: 2 } } });
    journal.record('1', { call: 2, tool: 'remove_spots', command: 'apply_settings', historyName: 'Claude – heal 2 spots', changes: { a: { before: 2, after: 3 } } });
    const steps = journal.steps('1');
    expect(undoHistoryName(steps.slice(0, 1))).toBe('Claude – undo remove_spots (heal 2 spots)');
    expect(undoHistoryName(steps)).toBe('Claude – undo 2 steps (remove_spots, set_mask_adjustments)');
    expect(undoHistoryName(steps.slice(1))).not.toContain('"');
    expect(undoLine('RetouchAreas', [1, 2, 3], [1])).toBe('  Spots: 3 → 1');
    expect(undoLine(MASKS_KEY, [{ CorrectionName: 'Sky' }, { CorrectionName: 'Face' }], [{ CorrectionName: 'Sky' }])).toBe('  Masks: 2 (Sky, Face) → 1 (Sky)');
    expect(undoLine('Exposure2012', 0.3, 0)).toBe('  Exposure: +0.3 → 0');
  });
});

describe('undo_last_write', () => {
  it('lists the steps in a dry run, then puts settings back one tool call at a time, newest first', async () => {
    const fake = await startFake();
    const store: Store = { 7: { Exposure2012: 0, Shadows2012: 10, Vibrance: 5 } };
    const { log } = serveAll(fake, store);
    const client = await connectMcp(fake.home, { undo: true });
    await callTool(client, 'set_develop_settings', { ids: [7], set: { exposure: 0.3, shadows: 25 } });
    await callTool(client, 'set_develop_settings', { ids: [7], set: { exposure: 0.8 } });
    expect(store[7]).toEqual({ Exposure2012: 0.8, Shadows2012: 25, Vibrance: 5 });
    const written = log.history.length;

    const dry = await callTool(client, 'undo_last_write', { id: 7, steps: 2 });
    expect(dry.isError).toBe(false);
    expect(dry.text).toContain('Dry run: nothing was written. Undoing 2 step(s) on #7 would put 2 setting(s) back');
    expect(dry.text).toContain('Step 1 (newest): set_develop_settings — “Claude – Exposure +0.8”');
    expect(dry.text).toContain('Exposure: +0.8 → 0');
    expect(dry.text).toContain('Shadows: +25 → +10');
    expect(dry.text).toContain('no earlier write on this photo was recorded since the server started');
    expect(dry.structured).toMatchObject({ dryRun: true, id: 7, keys: ['Exposure2012', 'Shadows2012'] });
    expect(log.history).toHaveLength(written);
    expect(store[7]).toEqual({ Exposure2012: 0.8, Shadows2012: 25, Vibrance: 5 });

    const one = await callTool(client, 'undo_last_write', { id: 7, dry_run: false });
    expect(one.isError).toBe(false);
    expect(one.text).toContain('Undone on #7: 1 step(s), 1 setting(s) back — history step "Claude – undo set_develop_settings (Exposure +0.8)"');
    expect(one.text).toContain('1 more step(s) are recorded');
    expect(store[7]).toEqual({ Exposure2012: 0.3, Shadows2012: 25, Vibrance: 5 });
    expect(log.history[written]).toBe('Claude – undo set_develop_settings (Exposure +0.8)');

    const two = await callTool(client, 'undo_last_write', { id: 7, dry_run: false });
    expect(two.isError).toBe(false);
    expect(store[7]).toEqual({ Exposure2012: 0, Shadows2012: 10, Vibrance: 5 });
    expect(two.structured).toMatchObject({ dryRun: false, notRestored: [] });

    // The undo itself is not a step: nothing is left, and it says where the record starts.
    const none = await callTool(client, 'undo_last_write', { id: 7, dry_run: false });
    expect(none.isError).toBe(true);
    expect(none.text).toContain('Nothing to undo on #7');
    expect(none.text).toContain('restore_snapshot');
    expect(none.text).toContain('[NOTHING_TO_UNDO]');
    expect(log.history).toHaveLength(written + 2);
  });

  it('removes the spots of a bad remove_spots and keeps the earlier ones, down to an empty list', async () => {
    const fake = await startFake();
    const existing = spot(0.1);
    const store: Store = { 10011: { RetouchAreas: [existing], RetouchInfo: ['1'] }, 10002: {} };
    const { log } = serveAll(fake, store, [row(10011), row(10002)]);
    const client = await connectMcp(fake.home, { undo: true });
    const from = { x: 0.6, y: 0.5 };
    const added = await callTool(client, 'remove_spots', { id: 10011, spots: [{ x: 0.5, y: 0.5, from }, { x: 0.8, y: 0.2, from }] });
    expect(added.isError).toBe(false);
    // Lightroom keeps its own index of the spots beside them (seen on 16.0.1): it changes with them.
    (store[10011] as Record<string, unknown>).RetouchInfo = ['1', '2', '3'];
    expect(readSpots(store[10011]?.RetouchAreas)).toHaveLength(3);

    const dry = await callTool(client, 'undo_last_write', { id: 10011 });
    expect(dry.text).toContain('Step 1 (newest): remove_spots — “Claude – heal 2 spots”');
    expect(dry.text).toContain('Spots: 3 → 1');
    expect(dry.text).not.toContain('RetouchInfo');
    expect(dry.structured).toMatchObject({ spots: { from: 3, to: 1 } });
    const out = await callTool(client, 'undo_last_write', { id: 10011, dry_run: false });
    expect(out.isError).toBe(false);
    expect(store[10011]?.RetouchAreas).toEqual([existing]);
    expect(store[10011]?.RetouchInfo).toEqual(['1']);
    expect(log.history[log.history.length - 1]).toBe('Claude – undo remove_spots (heal 2 spots)');

    // The first spots of a photo: the list goes back to empty.
    await callTool(client, 'remove_spots', { id: 10002, spots: [{ x: 0.5, y: 0.5, from }] });
    expect(readSpots(store[10002]?.RetouchAreas)).toHaveLength(1);
    const first = await callTool(client, 'undo_last_write', { id: 10002, dry_run: false });
    expect(first.isError).toBe(false);
    expect(first.text).toContain('Spots: 1 → 0');
    expect(store[10002]?.RetouchAreas).toEqual([]);
  });

  it('writes the earlier masks table back whole, with the current ids as the structure check', async () => {
    const fake = await startFake();
    const original = row(10002);
    const { masks } = serveAll(fake, { 10002: {} }, [row(10002)]);
    const client = await connectMcp(fake.home, { undo: true });
    const changed = await callTool(client, 'set_mask_adjustments', { ids: [10002], mask: 2, set: { exposure: -0.3 } });
    expect(changed.isError).toBe(false);
    const gone = await callTool(client, 'delete_mask', { id: 10002, mask: 1 });
    expect(gone.isError).toBe(false);
    const afterBoth = structuredClone(masks.state.get(10002)?.maskTable as Raw[]);
    expect(afterBoth).toHaveLength(original.maskTable.length - 1);

    const dry = await callTool(client, 'undo_last_write', { id: 10002 });
    expect(dry.text).toContain(`Masks: ${afterBoth.length} (`);
    expect(dry.text).toContain(`→ ${original.maskTable.length} (`);
    expect(masks.writes).toHaveLength(2);

    const out = await callTool(client, 'undo_last_write', { id: 10002, steps: 2, dry_run: false });
    expect(out.isError).toBe(false);
    expect(masks.writes).toHaveLength(3);
    const sent = masks.writes[2] as { items: Array<{ id: number; masks: Raw[]; expect: unknown }>; historyName: string; updateAI: boolean };
    expect(sent.items[0]?.masks).toEqual(original.maskTable);
    expect(sent.items[0]?.expect).toEqual(structureOf(afterBoth));
    expect(sent.historyName).toBe('Claude – undo 2 steps (delete_mask, set_mask_adjustments)');
    // The table that goes back holds AI masks: Lightroom recomputes the ones it flags.
    expect(sent.updateAI).toBe(true);
    expect(masks.state.get(10002)?.maskTable).toEqual(original.maskTable);
    expect(out.structured).toMatchObject({ masks: { from: afterBoth.length, to: original.maskTable.length }, notRestored: [] });
  });

  it('asks Lightroom to recompute AI masks only when the table that goes back holds some', async () => {
    const fake = await startFake();
    const ai = row(10001);
    const radial = row(10011);
    const { masks } = serveAll(fake, { 10001: {}, 10011: {} }, [row(10001), row(10011)]);
    const client = await connectMcp(fake.home, { undo: true });
    await callTool(client, 'delete_mask', { id: 10001, mask: 'Claude AI test Inverted' });
    const out = await callTool(client, 'undo_last_write', { id: 10001, dry_run: false });
    expect(out.isError).toBe(false);
    expect((masks.writes[1] as { updateAI: boolean }).updateAI).toBe(true);
    expect(masks.state.get(10001)?.maskTable).toEqual(ai.maskTable);

    await callTool(client, 'set_mask_adjustments', { ids: [10011], mask: 1, set: { exposure: 0.4 } });
    expect(masks.state.get(10011)?.maskTable).not.toEqual(radial.maskTable);
    const plain = await callTool(client, 'undo_last_write', { id: 10011, dry_run: false });
    expect(plain.isError).toBe(false);
    expect(plain.text).toContain('Masks: 1 (');
    expect(plain.text).toContain('back to their earlier shapes and adjustments');
    expect((masks.writes[3] as { updateAI: boolean }).updateAI).toBe(false);
    expect(masks.state.get(10011)?.maskTable).toEqual(radial.maskTable);
  });

  it('refuses, naming the settings, when the photo no longer holds what the write left; another setting changed by hand is left alone', async () => {
    const fake = await startFake();
    const store: Store = { 7: { Exposure2012: 0, Shadows2012: 10, Vibrance: 5 } };
    const { log } = serveAll(fake, store);
    const client = await connectMcp(fake.home, { undo: true });
    await callTool(client, 'set_develop_settings', { ids: [7], set: { exposure: 0.3, shadows: 25 } });
    const written = log.history.length;
    // The record of that write is complete once a call on the photo answers (the read after it runs behind the answer).
    await callTool(client, 'undo_last_write', { id: 7 });

    // Somebody moves Exposure in Lightroom.
    (store[7] as Record<string, unknown>).Exposure2012 = 1.2;
    for (const dry_run of [true, false]) {
      const refused = await callTool(client, 'undo_last_write', { id: 7, dry_run });
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain('Nothing was written. #7 no longer holds what that write left for: Exposure.');
      expect(refused.text).toContain('[UNDO_REFUSED]');
    }
    expect(log.history).toHaveLength(written);
    expect(store[7]).toEqual({ Exposure2012: 1.2, Shadows2012: 25, Vibrance: 5 });

    // Back as the write left it, and a setting the write never touched is changed by hand: the undo leaves that one alone.
    (store[7] as Record<string, unknown>).Exposure2012 = 0.3;
    (store[7] as Record<string, unknown>).Vibrance = 40;
    const out = await callTool(client, 'undo_last_write', { id: 7, dry_run: false });
    expect(out.isError).toBe(false);
    expect(store[7]).toEqual({ Exposure2012: 0, Shadows2012: 10, Vibrance: 40 });
  });

  it('takes back every command of one tool call as one step, settings and masks', async () => {
    const fake = await startFake();
    const original = row(10002);
    const store: Store = { 10002: { Contrast2012: 0 } };
    const { log, masks } = serveAll(fake, store, [row(10002)]);
    const { client, lr, undo } = await connectParts(fake.home, { undo: true });
    const smaller = original.maskTable.slice(0, 2);
    await undo.inToolCall('edit_photo', async () => {
      await lr.request('apply_settings', { items: [{ id: 10002, settings: { Contrast2012: 15 } }], historyName: 'Claude – Contrast +15' });
      await lr.request('mask_write', { items: [{ id: 10002, masks: smaller, expect: structureOf(original.maskTable) }], historyName: 'Claude – masks' });
    });
    const dry = await callTool(client, 'undo_last_write', { id: 10002 });
    expect(dry.text).toContain('Step 1 (newest): edit_photo — “Claude – Contrast +15”, “Claude – masks”');
    expect(dry.structured).toMatchObject({ steps: [{ tool: 'edit_photo', commands: ['apply_settings', 'mask_write'] }] });
    const out = await callTool(client, 'undo_last_write', { id: 10002, dry_run: false });
    expect(out.isError).toBe(false);
    expect(store[10002]).toEqual({ Contrast2012: 0 });
    expect(masks.state.get(10002)?.maskTable).toEqual(original.maskTable);
    expect(log.history[log.history.length - 1]).toBe('Claude – undo edit_photo (masks)');
    expect((masks.writes[masks.writes.length - 1] as { historyName: string }).historyName).toBe('Claude – undo edit_photo (masks)');
  });

  it('stops at what it cannot take back: Denoise, a write that did not report, more steps than recorded', async () => {
    const fake = await startFake();
    const store: Store = { 7: { Exposure2012: 0 }, 8: { Exposure2012: 0 }, 9: { Exposure2012: 0 } };
    const { log } = serveAll(fake, store);
    fake.handlers.denoise = () => ({ action: 'applied' });
    const { client, lr } = await connectParts(fake.home, { undo: true });

    await callTool(client, 'set_develop_settings', { ids: [7, 8, 9], set: { exposure: 0.3 } });
    await callTool(client, 'set_develop_settings', { ids: [7], set: { exposure: 0.6 } });
    const written = log.history.length;
    const tooMany = await callTool(client, 'undo_last_write', { id: 7, steps: 3, dry_run: false });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.text).toContain('Only 2 step(s) can be undone on #7');
    expect(tooMany.text).toContain('steps: 2');
    const shown = await callTool(client, 'undo_last_write', { id: 7, steps: 3 });
    expect(shown.isError).toBe(false);
    expect(shown.text).toContain('Only 2 of the 3 step(s) asked for can be undone.');

    await lr.request('denoise', { id: 8, amount: 50 });
    const denoised = await callTool(client, 'undo_last_write', { id: 8, dry_run: false });
    expect(denoised.isError).toBe(true);
    expect(denoised.text).toContain('Nothing to undo on #8: the write before that is AI Denoise');

    const reply = fake.handlers.apply_settings;
    fake.handlers.apply_settings = () => ({ error: { code: 'PLUGIN_TIMEOUT', message: 'The Lightroom plugin is not responding.' } });
    const late = await callTool(client, 'set_develop_settings', { ids: [9], set: { exposure: 0.9 } });
    expect(late.isError).toBe(true);
    fake.handlers.apply_settings = reply as never;
    const unknown = await callTool(client, 'undo_last_write', { id: 9 });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain('a write that did not report back');
    expect(log.history).toHaveLength(written);
    expect(store[7]).toEqual({ Exposure2012: 0.6 });
  });

  it('refuses to write back a value the plugin cut when reading it', async () => {
    const fake = await startFake();
    const store: Store = { 7: { FilterList: { Filters: [{ Deep: '(nested table)' }] } } };
    const { log } = serveAll(fake, store);
    const { client, lr } = await connectParts(fake.home, { undo: true });
    await lr.request('apply_settings', { items: [{ id: 7, settings: { FilterList: [] } }], historyName: 'Claude – test' });
    const out = await callTool(client, 'undo_last_write', { id: 7, dry_run: false });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('too deeply nested');
    expect(log.history).toEqual(['Claude – test']);
  });

  it('says so when the record is off, refuses unknown arguments and photos that are not in the catalog', async () => {
    const fake = await startFake();
    serveAll(fake, { 7: { Exposure2012: 0 } });
    const off = await connectMcp(fake.home);
    await callTool(off, 'set_develop_settings', { ids: [7], set: { exposure: 0.3 } });
    const none = await callTool(off, 'undo_last_write', { id: 7 });
    expect(none.isError).toBe(true);
    expect(none.text).toContain('turned off on this server (CLB_UNDO=0)');
    expect(fake.names().filter((n) => n === 'get_develop_settings')).toHaveLength(0);

    const fake2 = await startFake();
    serveAll(fake2, { 7: { Exposure2012: 0 } });
    const on = await connectMcp(fake2.home, { undo: true });
    const wrong = await on.callTool({ name: 'undo_last_write', arguments: { id: 7, step: 2 } });
    expect(wrong.isError).toBe(true);
    expect(JSON.stringify(wrong.content)).toContain('step');
    const six = await on.callTool({ name: 'undo_last_write', arguments: { id: 7, steps: 6 } });
    expect(six.isError).toBe(true);
    const missing = await callTool(on, 'undo_last_write', { id: 99 });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('[NOT_FOUND]');
    expect(ROW(7).id).toBe(7);
  });
});
