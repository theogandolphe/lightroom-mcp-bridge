import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LrError } from '../src/lr/errors.js';
import { ADDABLE_EXTENSIONS, checkAddable, listAddable } from '../src/tools/import.js';
import { callTool, connectMcp, startFake } from './helpers.js';

/** A stand-in for Pictures/Claude Exports, with one export folder and a folder beside it. */
const base = mkdtempSync(join(tmpdir(), 'clb-import-'));
const root = join(base, 'Claude Exports');
const outside = join(base, 'Elsewhere');
const tif = join(root, 'Album - print', 'DSC05 - Final.tif');
const jpg = join(root, 'Album - print', 'DSC06.jpg');
const stray = join(outside, 'DSC07.tif');
const raw = join(root, 'Album - print', 'DSC05.arw');

beforeAll(() => {
  mkdirSync(join(root, 'Album - print'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(join(outside, 'Day 2'), { recursive: true });
  for (const file of [tif, jpg, stray, raw, join(outside, 'clip.mp4'), join(outside, 'notes.txt'), join(outside, 'Day 2', 'DSC10.ARW')]) writeFileSync(file, 'x');
});

describe('add_to_catalog', () => {
  it('takes photos anywhere on disk (rendered and raw), by full path, and lists a folder', () => {
    expect(checkAddable(tif).toLowerCase()).toContain('dsc05 - final.tif');
    expect(checkAddable(stray).toLowerCase()).toContain('dsc07.tif');
    expect(checkAddable(raw).toLowerCase()).toContain('dsc05.arw');
    // ".." is resolved before Lightroom sees the path.
    expect(checkAddable(join(root, '..', 'Elsewhere', 'DSC07.tif')).toLowerCase()).not.toContain('..');
    const refused = (check: () => unknown): string => {
      try {
        check();
        return '';
      } catch (error) {
        expect(error).toBeInstanceOf(LrError);
        return (error as Error).message;
      }
    };
    expect(refused(() => checkAddable(join('Album - print', 'DSC06.jpg')))).toContain('not a full path');
    expect(refused(() => checkAddable(join(outside, 'clip.mp4')))).toContain('not a file this tool adds');
    expect(refused(() => checkAddable(join(outside, 'notes.txt')))).toContain('not a file this tool adds');
    expect(ADDABLE_EXTENSIONS).toEqual(expect.arrayContaining(['.tif', '.psd', '.jpg', '.dng', '.arw', '.cr3', '.nef']));

    expect(listAddable(outside, false).map((path) => path.toLowerCase().split(/[\\/]/).pop())).toEqual(['dsc07.tif']);
    expect(listAddable(outside, true).map((path) => path.toLowerCase().split(/[\\/]/).pop())).toEqual(['dsc10.arw', 'dsc07.tif']);
    expect(refused(() => listAddable(join(base, 'Nowhere'), false))).toContain('There is no folder');
    expect(refused(() => listAddable('Elsewhere', false))).toContain('not a full path');
  });

  it('sends the files with their stack targets and reports what Lightroom did', async () => {
    const fake = await startFake();
    fake.handlers.add_to_catalog = (payload) => {
      const files = payload.files as Array<{ path: string; stackWith?: number }>;
      if (payload.dryRun) return { toAdd: 2, added: 0, existed: 0, dryRun: true, files: files.map((f) => ({ path: f.path, stackWith: f.stackWith })) };
      return {
        toAdd: 1,
        added: 1,
        existed: 1,
        position: payload.position,
        actionName: payload.actionName,
        files: [
          { path: files[0]?.path, id: 901, fileName: 'DSC05 - Final.tif', added: true, stackWith: 5, stacked: false },
          { path: files[1]?.path, id: 640, fileName: 'DSC06.jpg', existed: true }
        ]
      };
    };
    const client = await connectMcp(fake.home);
    const args = { files: [{ path: tif, stack_with: 5 }, { path: jpg }] };
    const dry = await callTool(client, 'add_to_catalog', { ...args, dry_run: true });
    expect(dry.isError).toBe(false);
    expect(dry.text).toContain('Dry run: nothing was written. 2 file(s) would be added to the catalog.');
    expect(dry.text).toContain('would be added, to stack with #5');

    const out = await callTool(client, 'add_to_catalog', args);
    const payload = fake.received.at(-1)?.payload ?? {};
    expect(payload).toMatchObject({ position: 'above', dryRun: false, actionName: 'Claude – add 2 files to the catalog' });
    const sent = payload.files as Array<{ path: string; stackWith?: number }>;
    expect(sent).toHaveLength(2);
    expect(sent[0]?.stackWith).toBe(5);
    expect(sent[0]?.path.toLowerCase()).toContain('dsc05 - final.tif');
    expect('stackWith' in (sent[1] ?? {})).toBe(false);
    expect('root' in payload).toBe(false);
    expect(out.text).toContain('1 file(s) added to the catalog where they are (nothing moved); 1 already in it');
    expect(out.text).toContain('→ #901, not stacked with #5');
    expect(out.text).toContain('already in the catalog as #640');
    expect(out.text).toContain('Lightroom stacks photos of the same folder only');
    expect(out.text).toContain('remove_from_catalog (the files stay on disk)');
    expect(out.structured).toMatchObject({ added: [{ id: 901, stacked: false }], existed: [{ id: 640 }], failed: [] });
  });

  it('says when a file was stacked, and refuses bad calls before Lightroom', async () => {
    const fake = await startFake();
    fake.handlers.add_to_catalog = (payload) => {
      const files = payload.files as Array<{ path: string; stackWith?: number }>;
      return {
        added: 1,
        existed: 0,
        position: payload.position,
        actionName: payload.actionName,
        files: [{ path: files[0]?.path, id: 902, added: true, stackWith: 901, stacked: true, stackPosition: 2 }]
      };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'add_to_catalog', { files: [{ path: jpg, stack_with: 901 }], position: 'below' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ position: 'below' });
    expect(out.text).toContain('→ #902, stacked with #901');
    expect(out.text).not.toContain('could not be stacked');

    const sent = fake.names().length;
    expect((await callTool(client, 'add_to_catalog', { files: [{ path: join(outside, 'clip.mp4') }] })).text).toContain('not a file this tool adds');
    expect((await callTool(client, 'add_to_catalog', { files: [{ path: tif }], folder: outside })).text).toContain('either "files"');
    expect((await callTool(client, 'add_to_catalog', {})).text).toContain('either "files"');
    expect((await callTool(client, 'add_to_catalog', { files: [{ path: tif }], recursive: true })).text).toContain('"recursive" goes with "folder"');
    expect((await callTool(client, 'add_to_catalog', { folder: join(base, 'Nowhere') })).text).toContain('There is no folder');
    expect((await callTool(client, 'add_to_catalog', { files: [{ path: tif }, { path: tif }] })).text).toContain('listed twice');
    expect((await callTool(client, 'add_to_catalog', { files: [] })).isError).toBe(true);
    expect((await callTool(client, 'add_to_catalog', { files: [{ path: tif }], move: true })).text).toContain('move');
    expect((await callTool(client, 'add_to_catalog', { files: Array.from({ length: 51 }, (_, i) => ({ path: join(root, `f${i}.jpg`) })) })).isError).toBe(true);
    expect(fake.names().length).toBe(sent);
  });

  it('adds every photo of a folder, in groups of 50', async () => {
    const big = join(base, 'Shoot');
    mkdirSync(big, { recursive: true });
    for (let i = 0; i < 60; i += 1) writeFileSync(join(big, `DSC${String(i).padStart(3, '0')}.ARW`), 'x');
    const fake = await startFake();
    fake.handlers.add_to_catalog = (payload) => {
      const files = payload.files as Array<{ path: string }>;
      return { added: files.length, existed: 0, actionName: payload.actionName, files: files.map((f, i) => ({ path: f.path, id: 2000 + i, added: true })) };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'add_to_catalog', { folder: big });
    const calls = fake.received.filter((call) => call.name === 'add_to_catalog');
    expect(calls.map((call) => (call.payload.files as unknown[]).length)).toEqual([50, 10]);
    expect(calls[1]?.payload).toMatchObject({ actionName: 'Claude – add 10 files to the catalog' });
    expect(out.text).toContain('60 file(s) added to the catalog where they are (nothing moved)');
    expect(out.text).toContain('(2 steps in Edit > Undo)');

    const empty = await callTool(client, 'add_to_catalog', { folder: join(root) });
    expect(empty.text).toContain('No photo in');
    expect(empty.text).toContain('"recursive": true');
  });
});

describe('remove_from_catalog', () => {
  const copy = { id: 801, fileName: 'DSC01.ARW', copyName: 'Test', path: 'D:\\Photos\\DSC01.ARW', virtualCopy: true, master: 800, fileExists: true };
  const master = { id: 800, fileName: 'DSC01.ARW', path: 'D:\\Photos\\DSC01.ARW', copies: [801, 802], fileExists: true };

  it('is a dry run unless told otherwise, and says what goes with an original', async () => {
    const fake = await startFake();
    fake.handlers.remove_from_catalog = (payload) => {
      const ids = payload.ids as number[];
      const photos = ids.map((id) => (id === 800 ? master : copy));
      if (payload.dryRun !== false) return { dryRun: true, removed: 0, masters: photos.filter((p) => !('virtualCopy' in p)).length, photos };
      return { removed: photos.length, masters: 0, ms: 420, photos: photos.map((p) => ({ ...p, removed: true, fileKept: true })) };
    };
    const client = await connectMcp(fake.home);

    const dry = await callTool(client, 'remove_from_catalog', { ids: [801] });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [801], dryRun: true });
    expect(dry.text).toContain('Dry run: nothing was removed. 1 photo(s) would leave the catalog; no file on disk would be deleted.');
    expect(dry.text).toContain('#801 DSC01.ARW (Test) — virtual copy of #800');
    expect(dry.text).toContain('Call again with "dry_run": false to remove.');

    const out = await callTool(client, 'remove_from_catalog', { ids: [801], dry_run: false });
    expect(fake.received.at(-1)?.payload).toMatchObject({ ids: [801], dryRun: false, masters: false });
    expect(out.text).toContain('1 photo(s) removed from the catalog. No file was deleted: every file is still on disk.');
    expect(out.structured).toMatchObject({ removed: [{ id: 801, virtualCopy: true, fileKept: true }], notRemoved: [] });

    const withMaster = await callTool(client, 'remove_from_catalog', { ids: [800, 801] });
    expect(withMaster.text).toContain('#800 DSC01.ARW — original, with its 2 virtual copies (#801, #802)');
    expect(withMaster.text).toContain('"masters": true');

    // An original is never removed without "masters": the plugin is only asked to describe the photos.
    const sent = fake.received.length;
    const refused = await callTool(client, 'remove_from_catalog', { ids: [800], dry_run: false });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('#800 DSC01.ARW is an original');
    expect(refused.text).toContain('Nothing was removed');
    expect(fake.received.slice(sent).map((call) => call.payload.dryRun)).toEqual([true]);

    const allowed = await callTool(client, 'remove_from_catalog', { ids: [800], dry_run: false, masters: true });
    expect(fake.received.at(-1)?.payload).toMatchObject({ dryRun: false, masters: true });
    expect(allowed.text).toContain('1 photo(s) removed from the catalog');
  });

  it('reports a photo Lightroom kept and a file that went missing, and refuses bad calls', async () => {
    const fake = await startFake();
    fake.handlers.remove_from_catalog = (payload) => {
      if (payload.dryRun !== false) return { dryRun: true, removed: 0, masters: 0, photos: [copy, { ...copy, id: 803 }] };
      return {
        removed: 1,
        masters: 0,
        photos: [
          { ...copy, removed: true, fileKept: false },
          { ...copy, id: 803, removed: false, error: 'Still in the catalog: Lightroom may be waiting for an answer in a dialog.' }
        ]
      };
    };
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'remove_from_catalog', { ids: [801, 803], dry_run: false });
    expect(out.text).toContain('1 photo(s) removed from the catalog. No file was deleted: see below.');
    expect(out.text).toContain('not removed: Still in the catalog');
    expect(out.text).toContain('Warning: 1 file(s) were on disk before and are not found now');
    expect(out.structured).toMatchObject({ notRemoved: [{ id: 803 }] });

    const sent = fake.names().length;
    expect((await callTool(client, 'remove_from_catalog', { ids: [801, 801] })).text).toContain('listed twice');
    expect((await callTool(client, 'remove_from_catalog', { ids: [] })).isError).toBe(true);
    expect((await callTool(client, 'remove_from_catalog', { ids: [801], delete_files: true })).text).toContain('delete_files');
    expect((await callTool(client, 'remove_from_catalog', { ids: Array.from({ length: 51 }, (_, i) => i + 1) })).isError).toBe(true);
    expect(fake.names().length).toBe(sent);
  });
});
