import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isEditFile } from '../src/files/edit-files.js';
import { defaultExportParent } from '../src/tools/export.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const PARENT = process.platform === 'win32' ? 'D:\\Exports' : '/exports';

describe('export_photos', () => {
  it('sends the export to a new folder and reports each file', async () => {
    const fake = await startFake();
    fake.handlers.export_photos = (payload) => ({
      dir: payload.dir,
      created: true,
      format: payload.format,
      seconds: 7,
      files: [
        { id: 5, fileName: 'DSC05.ARW', virtualCopy: true, copyName: 'Claude – Polished', path: join(payload.dir as string, 'DSC05.jpg'), bytes: 3_145_728 },
        { id: 6, fileName: 'DSC06.ARW', error: 'Its AI masks are out of date: call update_ai_masks, then export it again (to another new folder).' }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'export_photos', { ids: [5, 6], folder: 'Selects - web', parent: PARENT, long_edge: 2560 });
    expect(out.isError).toBe(false);
    const dir = join(PARENT, 'Selects - web');
    expect(fake.received.at(-1)?.payload).toEqual({
      ids: [5, 6],
      dir,
      format: 'JPEG',
      quality: 0.92,
      colorSpace: 'sRGB',
      metadata: 'all',
      removeLocation: false,
      longEdge: 2560,
      sharpen: 'screen'
    });
    expect(out.text).toContain(`1 photo(s) exported as JPEG file(s) to the new folder ${dir} in 7 s (3.0 MB).`);
    expect(out.text).toContain(`#5  DSC05.ARW  virtual copy "Claude – Polished" → ${join(dir, 'DSC05.jpg')} (3.0 MB)`);
    expect(out.text).toContain('#6  DSC06.ARW — not exported: Its AI masks are out of date');
    expect(out.text).toContain('"Export" step');
    expect(out.structured).toMatchObject({ dir, running: false, exported: [{ id: 5 }], failed: [{ id: 6 }] });

    // Full size, TIFF, no sharpening, copyright only: the size and sharpening keys are left out.
    await callTool(client, 'export_photos', { ids: [5], folder: 'print', parent: PARENT, format: 'tiff', sharpen: 'none', metadata: 'copyright', remove_location: true, color_space: 'AdobeRGB' });
    expect(fake.received.at(-1)?.payload).toEqual({
      ids: [5],
      dir: join(PARENT, 'print'),
      format: 'TIFF',
      bitDepth: 16,
      quality: 0.92,
      colorSpace: 'AdobeRGB',
      metadata: 'copyrightOnly',
      removeLocation: true
    });
  });

  it('refuses folder names that are paths, relative parents and unknown arguments; uses Pictures\\Claude Exports by default', async () => {
    const fake = await startFake();
    fake.handlers.export_photos = (payload) => ({ dir: payload.dir, created: false, files: [{ id: 5, fileName: 'DSC05.ARW', error: 'The original file is offline: not exported.' }] });
    const client = await connectMcp(fake.home);
    const before = fake.received.length;
    for (const folder of ['..', 'a\\b', 'a/b', 'C:', 'name.', 'what?']) {
      const out = await callTool(client, 'export_photos', { ids: [5], folder, parent: PARENT });
      expect(out.isError, folder).toBe(true);
    }
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'x', parent: 'relative\\folder' })).text).toContain('must be a full path');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'x', parent: PARENT, overwrite: true })).isError).toBe(true);
    expect(fake.received.filter((m) => m.name === 'export_photos')).toHaveLength(0);
    expect(fake.received.length).toBe(before);

    const out = await callTool(client, 'export_photos', { ids: [5], folder: 'x' });
    expect(fake.received.at(-1)?.payload.dir).toBe(join(defaultExportParent(), 'x'));
    expect(defaultExportParent()).toMatch(/Claude Exports$/);
    expect(out.text).toContain('Nothing was exported and no folder was created.');
    expect(out.text).toContain('#5  DSC05.ARW — not exported: The original file is offline');
  });

  it('passes on the refusal of an existing folder', async () => {
    const fake = await startFake();
    fake.handlers.export_photos = (payload) => ({
      error: { code: 'INVALID_PARAMS', message: `The folder already exists: ${payload.dir as string}. Give a new folder name; an export never writes into an existing folder.` }
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'export_photos', { ids: [5], folder: 'taken', parent: PARENT });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('The folder already exists');
    // The failed job is forgotten: the next call asks Lightroom again.
    await callTool(client, 'export_photos', { ids: [5], folder: 'taken', parent: PARENT });
    expect(fake.received.filter((m) => m.name === 'export_photos')).toHaveLength(2);
  });

  it('answers "still exporting" and gives the result on the next call with the same folder', async () => {
    const fake = await startFake();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.handlers.export_photos = async (payload) => {
      await gate;
      return { dir: payload.dir, created: true, seconds: 120, files: [{ id: 5, fileName: 'DSC05.ARW', path: join(payload.dir as string, 'DSC05.jpg'), bytes: 20_000_000 }] };
    };
    const client = await connectMcp(fake.home, { longWaitMs: 80 });
    const started = await callTool(client, 'export_photos', { ids: [5], folder: 'full', parent: PARENT });
    expect(started.isError).toBe(false);
    expect(started.text).toContain('Lightroom is exporting 1 photo(s) to');
    expect(started.structured).toMatchObject({ running: true });
    const other = await callTool(client, 'export_photos', { ids: [5], folder: 'other', parent: PARENT });
    expect(other.isError).toBe(true);
    expect(other.text).toContain('one export at a time');
    release?.();
    const done = await callTool(client, 'export_photos', { ids: [5], folder: 'FULL', parent: PARENT });
    expect(done.text).toContain('1 photo(s) exported to the new folder');
    expect(fake.received.filter((m) => m.name === 'export_photos')).toHaveLength(1);
  });

  it('exports PSD, DNG and original files, and says what else Lightroom wrote', async () => {
    const fake = await startFake();
    fake.handlers.export_photos = (payload) => {
      const dir = payload.dir as string;
      const ext = { PSD: 'psd', TIFF: 'tif', DNG: 'dng', ORIGINAL: 'arw' }[payload.format as string] ?? 'jpg';
      return {
        dir,
        created: true,
        format: payload.format,
        bitDepth: payload.bitDepth,
        seconds: 2,
        files: [{ id: 5, fileName: 'DSC05.ARW', path: join(dir, `DSC05.${ext}`), bytes: 10_485_760 }],
        others: payload.format === 'ORIGINAL' ? [{ path: join(dir, 'DSC05.xmp'), bytes: 209_715 }, { path: join(dir, 'DSC05.acr'), bytes: 20_971_520 }] : {}
      };
    };
    const client = await connectMcp(fake.home);
    const psd = await callTool(client, 'export_photos', { ids: [5], folder: 'psd', parent: PARENT, format: 'psd', long_edge: 3000 });
    expect(fake.received.at(-1)?.payload).toMatchObject({ format: 'PSD', bitDepth: 16, longEdge: 3000, sharpen: 'screen' });
    expect(psd.text).toContain('1 photo(s) exported as 16-bit PSD file(s)');

    const tiff = await callTool(client, 'export_photos', { ids: [5], folder: 'tif', parent: PARENT, format: 'tiff', bit_depth: 8, tiff_compression: 'zip' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ format: 'TIFF', bitDepth: 8, tiffCompression: 'zip' });
    expect(tiff.text).toContain('8-bit TIFF');

    const dng = await callTool(client, 'export_photos', { ids: [5], folder: 'dng', parent: PARENT, format: 'dng' });
    const dngPayload = fake.received.at(-1)?.payload ?? {};
    expect(dngPayload).toMatchObject({ format: 'DNG' });
    // Nothing that only applies to a rendered file is sent.
    for (const key of ['sharpen', 'longEdge', 'bitDepth', 'limitKb', 'tiffCompression']) expect(key in dngPayload, key).toBe(false);
    expect(dng.text).toContain('A DNG keeps the raw data');

    const original = await callTool(client, 'export_photos', { ids: [5], folder: 'orig', parent: PARENT, format: 'original' });
    expect(fake.received.at(-1)?.payload).toMatchObject({ format: 'ORIGINAL' });
    expect(original.text).toContain('exported as original file(s)');
    expect(original.text).toContain('Lightroom also wrote 2 file(s) beside them (the settings of each original): DSC05.xmp (0.2 MB), DSC05.acr (20.0 MB)');
    expect(original.text).toContain('not rendered');
    expect(original.text).toContain('(30.2 MB)');
    expect(original.structured).toMatchObject({ format: 'original', others: [{ bytes: 209_715 }, { bytes: 20_971_520 }] });
  });

  it('limits a JPEG to a file size and says when Lightroom could not', async () => {
    const fake = await startFake();
    let bytes = 380_000;
    fake.handlers.export_photos = (payload) => ({
      dir: payload.dir,
      created: true,
      format: payload.format,
      limitKb: payload.limitKb,
      seconds: 2,
      files: [{ id: 5, fileName: 'DSC05.ARW', path: join(payload.dir as string, 'DSC05.jpg'), bytes }]
    });
    const client = await connectMcp(fake.home);
    const ok = await callTool(client, 'export_photos', { ids: [5], folder: 'small', parent: PARENT, max_kb: 400, long_edge: 2000 });
    expect(fake.received.at(-1)?.payload).toMatchObject({ format: 'JPEG', limitKb: 400, longEdge: 2000 });
    expect(ok.text).toContain('Every file is under 400 KB (Lightroom chose the quality).');
    expect(ok.structured).toMatchObject({ overLimit: [] });
    bytes = 836_000;
    const over = await callTool(client, 'export_photos', { ids: [5], folder: 'full', parent: PARENT, max_kb: 300 });
    expect(over.text).toContain('1 file(s) are larger than the 300 KB asked (#5 816 KB)');
    expect(over.text).toContain('smaller "long_edge"');
    expect(over.structured).toMatchObject({ overLimit: [5] });

    const sent = fake.received.length;
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'a', parent: PARENT, format: 'tiff', max_kb: 500 })).text).toContain('"max_kb" limits the size of a JPEG');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'b', parent: PARENT, format: 'dng', long_edge: 2000 })).text).toContain('DNG files keep the full raw data');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'c', parent: PARENT, format: 'original', long_edge: 2000 })).text).toContain('original files keep');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'd', parent: PARENT, tiff_compression: 'zip' })).text).toContain('only goes with "format": "tiff"');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'e', parent: PARENT, bit_depth: 8 })).text).toContain('"bit_depth" only goes with');
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'f', parent: PARENT, format: 'tiff', bit_depth: 12 })).isError).toBe(true);
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'g', parent: PARENT, format: 'png' })).isError).toBe(true);
    expect(fake.received.length).toBe(sent);
  });

  it('writes beside the originals on request, adds the files and stacks them', async () => {
    const fake = await startFake();
    const folder = process.platform === 'win32' ? 'D:\Travel 2026\Coast' : '/travel/coast';
    fake.handlers.export_photos = (payload) => ({
      created: false,
      nextToOriginal: payload.nextToOriginal,
      folders: [folder],
      format: payload.format,
      bitDepth: payload.bitDepth,
      added: 1,
      actionName: payload.actionName,
      seconds: 3,
      files: [
        { id: 5, fileName: 'DSC05.ARW', path: join(folder, 'DSC05-Edit.tif'), bytes: 2_097_152, addedId: 901, stacked: true, stackPosition: 1 },
        { id: 6, fileName: 'DSC06.ARW', virtualCopy: true, copyName: 'Warm', path: join(folder, 'DSC06 - Warm.tif'), bytes: 2_097_152, addError: 'Lightroom could not add it to the catalog: read-only folder' },
        { id: 7, fileName: 'DSC07.ARW', error: 'The original file is offline: not exported.' }
      ]
    });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'export_photos', { ids: [5, 6, 7], format: 'tiff', next_to_original: true });
    expect(out.isError).toBe(false);
    const payload = fake.received.at(-1)?.payload ?? {};
    expect(payload).toMatchObject({ ids: [5, 6, 7], nextToOriginal: true, format: 'TIFF', bitDepth: 16, actionName: 'Claude – add exports to the catalog' });
    expect('dir' in payload).toBe(false);
    expect(out.text).toContain('2 photo(s) exported as 16-bit TIFF file(s) next to their originals in 3 s');
    expect(out.text).toContain('DSC05-Edit.tif (2.0 MB), added as #901, on top of the stack of #5');
    expect(out.text).toContain('written, not added to the catalog: Lightroom could not add it');
    expect(out.text).toContain('#7  DSC07.ARW — not exported: The original file is offline');
    expect(out.text).toContain('fix the reason and export them again.');
    expect(out.text).toContain('The bridge never deletes the files: remove_from_catalog');
    expect(out.structured).toMatchObject({ nextToOriginal: true, added: [{ id: 901, from: 5, stacked: true }] });
    // The TIFF masters are recorded as files Photoshop may open and save in place.
    expect(out.text).toContain('Photoshop may open and save these files in place');
    expect(isEditFile(fake.home, join(folder, 'DSC05-Edit.tif'))).toBe(true);
    expect(isEditFile(fake.home, join(folder, 'DSC07-Edit.tif'))).toBe(false);

    const sent = fake.received.length;
    expect((await callTool(client, 'export_photos', { ids: [5], next_to_original: true, folder: 'x' })).text).toContain('leave "folder" and "parent" out');
    expect((await callTool(client, 'export_photos', { ids: [5], next_to_original: true, parent: PARENT })).text).toContain('leave "folder" and "parent" out');
    expect((await callTool(client, 'export_photos', { ids: [5], next_to_original: true, format: 'dng' })).text).toContain('second copy of the raw');
    expect((await callTool(client, 'export_photos', { ids: [5], next_to_original: true, format: 'original' })).text).toContain('second copy of the raw');
    expect((await callTool(client, 'export_photos', { ids: [5] })).text).toContain('Give "folder"');
    expect(fake.received.length).toBe(sent);
  });

  it('reads the copyright field first: names the photos without one, refuses with require_copyright, and sends the metadata modes', async () => {
    const fake = await startFake();
    const fields: Record<number, Record<string, string>> = { 5: { copyright: '© 2026 Jane Doe' }, 6: {}, 7: { copyright: '  ' } };
    fake.handlers.set_photo_text = (payload) => ({
      dryRun: payload.dryRun,
      // An empty Lua table arrives as [].
      photos: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, before: Object.keys(fields[id] ?? {}).length > 0 ? fields[id] : [] }))
    });
    fake.handlers.export_photos = (payload) => ({
      dir: payload.dir,
      created: true,
      format: payload.format,
      files: (payload.ids as number[]).map((id) => ({ id, fileName: `DSC0${id}.ARW`, path: join(payload.dir as string, `DSC0${id}.jpg`), bytes: 1_048_576 }))
    });
    const client = await connectMcp(fake.home);

    const out = await callTool(client, 'export_photos', { ids: [5, 6, 7], folder: 'web', parent: PARENT, metadata: 'all_except_camera' });
    expect(out.isError).toBe(false);
    // The read is the dry run of set_photo_text: nothing is written.
    expect(fake.received.at(-2)).toMatchObject({ name: 'set_photo_text', payload: { ids: [5, 6, 7], text: { copyright: '' }, dryRun: true } });
    expect(fake.received.at(-1)?.payload).toMatchObject({ metadata: 'allExceptCameraInfo' });
    expect(out.text).toContain('2 of the exported photo(s) have an empty copyright field');
    expect(out.text).toContain('#6 DSC06.ARW, #7 DSC07.ARW');
    expect(out.structured).toMatchObject({ withoutCopyright: [6, 7] });

    const signed = await callTool(client, 'export_photos', { ids: [5], folder: 'one', parent: PARENT, metadata: 'copyright_and_contact', require_copyright: true });
    expect(signed.isError).toBe(false);
    expect(fake.received.at(-1)?.payload).toMatchObject({ metadata: 'copyrightAndContactOnly' });
    expect(signed.text).not.toContain('copyright field');
    expect(signed.structured).toMatchObject({ withoutCopyright: [] });

    const exports = fake.received.filter((m) => m.name === 'export_photos').length;
    const refused = await callTool(client, 'export_photos', { ids: [5, 6], folder: 'delivery', parent: PARENT, require_copyright: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('1 of 2 photo(s) have an empty copyright field (#6 DSC06.ARW): nothing was exported');
    expect(fake.received.filter((m) => m.name === 'export_photos')).toHaveLength(exports);

    // An "original" export copies the file as it is: the field is not read.
    const reads = fake.received.filter((m) => m.name === 'set_photo_text').length;
    await callTool(client, 'export_photos', { ids: [6], folder: 'raw', parent: PARENT, format: 'original' });
    expect(fake.received.filter((m) => m.name === 'set_photo_text')).toHaveLength(reads);
    expect((await callTool(client, 'export_photos', { ids: [5], folder: 'x', parent: PARENT, metadata: 'none' })).isError).toBe(true);
  });

  it('exports when the copyright field cannot be read, and says so; require_copyright then refuses', async () => {
    const fake = await startFake();
    fake.handlers.export_photos = (payload) => ({ dir: payload.dir, created: true, format: payload.format, files: [{ id: 5, fileName: 'DSC05.ARW', path: join(payload.dir as string, 'DSC05.jpg'), bytes: 1_048_576 }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'export_photos', { ids: [5], folder: 'web', parent: PARENT });
    expect(out.isError).toBe(false);
    expect(out.text).toContain('could not be read before the export');
    const refused = await callTool(client, 'export_photos', { ids: [5], folder: 'web 2', parent: PARENT, require_copyright: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('could not be read, and "require_copyright" asks for it');
    expect(fake.received.filter((m) => m.name === 'export_photos')).toHaveLength(1);
  });
});
