/**
 * ps_open, ps_list_layers, ps_get_preview, ps_save, ps_close, ps_set_layer, ps_delete_layer against the fake Photoshop:
 * the rules (bridge folder only, Claude's documents and layers only) are enforced by the server.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { editFilesPath, isEditFile, recordEditFiles } from '../src/files/edit-files.js';
import { isInside } from '../src/tools/ps-documents.js';
import { FakePhotoshop } from './fake-photoshop.js';
import { callTool, connectMcp, onCleanup } from './helpers.js';

const exportsDir = mkdtempSync(join(tmpdir(), 'clb-ps-exports-'));
const testDir = join(exportsDir, 'Claude P9 tests');
const psdPath = join(testDir, 'DSC01234.psd');
const previousExportDir = process.env.CLB_EXPORT_DIR;

beforeAll(() => {
  process.env.CLB_EXPORT_DIR = exportsDir;
  mkdirSync(testDir, { recursive: true });
  writeFileSync(psdPath, 'fake psd');
});

afterAll(() => {
  if (previousExportDir === undefined) delete process.env.CLB_EXPORT_DIR;
  else process.env.CLB_EXPORT_DIR = previousExportDir;
});

interface FakeDoc {
  document: Record<string, unknown>;
  layers: Array<Record<string, unknown>>;
}

/** A fake Photoshop with two documents: 3 (bridge file, Claude group) and 9 (the user's own file). */
async function setup(): Promise<{ photoshop: FakePhotoshop; client: Awaited<ReturnType<typeof connectMcp>>; calls: Array<[string, Record<string, unknown>]>; docs: Map<number, FakeDoc>; home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'clb-psdoc-'));
  const photoshop = new FakePhotoshop(home);
  photoshop.start();
  onCleanup(() => photoshop.stop());
  const calls: Array<[string, Record<string, unknown>]> = [];
  const docs = new Map<number, FakeDoc>([
    [
      3,
      {
        document: { id: 3, name: 'DSC01234.psd', path: psdPath, width: 7008, height: 4672, bitsPerChannel: 'bitDepth16', saved: true, claimed: false },
        layers: [
          { id: 20, name: 'Claude', kind: 'group', depth: 0, parentID: null, visible: true, opacity: 100, blendMode: 'passThrough', claude: true },
          { id: 21, name: 'Claude – dodge and burn', kind: 'pixel', depth: 1, parentID: 20, visible: true, opacity: 60, blendMode: 'softLight', claude: true },
          { id: 2, name: 'User retouch', kind: 'pixel', depth: 0, parentID: null, visible: true, opacity: 100, blendMode: 'normal', claude: false },
          { id: 1, name: 'Background', kind: 'pixel', depth: 0, parentID: null, visible: true, opacity: 100, blendMode: 'normal', isBackground: true, claude: false }
        ]
      }
    ],
    [
      9,
      {
        document: { id: 9, name: 'Poster.psd', path: 'D:\\Work\\Poster.psd', width: 3000, height: 2000, saved: false, claimed: false },
        layers: [{ id: 1, name: 'Background', kind: 'pixel', depth: 0, parentID: null, isBackground: true, claude: false }]
      }
    ]
  ]);
  const doc = (payload: Record<string, unknown>): FakeDoc => {
    const found = docs.get(payload.documentID as number);
    if (!found) return { error: { code: 'NOT_FOUND', message: 'no such document' } } as unknown as FakeDoc;
    return found;
  };
  const record = (name: string) => (payload: Record<string, unknown>) => {
    calls.push([name, payload]);
    return doc(payload);
  };
  photoshop.handlers.doc_info = (payload) => doc(payload.documentID === undefined ? { documentID: 3 } : payload);
  photoshop.handlers.open = (payload) => {
    calls.push(['open', payload]);
    return { ...docs.get(3), alreadyOpen: false };
  };
  photoshop.handlers.adopt = (payload) => {
    calls.push(['adopt', payload]);
    const found = doc(payload);
    found.document.claimed = true;
    return found;
  };
  photoshop.handlers.save = record('save');
  photoshop.handlers.close = record('close');
  photoshop.handlers.set_layer = record('set_layer');
  photoshop.handlers.delete_layer = record('delete_layer');
  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#808080' } }).jpeg().toBuffer();
  photoshop.handlers.preview = (payload) => {
    calls.push(['preview', payload]);
    return { documentID: 3, width: 64, height: 48, before: payload.before === true, jpegBase64: jpeg.toString('base64'), ms: 9 };
  };
  const client = await connectMcp(home, { psAttachTimeoutMs: 3000 });
  return { photoshop, client, calls, docs, home };
}

describe('bridge folder', () => {
  it('tells paths inside the folder from the folder itself and its neighbours', () => {
    expect(isInside('C:\\Pictures\\Claude Exports\\Set\\a.psd', 'C:\\Pictures\\Claude Exports')).toBe(true);
    expect(isInside('c:\\pictures\\claude exports\\a.psd', 'C:\\Pictures\\Claude Exports\\')).toBe(true);
    expect(isInside('C:\\Pictures\\Claude Exports Other\\a.psd', 'C:\\Pictures\\Claude Exports')).toBe(false);
    expect(isInside('C:\\Pictures\\Claude Exports\\..\\a.psd', 'C:\\Pictures\\Claude Exports')).toBe(false);
  });
});

