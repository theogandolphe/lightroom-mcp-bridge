/**
 * build_delivery: the note, the contact sheet and the edit log written from the journal and the
 * exported files; never over a file, never outside the export folder, no Lightroom call.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { editLog, freeName, removalsOf } from '../src/tools/delivery.js';
import { callTool, connectMcp, startFake } from './helpers.js';

const exportsDir = mkdtempSync(join(tmpdir(), 'clb-delivery-'));
const folder = join(exportsDir, 'Coast 31-07 - delivery 2026-12-07');
const previous = process.env.CLB_EXPORT_DIR;

beforeAll(async () => {
  process.env.CLB_EXPORT_DIR = exportsDir;
  mkdirSync(join(folder, '2 Publish'), { recursive: true });
  mkdirSync(join(exportsDir, 'Coast 31-07 - delivery 2026-12-01'), { recursive: true });
  const jpeg = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#4080c0' } }).jpeg().toBuffer();
  for (const name of ['Coast-01.jpg', 'Coast-02.jpg', 'Coast-10.jpg']) writeFileSync(join(folder, '2 Publish', name), jpeg);
});

afterAll(() => {
  if (previous === undefined) delete process.env.CLB_EXPORT_DIR;
  else process.env.CLB_EXPORT_DIR = previous;
});

const PANELS_DECIDED = { lens: 'no profile for this test body', transform: 'horizon level as shot, checked on the grid', crop: 'full frame holds the composition', toneCurve: 'tone set by the sliders', colorMixer: 'colors right as shot', colorGrading: 'neutral by intent', calibration: 'the profile is right', effects: 'no vignette or grain on this frame' };
const READY = { dust: '3 healed', verdict: 'face sharp', review: '4a done', open: [], panels: PANELS_DECIDED };

describe('delivery helpers', () => {
  it('reads removals as objects or sentences, and writes the edit log of delivered photos only', () => {
    expect(removalsOf({ removed: ['a pole', { what: 'litter', share: '0.4 %', method: 'heal', generative: false }, { nothing: 1 }] })).toEqual([
      { what: 'a pole' },
      { what: 'litter', share: '0.4 %', method: 'heal', generative: false }
    ]);
    const log = editLog(
      {
        '5': { copy: 'Coast 31-07 - select', removed: [{ what: 'a wire, "top left"', share: 1.2, method: 'generative', generative: true }], deliveries: [{ at: 'x', path: join(folder, '2 Publish', 'Coast-01.jpg') }] },
        '6': { removed: ['litter'] }
      },
      folder
    );
    expect(log.lines).toBe(1);
    expect(log.generative).toBe(1);
    expect(log.csv).toBe('file,photo,copy,removed,share,method,generative\r\nCoast-01.jpg,#5,Coast 31-07 - select,"a wire, ""top left""",1.2,generative,yes\r\n');
  });

  it('never picks a name that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clb-free-'));
    writeFileSync(join(dir, 'README.txt'), 'x');
    writeFileSync(join(dir, 'README 2.txt'), 'x');
    expect(freeName(join(dir, 'README.txt'))).toBe(join(dir, 'README 3.txt'));
    expect(freeName(join(dir, 'other.csv'))).toBe(join(dir, 'other.csv'));
  });
});

describe('build_delivery', () => {
  it('writes the note, the contact sheet and the edit log from the journal, and keeps files already there', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    await callTool(client, 'run_journal', { action: 'start', run: 'Coast 31-07' });
    await callTool(client, 'run_journal', { action: 'set', run: 'Coast 31-07', section: 'sequence', value: [{ id: 5, file: 'Coast-01.jpg', beat: 'arrival', why: 'opener' }, { id: 6 }] });
    await callTool(client, 'run_journal', { action: 'set', run: 'Coast 31-07', section: 'decisions', value: ['#9: a couple on the memorial steps'] });
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5, value: { ...READY, copy: 'Coast 31-07 - hero', concept: 'The kite pulls the rider out of the glare.', removed: [{ what: 'a buoy', share: '0.1 %', method: 'heal', generative: false }] } });
    await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 7, value: { ...READY, open: ['a speck left on the sky'] } });
    // The export records where #5 went.
    fake.handlers.set_photo_text = () => ({ dryRun: true, photos: [{ id: 5, fileName: 'DSC05.ARW', before: { copyright: '© Jane Doe' } }] });
    fake.handlers.get_develop_settings = (payload) => ({ photos: (payload.ids as number[]).map((id) => ({ id, settings: { Exposure2012: 0.1 } })) });
    fake.handlers.create_snapshot = (payload) => ({ photos: (payload.ids as number[]).map((id) => ({ id, fileName: 'DSC05.ARW', rating: 0, snapshot: payload.name })) });
    fake.handlers.export_photos = (payload) => ({ dir: payload.dir, created: true, format: 'JPEG', files: [{ id: 5, fileName: 'DSC05.ARW', path: join(payload.dir as string, 'Coast-01.jpg'), bytes: 1000 }] });
    // The gate wants the server's measured review of the photo before its Final.
    fake.handlers.export_previews = async (payload) => {
      const dir = join(previewsDir(fake.home), payload.requestId as string);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, '5.jpg');
      writeFileSync(path, await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 150, g: 128, b: 112 } } }).jpeg().toBuffer());
      return { dir, previews: [{ id: 5, path, fileName: 'DSC05.ARW', source: 'render' }] };
    };
    const reviewed = await callTool(client, 'review_photos', { ids: [5], run: 'Coast 31-07' });
    expect(reviewed.isError).toBe(false);
    await callTool(client, 'create_snapshot', { ids: [5], name: 'Claude - Final Coast 31-07', run: 'Coast 31-07' });
    const exported = await callTool(client, 'export_photos', { ids: [5], parent: folder, folder: '3 Heroes', run: 'Coast 31-07' });
    expect(exported.isError).toBe(false);

    const before = fake.received.length;
    writeFileSync(join(folder, 'README.txt'), 'his own note');
    const out = await callTool(client, 'build_delivery', { run: 'Coast 31-07', folder, intro: 'Coast, 31 July 2026: kite in the bay.' });
    expect(out.isError).toBe(false);
    expect(fake.received.length).toBe(before);
    expect(out.text).toContain('Contact sheet of 3 file(s) from "2 Publish"');
    expect(out.text).toContain('Edit log: 1 removal(s) beyond dust, 0 generative.');
    expect(out.text).toContain('it lists 1 photo(s) held back and 1 older folder(s) of the same shoot as superseded');
    expect(out.text).toContain('the new ones are README 2.txt');
    expect(readFileSync(join(folder, 'README.txt'), 'utf8')).toBe('his own note');
    const note = readFileSync(join(folder, 'README 2.txt'), 'utf8');
    expect(note).toContain('Coast, 31 July 2026: kite in the bay.');
    expect(note).toContain('  01  #5  Coast-01.jpg - arrival - opener');
    expect(note).toContain('#5 "Coast 31-07 - hero": The kite pulls the rider out of the glare.');
    expect(note).toContain('#5: a buoy');
    expect(note).toContain('Your call: #9: a couple on the memorial steps');
    expect(note).toContain('#7 held back: open: a speck left on the sky');
    expect(note).toContain('Copy Snapshot Settings to Before');
    expect(note).toContain('Coast 31-07 - delivery 2026-12-01');
    expect(readFileSync(join(folder, 'EDIT-LOG.csv'), 'utf8')).toContain('Coast-01.jpg,#5,Coast 31-07 - hero,a buoy,0.1 %,heal,no');
    const sheet = await sharp(join(folder, 'contact-sheet.jpg')).metadata();
    expect(sheet.format).toBe('jpeg');
    // Every delivery of a photo is kept in its record.
    const record = (await callTool(client, 'run_journal', { action: 'photo', run: 'Coast 31-07', photo: 5 })).structured as { record: { deliveries: unknown[] } };
    expect(record.record.deliveries).toHaveLength(1);
  });

  it('refuses a folder outside the export folder, a missing folder and an unknown run', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    expect((await callTool(client, 'build_delivery', { run: 'Coast 31-07', folder: tmpdir() })).text).toContain('[NOT_ALLOWED]');
    expect((await callTool(client, 'build_delivery', { run: 'Coast 31-07', folder: join(exportsDir, 'nothing') })).text).toContain('[FILE_MISSING]');
    expect((await callTool(client, 'build_delivery', { run: 'Nowhere', folder })).text).toContain('No run named "Nowhere"');
    expect(existsSync(join(exportsDir, 'nothing'))).toBe(false);
  });
});
