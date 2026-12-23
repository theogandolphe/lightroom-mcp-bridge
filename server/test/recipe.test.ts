import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { previewsDir } from '../src/lr/previews.js';
import { RECIPE } from '../src/tools/recipe.js';
import type { FakeLightroom } from './fake-lightroom.js';
import { callTool, connectMcp, startFake } from './helpers.js';
import { row, serveMasks } from './mask-fixtures.js';
import { withSettings } from './settings-store.js';

const ID = 10001;
const PRESET = { uuid: 'lr-uuid-1', name: 'Travel 26 - 1 Warm Base v5.1', folder: 'Travel 2026 - Warm', user: true };
const NO_CROP = { CropLeft: 0, CropTop: 0, CropRight: 1, CropBottom: 1, CropAngle: 0, orientation: 'AB' };
const WRITES = ['apply_preset', 'apply_settings', 'mask_write'];

/** The fake plugin behind every part of a recipe: settings, preset, crop, masks and the final render. */
function serveRecipe(fake: FakeLightroom, options: { failCrop?: boolean } = {}): { history: string[]; store: Record<number, Record<string, unknown>> } {
  const store: Record<number, Record<string, unknown>> = { [ID]: { PerspectiveUpright: 0, UprightTransformCount: 5, Exposure2012: 0, Shadows2012: 0 } };
  const log = withSettings(fake, store);
  const applySettings = fake.handlers.apply_settings;
  fake.handlers.apply_settings = (payload, message) => {
    if (options.failCrop && String(payload.historyName).startsWith('Claude – crop')) {
      return { error: { code: 'LR_ERROR', message: 'Lightroom refused the crop' } };
    }
    return applySettings?.(payload, message);
  };
  fake.handlers.apply_preset = (payload) => {
    if (payload.preset !== PRESET.name && payload.preset !== PRESET.uuid) {
      return { error: { code: 'NOT_FOUND', message: `No Develop preset named "${String(payload.preset)}".` } };
    }
    log.history.push(`preset ${PRESET.name}`);
    return {
      preset: PRESET,
      amount: payload.amount,
      historyName: `Preset: ${PRESET.name}`,
      snapshots: ((payload.snapshotIds as number[] | undefined) ?? []).length,
      photos: [{ id: ID, fileName: 'DSC.ARW', rating: 0, before: { Exposure2012: 0 }, applied: { Exposure2012: 0.2 } }]
    };
  };
  fake.handlers.crop_info = (payload) => ({
    photos: (payload.ids as number[]).map((id) => ({ id, fileName: 'DSC.ARW', rating: 0, dimensions: { width: 7008, height: 4672 }, crop: { ...NO_CROP } }))
  });
  serveMasks(fake, [row(ID)]);
  const mask = fake.handlers.mask_write;
  fake.handlers.mask_write = (payload, message) => {
    log.history.push(payload.historyName as string);
    return mask?.(payload, message);
  };
  fake.handlers.export_previews = async (payload) => {
    const dir = join(previewsDir(fake.home), payload.requestId as string);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'p.jpg');
    writeFileSync(path, await sharp({ create: { width: 600, height: 400, channels: 3, background: { r: 170, g: 140, b: 110 } } }).jpeg().toBuffer());
    return { dir, previews: [{ id: ID, path, fileName: 'DSC.ARW', source: 'render' }] };
  };
  return { history: log.history, store };
}

const sent = (fake: FakeLightroom, names: string[]) => fake.received.filter((m) => names.includes(m.name));