describe('ps_open', () => {
  it('opens a PSD from the bridge folder and lists its layers, Claude\'s marked', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_open', { path: psdPath });
    expect(result.isError).toBe(false);
    expect(calls).toContainEqual(['open', { path: psdPath }]);
    expect(result.text).toContain('Opened in Photoshop.');
    expect(result.text).toContain('- layer 20: Claude (Claude\'s, group)');
    expect(result.text).toContain('  - layer 21: Claude – dodge and burn (Claude\'s, 60 %, softLight)');
    expect(result.text).toContain('- layer 1: Background (background)');
  });

  it('refuses a file outside the bridge folder, a raw file and a missing file', async () => {
    const { client, calls } = await setup();
    const outside = await callTool(client, 'ps_open', { path: 'D:\\Photos\\Travel\\DSC01234.psd' });
    expect(outside.isError).toBe(true);
    expect(outside.text).toContain('[NOT_ALLOWED]');
    const raw = await callTool(client, 'ps_open', { path: join(testDir, 'DSC01234.ARW') });
    expect(raw.text).toContain('[INVALID_PARAMS]');
    const missing = await callTool(client, 'ps_open', { path: join(testDir, 'nothing.psd') });
    expect(missing.text).toContain('[FILE_MISSING]');
    expect(calls.filter(([name]) => name === 'open')).toEqual([]);
  });

  it('takes a document the user named with doc, and needs exactly one of path and doc', async () => {
    const { client, calls } = await setup();
    const adopted = await callTool(client, 'ps_open', { doc: 9 });
    expect(adopted.isError).toBe(false);
    expect(calls).toContainEqual(['adopt', { documentID: 9 }]);
    expect(adopted.text).toContain("Working on the user's document 9");
    const both = await callTool(client, 'ps_open', { doc: 9, path: psdPath });
    expect(both.isError).toBe(true);
  });
});

describe('masters beside the originals (export_photos next_to_original)', () => {
  it('opens, changes and saves in place a PSD the bridge wrote beside a raw, and no other file of that folder', async () => {
    const { client, calls, docs, home } = await setup();
    const photos = mkdtempSync(join(tmpdir(), 'clb-ps-photos-'));
    const master = join(photos, 'DSC02005-Edit.psd');
    const theirs = join(photos, 'DSC02005 retouch.psd');
    const jpeg = join(photos, 'DSC02005-Edit.jpg');
    for (const path of [master, theirs, jpeg]) writeFileSync(path, 'fake');
    // Nothing recorded yet: the folder of a raw is closed to Photoshop.
    expect((await callTool(client, 'ps_open', { path: master })).text).toContain('[NOT_ALLOWED]');
    // Only PSD and TIFF files are recorded; a second record of the same file adds nothing.
    expect(await recordEditFiles(home, [master, jpeg])).toBe(1);
    expect(await recordEditFiles(home, [master.toUpperCase()])).toBe(0);
    expect(JSON.parse(readFileSync(editFilesPath(home), 'utf8'))).toEqual({ files: [master] });
    expect(isEditFile(home, master)).toBe(true);
    expect(isEditFile(home, jpeg)).toBe(false);

    const opened = await callTool(client, 'ps_open', { path: master });
    expect(opened.isError).toBe(false);
    expect(calls).toContainEqual(['open', { path: master }]);
    expect((await callTool(client, 'ps_open', { path: theirs })).text).toContain('[NOT_ALLOWED]');

    // The document of that file is Claude's: listed as such, saved in place, never the neighbour.
    docs.get(3)!.document.path = master;
    docs.get(9)!.document.path = theirs;
    expect((await callTool(client, 'ps_list_layers', { doc: 3 })).structured).toMatchObject({ claudes: true });
    expect((await callTool(client, 'ps_list_layers', { doc: 9 })).structured).toMatchObject({ claudes: false });
    expect((await callTool(client, 'ps_save', { doc: 3 })).isError).toBe(false);
    expect(calls).toContainEqual(['save', { documentID: 3 }]);
    expect((await callTool(client, 'ps_save', { doc: 9 })).text).toContain('was not opened by Claude');
    // A new file is still only written inside the bridge folder.
    expect((await callTool(client, 'ps_save', { doc: 3, path: join(photos, 'DSC02005 v2.psd') })).text).toContain('[NOT_ALLOWED]');
    docs.get(3)!.document.path = psdPath;
    docs.get(9)!.document.path = 'D:\\Work\\Poster.psd';
  });
});

