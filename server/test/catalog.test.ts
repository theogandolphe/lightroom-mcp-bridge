import { describe, expect, it } from 'vitest';
import { photoInfoText, photoLine } from '../src/tools/catalog.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const ROWS = [
  { id: 101, fileName: 'DSC0101.ARW', rating: 4, flag: 'pick', label: 'red', captureTime: '2026-06-14T18:32:10', format: 'RAW' },
  { id: 102, fileName: 'DSC0101.ARW', rating: 0, captureTime: '2026-06-14T18:32:10', virtualCopy: true, copyName: 'Warm v3' }
];

describe('photo text', () => {
  it('formats a row on one line', () => {
    expect(photoLine(ROWS[0]!)).toBe('#101  DSC0101.ARW  ★★★★  pick  red  2026-06-14 18:32');
    expect(photoLine(ROWS[1]!)).toBe('#102  DSC0101.ARW  -  2026-06-14 18:32  virtual copy "Warm v3"');
  });

  it('formats photo details and flags an offline original', () => {
    const text = photoInfoText({
      ...ROWS[1]!,
      camera: 'ILCE-7M4',
      lens: 'FE 24-70mm F2.8 GM II',
      exposure: '1/2000 sec at f/4.0',
      iso: 'ISO 200',
      dimensions: { width: 7008, height: 4672 },
      croppedDimensions: { width: 5000, height: 4000 },
      cropped: true,
      masterId: 101,
      edited: true,
      keywords: ['kite', 'Travel'],
      online: false
    });
    expect(text).toContain('Camera: ILCE-7M4, FE 24-70mm F2.8 GM II');
    expect(text).toContain('Size: 7008 × 4672, cropped to 5000 × 4000');
    expect(text).toContain('Develop: edited');
    expect(text).toContain('Virtual copy of: #101');
    expect(text).toContain('Keywords: kite, Travel');
    expect(text).toContain('OFFLINE');
  });
});

describe('catalog tools', () => {
  it('exposes the reading tools as read-only and select_photos as a non-destructive action', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of ['list_collections', 'list_folders', 'list_photos', 'get_photo_info']) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    }
    expect(byName.get('select_photos')?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get('select_photos')?.annotations?.destructiveHint).toBe(false);
  });

  it('list_collections shows the tree with ids and counts', async () => {
    const fake = await startFake();
    fake.handlers.list_collections = () => ({
      collections: [
        { id: 1, name: 'Travel 2026', kind: 'set', path: 'Travel 2026' },
        { id: 2, name: 'Best of', kind: 'collection', path: 'Travel 2026/Best of', count: 42 },
        { id: 3, name: '5 stars', kind: 'smart', path: '5 stars', count: 7 }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_collections');
    expect(out.isError).toBe(false);
    expect(out.text).toContain('Travel 2026  — set, id 1');
    expect(out.text).toContain('  Best of  (42)  — collection, id 2');
    expect(out.text).toContain('5 stars  (7)  — smart collection, id 3');
    expect(fake.received.at(-1)?.payload).toEqual({ counts: true });
  });

  it('list_folders indents subfolders', async () => {
    const fake = await startFake();
    fake.handlers.list_folders = () => ({
      folders: [
        { path: 'D:\\Photos\\2026', name: '2026', depth: 0, count: 0 },
        { path: 'D:\\Photos\\2026\\Travel', name: 'Travel', depth: 1, count: 812 }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_folders');
    expect(out.text).toContain('D:\\Photos\\2026  (0)');
    expect(out.text).toContain('  Travel  (812)');
  });

  it('list_photos forwards filters and paging, and tells how to get the next page', async () => {
    const fake = await startFake();
    fake.handlers.list_photos = (payload) => ({
      source: { kind: 'collection', id: 2, name: 'Best of' },
      sourceTotal: 42,
      total: 12,
      offset: payload.offset,
      limit: payload.limit,
      photos: ROWS
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_photos', { source: 'collection', collectionId: 2, minRating: 3, edited: true, limit: 2 });
    expect(fake.received.at(-1)?.payload).toMatchObject({
      source: 'collection',
      collectionId: 2,
      minRating: 3,
      edited: true,
      sort: 'captureTime',
      ascending: true,
      offset: 0,
      limit: 2
    });
    expect(out.text).toContain('12 photo(s) matching the filters (out of 42) in collection "Best of" — showing 1–2:');
    expect(out.text).toContain('#101  DSC0101.ARW');
    expect(out.text).toContain('More: call again with offset 2.');
    expect(out.structured).toMatchObject({ total: 12 });
  });

  it('list_photos explains an empty selection', async () => {
    const fake = await startFake();
    fake.handlers.list_photos = () => ({ source: { kind: 'selection' }, sourceTotal: 0, total: 0, offset: 0, limit: 50, photos: [] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_photos');
    expect(out.text).toBe('No photo is selected in Lightroom.');
  });

  it('list_photos refuses a collection source without an id, before calling Lightroom', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'list_photos', { source: 'collection' });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('INVALID_PARAMS');
    expect(fake.names()).not.toContain('list_photos');
  });

  it('get_photo_info passes plugin errors through with their code', async () => {
    const fake = await startFake();
    fake.handlers.get_photo_info = () => ({ error: { code: 'NOT_FOUND', message: 'Photo not found in the open catalog: 999.' } });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_photo_info', { ids: [999] });
    expect(out.isError).toBe(true);
    expect(out.text).toBe('Photo not found in the open catalog: 999. [NOT_FOUND]');
  });

  it('get_photo_info reports an unexpected response as a protocol error', async () => {
    const fake = await startFake();
    fake.handlers.get_photo_info = () => ({ photos: [{ fileName: 'no id' }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'get_photo_info', { ids: [1] });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('[PROTOCOL]');
  });

  it('select_photos reports the active photo, a source change and photos left out', async () => {
    const fake = await startFake();
    fake.handlers.select_photos = (payload) => ({
      selected: 1,
      requested: (payload.ids as unknown[]).length,
      activePhoto: ROWS[0],
      sourceChanged: true
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'select_photos', { ids: [101, 102] });
    expect(out.text).toContain('1 photo(s) selected in Lightroom.');
    expect(out.text).toContain('Active photo: #101  DSC0101.ARW');
    expect(out.text).toContain("switched to the photo's folder");
    expect(out.text).toContain('1 requested photo(s) could not be selected');
  });
});