describe('edit_photo', () => {
  it('applies preset, upright, crop, settings and masks in that order, each its own step, then renders once', async () => {
    const fake = await startFake();
    const { history, store } = serveRecipe(fake);
    const client = await connectMcp(fake.home);
    // given in another order: the recipe keeps its own
    const out = await callTool(client, 'edit_photo', {
      id: ID,
      masks: [
        { kind: 'sky', set: { exposure: -0.3 } },
        { kind: 'luminance', range: { from: 0, to: 0.2 }, set: { shadows: 15 } }
      ],
      set: { Exposure: 0.4 },
      adjust: { Shadows: 10 },
      crop: { ratio: '4:5' },
      upright: 'vertical',
      preset: { name: PRESET.name, amount: 80 },
      regions: [{ name: 'sky', x: 0, y: 0, w: 1, h: 0.3 }]
    });
    expect(out.isError).toBe(false);
    expect(history).toEqual([
      `preset ${PRESET.name}`,
      'Claude – Upright vertical',
      expect.stringMatching(/^Claude – crop 4:5 Angle/),
      expect.stringMatching(/^Claude – Exposure/),
      expect.stringMatching(/^Claude – sky mask “Sky”: Exposure -0\.30 EV/),
      expect.stringMatching(/^Claude – luminance range mask/)
    ]);
    // one "Claude – before" snapshot, with the first write only
    const writes = sent(fake, WRITES);
    expect(writes).toHaveLength(6);
    expect(writes[0]?.payload).toMatchObject({ amount: 80, snapshotIds: [ID] });
    for (const w of writes.slice(1)) expect(w.payload).not.toHaveProperty('snapshotIds');
    // the same code as the tools: the relative change reads the photo first, the AI mask is computed by Lightroom
    expect(store[ID]?.Exposure2012).toBe(0.4);
    expect(store[ID]?.Shadows2012).toBe(10);
    expect(writes[4]?.payload).toMatchObject({ updateAI: true });
    expect(writes[5]?.payload).toMatchObject({ updateAI: false });
    // one render, after the last write, with its figures and the region's checks
    const renders = sent(fake, ['export_previews']);
    expect(renders).toHaveLength(1);
    expect(fake.received.indexOf(renders[0] as never)).toBeGreaterThan(fake.received.indexOf(writes[5] as never));
    expect(out.images).toHaveLength(1);
    expect(out.text).toContain(`Recipe on #${ID}: 6 part(s) applied in order (preset "${PRESET.name}" at 80, upright vertical, crop 4:5, Develop settings, mask 1 (sky), mask 2 (luminance))`);
    expect(out.text).toContain('— 3. crop 4:5:');
    expect(out.text).toContain('rendered with the current Develop settings');
    expect(out.text).toContain('Luminance (0–255)');
    expect(out.text).not.toContain('Undo in Lightroom: Edit > Undo (Ctrl+Z).');
    expect(out.structured).toMatchObject({ id: ID, completed: true, notRun: [] });
    const preview = out.structured?.preview as Record<string, unknown>;
    expect(preview.stats).toBeDefined();
    expect(preview.regions).toBeDefined();
    expect((out.structured?.parts as unknown[]).length).toBe(6);
  });

  it('stops at the part that fails and says what was applied and what was not', async () => {
    const fake = await startFake();
    const { history } = serveRecipe(fake, { failCrop: true });
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'edit_photo', {
      id: ID,
      preset: { name: PRESET.name },
      upright: 'level',
      crop: { ratio: '3:2' },
      set: { Exposure: 0.4 },
      masks: [{ kind: 'subject', set: { exposure: 0.2 } }]
    });
    expect(out.isError).toBe(true);
    expect(history).toEqual([`preset ${PRESET.name}`, 'Claude – Upright level']);
    expect(out.text).toContain(`Recipe on #${ID} stopped at part 3 of 5, crop 3:2: Lightroom refused the crop [LR_ERROR]`);
    expect(out.text).toContain(`Applied before it: preset "${PRESET.name}", upright level`);
    expect(out.text).toContain('Not run: Develop settings, mask 1 (subject).');
    expect(out.structured).toMatchObject({
      completed: false,
      applied: [`preset "${PRESET.name}"`, 'upright level'],
      failed: { label: 'crop 3:2', code: 'LR_ERROR' },
      notRun: ['Develop settings', 'mask 1 (subject)']
    });
    expect(sent(fake, ['mask_write', 'export_previews'])).toEqual([]);
    expect(out.images).toEqual([]);
  });

  it('stops at once when the preset does not exist: nothing applied', async () => {
    const fake = await startFake();
    const { history } = serveRecipe(fake);
    const client = await connectMcp(fake.home);
    const out = await callTool(client, 'edit_photo', { id: ID, preset: { name: 'Nope' }, set: { Exposure: 0.4 } });
    expect(out.isError).toBe(true);
    expect(out.text).toContain('stopped at part 1 of 2, preset "Nope": No Develop preset named "Nope". [NOT_FOUND]');
    expect(out.text).toContain('Nothing was applied.');
    expect(out.structured).toMatchObject({ applied: [], notRun: ['Develop settings'] });
    expect(history).toEqual([]);
  });

  it('refuses before writing anything what it can check first', async () => {
    const fake = await startFake();
    const { history } = serveRecipe(fake);
    const client = await connectMcp(fake.home);
    const refused = async (args: Record<string, unknown>, text: string): Promise<void> => {
      const out = await callTool(client, 'edit_photo', { id: ID, preset: { name: PRESET.name }, ...args });
      expect(out.isError, text).toBe(true);
      expect(out.text).toContain(text);
    };
    await callTool(client, 'edit_photo', { id: ID }).then((out) => expect(out.text).toContain('Nothing to do'));
    await refused({ set: { Exposure: 0.3, Warmth: 4 } }, 'Warmth');
    await refused({ set: { Exposure: 0.3 }, adjust: { Exposure: 0.1 } }, 'not both');
    await refused({ upright: 'vertical', crop: { ratio: '4:5', subject: { x: 0.3, y: 0.4 } } }, 'crop subject are positions on the current preview, which Upright warps');
    await refused({ crop: { ratio: '4:5' }, masks: [{ kind: 'linear', from: { x: 0.5, y: 0 }, to: { x: 0.5, y: 0.4 } }] }, 'masks[0] (linear): its position is read on the current preview, which the crop');
    await refused({ masks: [{ kind: 'water' }] }, 'masks[0] (water): Lightroom needs about a minute');
    await refused({ masks: [{ kind: 'color' }] }, 'masks[0] (color): A color range needs');
    await refused({ masks: [{ kind: 'radial', center: { x: 0.5, y: 0.5 } }] }, 'masks[0] (radial): A radial gradient needs "center" and "size".');
    await refused({ masks: [{ kind: 'sky', set: { glare: 3 } }] }, 'masks[0] (sky): Unknown mask adjustment "glare"');
    await refused({ masks: [{ kind: 'sky' }, { kind: 'subject' }, { kind: 'background' }] }, `at most ${RECIPE.maxComputedMasks} per recipe`);
    // an impossible crop is found by planning it first
    await refused({ crop: { ratio: '4:5', horizonOn: 'lower-third' } }, 'horizonOn needs the horizon');
    // every part is strict too
    await refused({ masks: [{ kind: 'sky', adjustments: { exposure: 0.2 } }] }, 'adjustments');
    await refused({ crop: { ratio: '4:5', subjet: { x: 0.5, y: 0.5 } } }, 'subjet');
    expect(history).toEqual([]);
    expect(sent(fake, WRITES)).toEqual([]);
  });
});