describe('ps_save and ps_close', () => {
  it('saves a bridge file in place, and as a new PSD inside the bridge folder (folder created)', async () => {
    const { client, calls } = await setup();
    const inPlace = await callTool(client, 'ps_save', { doc: 3 });
    expect(inPlace.isError).toBe(false);
    expect(calls).toContainEqual(['save', { documentID: 3 }]);
    const target = join(exportsDir, 'Set 2', 'DSC01234 v2.psb');
    const saveAs = await callTool(client, 'ps_save', { doc: 3, path: target });
    expect(saveAs.isError).toBe(false);
    expect(calls).toContainEqual(['save', { documentID: 3, path: target, format: 'psb' }]);
  });

  it('never saves the user\'s file, over an existing file, or outside the folder', async () => {
    const { client, calls } = await setup();
    const notClaudes = await callTool(client, 'ps_save', { doc: 9 });
    expect(notClaudes.text).toContain('was not opened by Claude');
    await callTool(client, 'ps_open', { doc: 9 });
    const theirs = await callTool(client, 'ps_save', { doc: 9 });
    expect(theirs.text).toContain('is not a file the bridge made');
    expect((await callTool(client, 'ps_save', { doc: 3, path: psdPath })).text).toContain('already exists');
    expect((await callTool(client, 'ps_save', { doc: 3, path: 'D:\\Work\\x.psd' })).text).toContain('[NOT_ALLOWED]');
    expect((await callTool(client, 'ps_save', { doc: 3, path: join(testDir, 'x.jpg') })).text).toContain('[INVALID_PARAMS]');
    expect(calls.filter(([name]) => name === 'save')).toEqual([]);
  });

  it('closes only Claude\'s documents, and unsaved ones only with discard', async () => {
    const { client, calls, docs } = await setup();
    expect((await callTool(client, 'ps_close', { doc: 9 })).text).toContain('[NOT_ALLOWED]');
    await callTool(client, 'ps_open', { doc: 9 });
    expect((await callTool(client, 'ps_close', { doc: 9 })).text).toContain('unsaved changes');
    const discarded = await callTool(client, 'ps_close', { doc: 9, discard: true });
    expect(discarded.text).toContain('(unsaved changes discarded)');
    (docs.get(3) as FakeDoc).document.saved = true;
    expect((await callTool(client, 'ps_close', { doc: 3 })).isError).toBe(false);
    expect(calls.filter(([name]) => name === 'close').map(([, p]) => p.documentID)).toEqual([9, 3]);
  });
});

describe('ps_set_layer and ps_delete_layer', () => {
  it("changes Claude's layers, adding the Claude – prefix to a new name", async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_set_layer', { doc: 3, layer: 21, opacity: 40, blend: 'soft light', name: 'dodge v2' });
    expect(result.isError).toBe(false);
    expect(calls).toContainEqual(['set_layer', { documentID: 3, layerID: 21, opacity: 40, blendMode: 'soft light', name: 'Claude – dodge v2' }]);
    const group = await callTool(client, 'ps_set_layer', { doc: 3, layer: 20, visible: false });
    expect(group.isError).toBe(false);
    expect((await callTool(client, 'ps_set_layer', { doc: 3, layer: 20, name: 'Mine' })).text).toContain('keeps its name');
    expect((await callTool(client, 'ps_set_layer', { doc: 3, layer: 21 })).text).toContain('Nothing to change');
  });

  it("refuses the user's layers and the background", async () => {
    const { client, calls } = await setup();
    expect((await callTool(client, 'ps_set_layer', { doc: 3, layer: 2, opacity: 50 })).text).toContain("is not one of Claude's layers");
    expect((await callTool(client, 'ps_delete_layer', { doc: 3, layer: 1 })).text).toContain('[NOT_ALLOWED]');
    expect((await callTool(client, 'ps_delete_layer', { doc: 3, layer: 99 })).text).toContain('[NOT_FOUND]');
    expect(calls.filter(([name]) => name === 'set_layer' || name === 'delete_layer')).toEqual([]);
    const deleted = await callTool(client, 'ps_delete_layer', { doc: 3, layer: 21 });
    expect(deleted.isError).toBe(false);
    expect(calls).toContainEqual(['delete_layer', { documentID: 3, layerID: 21 }]);
  });
});

describe('ps_list_layers and ps_get_preview', () => {
  it('lists the layers of any document, read only', async () => {
    const { client } = await setup();
    const { tools } = await client.listTools();
    for (const name of ['ps_list_layers', 'ps_get_preview']) expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint).toBe(true);
    const theirs = await callTool(client, 'ps_list_layers', { doc: 9 });
    expect(theirs.text).toContain('Not opened by Claude: read only.');
    expect(theirs.structured).toMatchObject({ claudes: false });
  });

  it('returns the render, the before render and stats', async () => {
    const { client, calls } = await setup();
    const result = await callTool(client, 'ps_get_preview', { doc: 3, before: true, stats: true, size: 800 });
    expect(result.isError).toBe(false);
    expect(result.images).toHaveLength(1);
    expect(calls).toContainEqual(['preview', { documentID: 3, size: 800, before: true }]);
    expect(result.text).toContain('without the "Claude" group (before)');
    expect(result.structured).toMatchObject({ documentID: 3, before: true });
    expect((result.structured as Record<string, unknown>).stats).toBeDefined();
  });
});
