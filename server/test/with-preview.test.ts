import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { withSettings, type Store } from './settings-store.js';

function fakeExport(fake: FakeLightroom): void {
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const previews = [];
    for (const id of payload.ids as number[]) {
      const path = join(dir, `p${id}.jpg`);
      writeFileSync(path, await sharp({ create: { width: 300, height: 200, channels: 3, background: { r: 120, g: 110, b: 100 } } }).jpeg().toBuffer());
      previews.push({ id, path, fileName: `DSC${id}.ARW`, source: 'render' });
    }
    return { dir, previews };
  };
}

describe('preview option of the write tools', () => {
  it('returns the render and its statistics with the report of the write', async () => {
    const fake = await startFake();
    const store: Store = { 1: { Exposure2012: 0 }, 2: { Exposure2012: 0 } };
    withSettings(fake, store);
    fakeExport(fake);
    const client = await connectMcp(fake.home);

    const plain = await callTool(client, 'set_develop_settings', { ids: [1], set: { Exposure: 0.3 } });
    expect(plain.images).toHaveLength(0);
    expect(fake.received.filter((m) => m.name === 'export_previews')).toHaveLength(0);

    const out = await callTool(client, 'set_develop_settings', { ids: [2, 1], set: { Exposure: 0.5 }, preview: true });
    expect(out.isError).toBe(false);
    expect(store[2]?.Exposure2012).toBe(0.5);
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain('2 photo(s) changed');
    expect(out.text).toContain('Preview of #2 after the change — 300 × 200 px, rendered with the current Develop settings.');
    expect(out.text).toContain('Luminance');
    expect(fake.received.filter((m) => m.name === 'export_previews').at(-1)?.payload).toMatchObject({ ids: [2], maxSize: 1600, mode: 'render' });
    expect(out.structured?.preview).toMatchObject({ id: 2, width: 300, height: 200, source: 'render' });
    expect(out.structured?.photos).toHaveLength(2);

    // A dry run writes nothing, so there is nothing new to look at.
    const before = fake.received.filter((m) => m.name === 'export_previews').length;
    const dry = await callTool(client, 'set_develop_settings', { ids: [1], set: { Exposure: 1 }, preview: true, dry_run: true });
    expect(dry.images).toHaveLength(0);
    expect(fake.received.filter((m) => m.name === 'export_previews')).toHaveLength(before);
  });

  it('keeps the write when the preview fails, and stays silent after a failed write', async () => {
    const fake = await startFake();
    const store: Store = { 1: { Exposure2012: 0 } };
    withSettings(fake, store);
    fake.handlers.export_previews = (payload) => ({ dir: 'x', previews: [{ id: (payload.ids as number[])[0], error: 'Export failed: disk full' }] });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'set_develop_settings', { ids: [1], set: { Exposure: 0.4 }, preview: true });
    expect(out.isError).toBe(false);
    expect(store[1]?.Exposure2012).toBe(0.4);
    expect(out.text).toContain('The change was made, but the preview could not be rendered (Export failed: disk full): call get_preview.');

    const before = fake.received.filter((m) => m.name === 'export_previews').length;
    const bad = await callTool(client, 'set_develop_settings', { ids: [1], set: { Nonsense: 1 }, preview: true });
    expect(bad.isError).toBe(true);
    expect(fake.received.filter((m) => m.name === 'export_previews')).toHaveLength(before);
  });

  it('is offered by every tool that changes how a photo looks', async () => {
    const fake = await startFake();
    const client = await connectMcp(fake.home);
    const tools = (await client.listTools()).tools;
    for (const name of ['set_develop_settings', 'apply_preset', 'apply_look', 'create_mask', 'set_mask_adjustments', 'set_crop', 'set_point_color', 'set_profile']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(Object.keys((tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}), name).toContain('preview');
    }
  });
});
