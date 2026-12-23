/**
 * Runs the real Photoshop plugin code (plugin-ps/bridge.js and its commands) in Node against the real PsLink, with
 * Photoshop's modules replaced by stubs. It checks the plugin's half of the protocol (photoshop.json polling, hello,
 * welcome, cmd/res, log events, bye and reconnection) without Photoshop. What only Photoshop can confirm (manifest
 * permissions, startup load, modal behaviour, imaging) stays for a check in the real app.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { promises as fsp } from 'node:fs';
import Module, { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, SERVER_VERSION } from '../src/config.js';
import type { Logger } from '../src/log.js';
import { PsLink } from '../src/ps/link.js';
import { onCleanup } from './helpers.js';

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'plugin-ps');
const userHome = mkdtempSync(join(tmpdir(), 'clb-plugin-ps-'));
const home = join(userHome, '.claude-lightroom-bridge');

const calls: string[] = [];

/** A small layer model: enough for documents.js (kind, nesting, move, delete). */
interface StubLayer {
  id: number;
  name: string;
  kind: string;
  visible: boolean;
  opacity: number;
  blendMode: string;
  isBackgroundLayer: boolean;
  layers?: StubLayer[];
  move: (to: StubLayer, where: string) => void;
  delete: () => void;
  clear: () => Promise<void>;
  duplicate: () => Promise<StubLayer>;
}
interface StubDoc {
  layers: StubLayer[];
  [key: string]: any;
}
let nextLayerId = 30;
function remove(list: StubLayer[], layer: StubLayer): boolean {
  const at = list.indexOf(layer);
  if (at >= 0) {
    list.splice(at, 1);
    return true;
  }
  return list.some((l) => l.layers !== undefined && remove(l.layers, layer));
}
/** The list (top level or a group's layers) that holds `target`. */
function containerOf(list: StubLayer[], target: StubLayer): StubLayer[] | null {
  if (list.includes(target)) return list;
  for (const l of list) {
    const found = l.layers ? containerOf(l.layers, target) : null;
    if (found) return found;
  }
  return null;
}
/** Every layer, groups before their content (to find one by id or name). */
function flat(list: StubLayer[]): StubLayer[] {
  return list.flatMap((l) => [l, ...(l.layers ? flat(l.layers) : [])]);
}
/** The active layer, as Photoshop keeps it: a new layer goes just above it and becomes active. */
let active: StubLayer | null = null;
function insertAbove(doc: StubDoc, layer: StubLayer): void {
  const list = active ? containerOf(doc.layers, active) : null;
  if (list && active) list.splice(list.indexOf(active), 0, layer);
  else doc.layers.unshift(layer);
  active = layer;
}
function stubLayer(doc: StubDoc, id: number, name: string, kind = 'pixel', extra: Partial<StubLayer> = {}): StubLayer {
  const layer: StubLayer = {
    id,
    name,
    kind,
    visible: true,
    opacity: 100,
    blendMode: kind === 'group' ? 'passThrough' : 'normal',
    isBackgroundLayer: false,
    ...(kind === 'group' ? { layers: [] } : {}),
    ...extra,
    move(to, where) {
      remove(doc.layers, layer);
      if (where === 'placeInside') {
        (to.layers as StubLayer[]).unshift(layer);
        return;
      }
      const list = containerOf(doc.layers, to) as StubLayer[];
      list.splice(list.indexOf(to) + (where === 'placeAfter' ? 1 : 0), 0, layer);
    },
    delete() {
      remove(doc.layers, layer);
      calls.push(`delete:${layer.name}`);
    },
    async clear() {
      calls.push(`clear:${layer.name}`);
    },
    async duplicate() {
      const copy = stubLayer(doc, nextLayerId++, `${layer.name} copy`, layer.kind);
      active = layer;
      insertAbove(doc, copy);
      return copy;
    }
  };
  return layer;
}
const PSD_PATH = 'C:\\Pictures\\Claude Exports\\Set\\DSC01234.psd';
const psd: StubDoc = {
  id: 3, name: 'DSC01234.psd', title: 'DSC01234.psd', path: PSD_PATH, width: 7008, height: 4672, resolution: 300,
  bitsPerChannel: 'bitDepth16', mode: 'RGBColorMode', colorProfileName: 'ProPhoto RGB', saved: true, layers: []
};
psd.layers.push(stubLayer(psd, 2, 'User retouch'), stubLayer(psd, 1, 'Background', 'pixel', { isBackgroundLayer: true }));
psd.createLayerGroup = async (o: { name: string }) => {
  const group = stubLayer(psd, nextLayerId++, o.name, 'group');
  psd.layers.unshift(group);
  calls.push(`group:${o.name}`);
  return group;
};
psd.createPixelLayer = async (o: { name: string; opacity?: number; blendMode?: string; fillNeutral?: boolean }) => {
  const layer = stubLayer(psd, nextLayerId++, o.name, 'pixel', { opacity: o.opacity ?? 100, blendMode: o.blendMode ?? 'normal' });
  psd.layers.unshift(layer);
  active = layer;
  calls.push(`layer:${o.name}${o.fillNeutral ? ':neutral' : ''}`);
  return layer;
};
Object.defineProperty(psd, 'activeLayers', { get: () => (active ? [active] : []) });

/** Alpha channels and the selection, enough for pixels.js: each call is recorded, bounds say whether it is empty. */
interface StubChannel {
  name: string;
  bounds: unknown;
  remove: () => Promise<void>;
}
const FULL = { left: 0, top: 0, right: 7008, bottom: 4672 };
const channels: StubChannel[] = [];
function stubChannel(name: string, bounds: unknown): StubChannel {
  const channel: StubChannel = {
    name,
    bounds,
    async remove() {
      channels.splice(channels.indexOf(channel), 1);
      calls.push(`channel:remove:${name}`);
    }
  };
  return channel;
}
let detectNothing = false;
/** Find Distractions finds no wires. */
let wiresNothing = false;
/** The dialog option of each descriptor played. */
const dialogs: string[] = [];
const selection = {
  bounds: null as unknown,
  async selectRectangle(b: unknown, mode: string) { calls.push(`sel:rect:${mode}`); selection.bounds = b; },
  async selectEllipse(b: unknown, mode: string) { calls.push(`sel:ellipse:${mode}`); selection.bounds = b; },
  async selectPolygon(points: Array<{ x: number; y: number }>, mode: string) {
    calls.push(`sel:polygon:${points.length}:${mode}`);
    selection.bounds = { left: Math.min(...points.map((p) => p.x)), top: Math.min(...points.map((p) => p.y)), right: Math.max(...points.map((p) => p.x)), bottom: Math.max(...points.map((p) => p.y)) };
  },
  async selectAll() { selection.bounds = FULL; },
  async deselect() { calls.push('sel:none'); selection.bounds = null; },
  async inverse() { calls.push('sel:inverse'); selection.bounds = FULL; },
  async expand(by: number) { calls.push(`sel:expand:${by}`); },
  async contract(by: number) { calls.push(`sel:contract:${by}`); },
  async feather(by: number) { calls.push(`sel:feather:${by}`); },
  async load(channel: StubChannel, mode: string) { calls.push(`sel:load:${channel.name}:${mode}`); selection.bounds = channel.bounds; },
  async save(name: string) { calls.push(`sel:save:${name}`); channels.push(stubChannel(name, selection.bounds)); },
  async saveTo(channel: StubChannel, mode: string) { calls.push(`sel:saveTo:${channel.name}:${mode}`); channel.bounds = selection.bounds; }
};
psd.selection = selection;
psd.channels = channels;
/** What the last stamp saw: the names of the visible layers of the Claude group. */
let stampSaw: string[] = [];
psd.save = async () => {
  calls.push('save');
};
psd.saveAs = {
  psd: async (entry: { url: string }) => {
    calls.push(`saveAs:psd:${entry.url}`);
  },
  psb: async () => undefined
};
psd.closeWithoutSaving = () => {
  calls.push('close');
};

const photoshopStub = {
  constants: {
    LayerKind: { GROUP: 'group', NORMAL: 'pixel' },
    ElementPlacement: { PLACEINSIDE: 'placeInside', PLACEBEFORE: 'placeBefore', PLACEAFTER: 'placeAfter' },
    BlendMode: { NORMAL: 'normal', SOFTLIGHT: 'softLight', MULTIPLY: 'multiply', OVERLAY: 'overlay', LUMINOSITY: 'luminosity' },
    SelectionType: { REPLACE: 'replace', EXTEND: 'extend', DIMINISH: 'diminish', INTERSECT: 'intersect' }
  },
  app: {
    documents: [psd],
    activeDocument: psd,
    open: async (entry: { url: string }) => {
      calls.push(`open:${entry.url}`);
      return psd;
    },
    showAlert: async () => undefined
  },
  core: {
    getActiveTool: async () => ({ title: 'Move Tool', isModal: false }),
    getUserIdleTime: async () => 4,
    isModal: () => false,
    executeAsModal: async (fn: (ctx: unknown) => unknown, options: { commandName: string }) => {
      calls.push(`modal:${options.commandName}`);
      // Photoshop rethrows its own Error from the scope, without our error's class (seen 2026-12-05).
      const rethrow = (e: unknown): never => {
        throw new Error(e instanceof Error ? e.message : String(e));
      };
      return Promise.resolve().then(() => fn({
        hostControl: {
          suspendHistory: async (o: { name: string }) => {
            calls.push(`suspend:${o.name}`);
            return 1;
          },
          resumeHistory: async (_id: number, commit: boolean) => {
            calls.push(`resume:${commit}`);
          }
        }
      })).catch(rethrow);
    }
  },
  action: {
    // Plays what the pixel commands send, as Photoshop did in the probes: select makes a layer
    // active, a stamp / an adjustment layer / Remove's result goes just above the active layer and becomes active.
    batchPlay: async (descriptors: Array<Record<string, any>>, options?: { dialogOptions?: string }) =>
      descriptors.map((d) => {
        dialogs.push(options?.dialogOptions ?? '');
        played.push(d._obj);
        if (d._obj === 'select' && d._target?.[0]?._id !== undefined) active = flat(psd.layers).find((l) => l.id === d._target[0]._id) ?? null;
        if (d._obj === 'mergeVisible') {
          const group = psd.layers.find((l: StubLayer) => l.name === 'Claude');
          stampSaw = (group?.layers ?? []).filter((l: StubLayer) => l.visible).map((l: StubLayer) => l.name);
          insertAbove(psd, stubLayer(psd, nextLayerId++, 'Layer 9'));
        }
        if (d._obj === 'set' && d._target?.[0]?._ref === 'layer' && active) active.name = d.to.name;
        if (d._obj === 'make' && d.using?.name) insertAbove(psd, stubLayer(psd, nextLayerId++, d.using.name, String(d.using.type?._obj ?? 'adjustment')));
        if (d._obj === 'removeButton') insertAbove(psd, stubLayer(psd, nextLayerId++, 'Remove tool edits'));
        // Find Distractions > Wires and cables (probed 2026-12-06): its fills on a new layer above the active one, or
        // Photoshop's error as a result when it finds nothing.
        if (d._obj === 'removeWireDistractors') {
          if (wiresNothing) return { _obj: 'error', message: "Couldn't find any wire distractions.", result: -25920 };
          insertAbove(psd, stubLayer(psd, nextLayerId++, 'Remove tool edits'));
        }
        if (d._obj === 'autoCutout' || d._obj === 'selectSky' || d._obj === 'colorRange') selection.bounds = detectNothing ? null : { left: 0, top: 0, right: 7008, bottom: 1855 };
        return { played: d._obj };
      })
  },
  imaging: {
    getPixels: async (o: { layerID?: number }) => {
      pixelOptions.push(o);
      const group = psd.layers.find((l: StubLayer) => l.name === 'Claude');
      calls.push(`pixels:${o.layerID ?? 'all'}:claude-${group ? (group.visible ? 'shown' : 'hidden') : 'none'}`);
      return { imageData: { width: 1600, height: 1067, dispose: () => undefined }, level: 1 };
    },
    encodeImageData: async () => '/9j/',
    getSelection: async () => ({
      sourceBounds: { left: 0, top: 0, right: 7008, bottom: 1855 },
      imageData: { width: 4, height: 2, componentSize: 8, getData: async () => new Uint8Array([255, 255, 128, 0, 255, 255, 0, 0]), dispose: () => undefined }
    })
  }
};
const played: string[] = [];
/** What each getPixels call was asked for. */
const pixelOptions: Array<Record<string, any>> = [];
const stubs: Record<string, unknown> = {
  photoshop: photoshopStub,
  uxp: {
    host: { name: 'photoshop', version: '27.10.0', uiLocale: 'en_US' },
    entrypoints: { setup: () => undefined },
    storage: {
      localFileSystem: {
        // Only the "file:C:/…" form succeeds here, to check that the plugin tries the forms in turn.
        getEntryWithUrl: async (url: string) => { if (!url.startsWith('file:C:')) throw new Error('bad url'); return { url }; },
        createEntryWithUrl: async (url: string) => { if (!url.startsWith('file:C:')) throw new Error('bad url'); return { url }; }
      }
    }
  },
  os: { homedir: () => userHome },
  // UXP's fs returns promises when no callback is given
  fs: {
    readFile: (path: string, options: { encoding?: string }) => fsp.readFile(path, options.encoding === 'utf-8' ? 'utf8' : null),
    writeFile: (path: string, data: string, options: { flag?: string }) => fsp.writeFile(path, data, { encoding: 'utf8', flag: options.flag ?? 'w' }),
    mkdir: (path: string, options: { recursive?: boolean }) => fsp.mkdir(path, options)
  }
};

const moduleInternals = Module as unknown as { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const originalLoad = moduleInternals._load;
let bridge: { start(): void; stop(): void; state: string; summary(): string };

const lines: string[] = [];
const recorder: Logger = {
  debug: () => undefined,
  info: (m) => lines.push(m),
  warn: (m) => lines.push(m),
  error: (m) => lines.push(m)
};

beforeAll(() => {
  moduleInternals._load = function (request, parent, isMain) {
    if (Object.hasOwn(stubs, request)) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
  };
  const load = createRequire(join(pluginDir, 'index.js'));
  const { Bridge } = load('./bridge.js') as { Bridge: new () => typeof bridge };
  bridge = new Bridge();
  bridge.start();
});

afterAll(() => {
  bridge.stop();
  moduleInternals._load = originalLoad;
});

function link(overrides: Partial<ReturnType<typeof loadConfig>> = {}): PsLink {
  const config = loadConfig({ home, psPort: 0, psAttachTimeoutMs: 3000, helloTimeoutMs: 1000, idleReleaseMs: 0, requestTimeoutMs: 2000, ...overrides });
  const ps = new PsLink({ ...config, log: recorder, serverVersion: '0' });
  onCleanup(() => ps.close());
  return ps;
}

describe('plugin-ps against the server', () => {
  it('finds the server through photoshop.json, says hello and answers status', async () => {
    const ps = link();
    const status = (await ps.request('status')) as Record<string, any>;
    expect(ps.attached).toMatchObject({ psVersion: '27.10.0', pluginVersion: SERVER_VERSION });
    expect(status).toMatchObject({ pluginVersion: SERVER_VERSION, psVersion: '27.10.0', activeDocumentId: 3, modal: false, idleSeconds: 4 });
    expect(status.documents[0]).toMatchObject({ id: 3, name: 'DSC01234.psd', width: 7008, bitsPerChannel: 'bitDepth16', layerCount: 2 });
    expect(bridge.state).toBe('connected');
    expect(bridge.summary()).toContain('connected to port');
  });

  it('runs a probe in one modal scope and one history step named Claude – …', async () => {
    const ps = link();
    calls.length = 0;
    const result = (await ps.request('batch_play', { descriptors: [{ _obj: 'make' }], documentID: 3, historyName: 'probe "a"' })) as Record<string, any>;
    expect(result.result).toEqual([{ played: 'make' }]);
    expect(calls).toEqual(['modal:Claude – probe \u201Da\u201D', 'suspend:Claude – probe \u201Da\u201D', 'resume:true']);
  });

  it('reports unknown commands and invalid payloads with their codes', async () => {
    const ps = link();
    await expect(ps.request('no_such_command')).rejects.toMatchObject({ code: 'UNKNOWN_COMMAND' });
    await expect(ps.request('batch_play', { descriptors: [] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(ps.request('batch_get', { descriptors: [{ _obj: 'set' }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('refuses a change while the user holds a modal tool (PS_BUSY)', async () => {
    const ps = link();
    photoshopStub.core.getActiveTool = async () => ({ title: 'Crop Tool', isModal: true });
    try {
      await expect(ps.request('batch_play', { descriptors: [{ _obj: 'make' }] })).rejects.toMatchObject({ code: 'PS_BUSY' });
      const status = (await ps.request('status')) as Record<string, any>;
      expect(status).toMatchObject({ modal: true, activeTool: { title: 'Crop Tool', isModal: true } });
    } finally {
      photoshopStub.core.getActiveTool = async () => ({ title: 'Move Tool', isModal: false });
    }
  });

  it('sends its log lines to the server and writes logs/photoshop.log', async () => {
    const ps = link();
    await ps.request('status');
    await ps.request('no_such_command').catch(() => undefined);
    await new Promise((r) => setTimeout(r, 100));
    expect(lines.some((l) => l.includes('[photoshop] warn: no_such_command'))).toBe(true);
    expect(readFileSync(join(home, 'logs', 'photoshop.log'), 'utf8')).toContain('Connected to the Claude server');
  });

  it('goes back to waiting after the server releases it, and reconnects to the next server', async () => {
    const first = link();
    await first.request('status');
    first.close();
    await new Promise((r) => setTimeout(r, 100));
    expect(bridge.state).toBe('waiting');
    const second = link();
    await expect(second.request('status')).resolves.toMatchObject({ psVersion: '27.10.0' });
    expect(bridge.state).toBe('connected');
  });

  it('opens a file by trying the file URL forms, and marks it claimed', async () => {
    const ps = link();
    calls.length = 0;
    psd.path = '';
    try {
      const result = (await ps.request('open', { path: PSD_PATH })) as Record<string, any>;
      expect(calls).toContain('open:file:C:/Pictures/Claude Exports/Set/DSC01234.psd');
      expect(result.document).toMatchObject({ id: 3, claimed: true });
      expect(result.alreadyOpen).toBe(false);
    } finally {
      psd.path = PSD_PATH;
    }
    const again = (await ps.request('open', { path: 'c:/pictures/claude exports/set/dsc01234.psd' })) as Record<string, any>;
    expect(again.alreadyOpen).toBe(true);
  });

  it('adds a Claude layer inside a Claude group at the top, in one history step', async () => {
    const ps = link();
    calls.length = 0;
    const result = (await ps.request('add_layer', { documentID: 3, name: 'dodge', opacity: 50 })) as Record<string, any>;
    expect(calls).toEqual(['modal:Claude – dodge', 'suspend:Claude – dodge', 'group:Claude', 'layer:Claude – dodge', 'resume:true']);
    const layers = result.layers as Array<Record<string, any>>;
    expect(layers.map((l) => [l.name, l.depth, l.claude])).toEqual([
      ['Claude', 0, true], ['Claude – dodge', 1, true], ['User retouch', 0, false], ['Background', 0, false]
    ]);
    expect(layers[3]).toMatchObject({ isBackground: true });
    expect(result.layerID).toBe(layers[1]?.id);
    // A second layer reuses the group
    await ps.request('add_layer', { documentID: 3, name: 'glow' });
    const info = (await ps.request('doc_info', { documentID: 3 })) as Record<string, any>;
    expect(info.layers.filter((l: Record<string, any>) => l.name === 'Claude')).toHaveLength(1);
    expect(info.layers[1]).toMatchObject({ name: 'Claude – glow', depth: 1 });
  });

  it('changes and deletes a layer, and renders "before" with the Claude group hidden then rolled back', async () => {
    const ps = link();
    const info = (await ps.request('doc_info', { documentID: 3 })) as Record<string, any>;
    const glow = info.layers.find((l: Record<string, any>) => l.name === 'Claude – glow');
    const changed = (await ps.request('set_layer', { documentID: 3, layerID: glow.id, opacity: 35, blendMode: 'soft light' })) as Record<string, any>;
    expect(changed.layers.find((l: Record<string, any>) => l.id === glow.id)).toMatchObject({ opacity: 35, blendMode: 'softLight' });
    await expect(ps.request('set_layer', { documentID: 3, layerID: glow.id, blendMode: 'sparkle' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    calls.length = 0;
    const before = (await ps.request('preview', { documentID: 3, before: true })) as Record<string, any>;
    expect(before.before).toBe(true);
    expect(calls).toEqual(['modal:Claude – before preview', 'suspend:Claude – before preview', 'pixels:all:claude-hidden', 'resume:false']);
    const deleted = (await ps.request('delete_layer', { documentID: 3, layerID: glow.id })) as Record<string, any>;
    expect(deleted.layers.some((l: Record<string, any>) => l.id === glow.id)).toBe(false);
    await expect(ps.request('delete_layer', { documentID: 3, layerID: 999 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('saves in place or as a new file, and closes without saving', async () => {
    const ps = link();
    calls.length = 0;
    await ps.request('save', { documentID: 3 });
    await ps.request('save', { documentID: 3, path: PSD_PATH.replace('DSC01234', 'v2'), format: 'psd' });
    expect(calls.filter((c) => c.startsWith('save'))).toEqual(['save', 'saveAs:psd:file:C:/Pictures/Claude Exports/Set/v2.psd']);
    await ps.request('close', { documentID: 3 });
    expect(calls).toContain('close');
  });
});

describe('plugin-ps pixel commands', () => {
  const group = (): string[] => (psd.layers.find((l: StubLayer) => l.name === 'Claude')?.layers ?? []).map((l: StubLayer) => l.name);
  const visibleInGroup = (): boolean => (psd.layers.find((l: StubLayer) => l.name === 'Claude')?.layers ?? []).every((l: StubLayer) => l.visible);

  it('saves a selection as a "Claude – " channel in one history step and returns its mask', async () => {
    const ps = link();
    calls.length = 0;
    played.length = 0;
    const result = (await ps.request('select', { documentID: 3, name: 'sky', kind: 'sky', feather: 30 })) as Record<string, any>;
    expect(played).toEqual(['select', 'selectSky']);
    expect(calls).toEqual(['modal:Claude – select sky', 'suspend:Claude – select sky', 'sel:feather:30', 'sel:save:Claude – sky', 'sel:none', 'resume:true']);
    expect(result.selections).toEqual(['sky']);
    expect(result.mask).toMatchObject({ width: 4, height: 2, componentSize: 8, sourceBounds: { left: 0, top: 0, right: 7008, bottom: 1855 } });
    expect(Buffer.from(result.mask.maskBase64, 'base64')).toEqual(Buffer.from([255, 255, 128, 0, 255, 255, 0, 0]));
  });

  it('combines a new shape with a saved selection through a temporary channel, and rolls back an empty one', async () => {
    const ps = link();
    calls.length = 0;
    await ps.request('select', { documentID: 3, name: 'sky', kind: 'rectangle', bounds: { left: 0, top: 0, right: 2000, bottom: 900 }, mode: 'subtract' });
    expect(calls.slice(2, -2)).toEqual([
      'sel:rect:replace', 'sel:save:Claude – temp selection', 'sel:load:Claude – sky:replace', 'sel:load:Claude – temp selection:diminish',
      'channel:remove:Claude – temp selection', 'sel:saveTo:Claude – sky:replace'
    ]);
    expect(channels.map((c) => c.name)).toEqual(['Claude – sky']);
    calls.length = 0;
    detectNothing = true;
    try {
      await expect(ps.request('select', { documentID: 3, name: 'people', kind: 'subject' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      detectNothing = false;
    }
    expect(calls.at(-1)).toBe('resume:false');
    await expect(ps.request('select', { documentID: 3, name: 'x', kind: 'saved', from: 'nothing' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('brings the document to the front for the scope, then puts back the one the user had in front', async () => {
    const ps = link();
    const app = photoshopStub.app as Record<string, any>;
    const other = { id: 9, name: 'other.psd' };
    let front: Record<string, any> = other;
    const seen: string[] = [];
    app.documents.push(other);
    Object.defineProperty(app, 'activeDocument', {
      configurable: true,
      get: () => front,
      set: (d: Record<string, any>) => {
        seen.push(`front:${d.id}`);
        front = d;
      }
    });
    try {
      await ps.request('select', { documentID: 3, name: 'sky', kind: 'sky' });
      expect(seen).toEqual(['front:3', 'front:9']);
    } finally {
      app.documents.pop();
      Object.defineProperty(app, 'activeDocument', { configurable: true, writable: true, value: psd });
    }
  });

  it('adds a masked adjustment layer at the top of the Claude group', async () => {
    const ps = link();
    calls.length = 0;
    const result = (await ps.request('adjust', {
      documentID: 3,
      layers: [{ name: 'darken sky', kind: 'curves', settings: { points: [[0, 0], [128, 100], [255, 255]], channel: 'composite' }, selection: 'sky', opacity: 70, blendMode: 'luminosity' }]
    })) as Record<string, any>;
    expect(calls).toContain('sel:load:Claude – sky:replace');
    expect(group()).toEqual(['Claude – darken sky', 'Claude – dodge']);
    const layer = result.layers.find((l: Record<string, any>) => l.name === 'Claude – darken sky');
    expect(result.layerIDs).toEqual([layer.id]);
    expect(layer).toMatchObject({ opacity: 70, blendMode: 'luminosity', claude: true, depth: 1 });
    expect(calls.at(-2)).toBe('sel:none');
  });

  it('removes with content-aware on a stamp of the user\'s layers, kept as a patch at the bottom of the group', async () => {
    const ps = link();
    calls.length = 0;
    played.length = 0;
    const result = (await ps.request('remove', {
      documentID: 3, name: 'remove person', method: 'content_aware',
      shape: { kind: 'polygon', points: [{ x: 2733, y: 1495 }, { x: 3854, y: 1495 }, { x: 3854, y: 2383 }], expand: 12 }
    })) as Record<string, any>;
    expect(stampSaw).toEqual([]);
    expect(visibleInGroup()).toBe(true);
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'fill']);
    expect(calls).toEqual(expect.arrayContaining(['sel:polygon:3:replace', 'sel:expand:12', 'sel:inverse', 'clear:Claude – remove person']));
    expect(group()).toEqual(['Claude – darken sky', 'Claude – dodge', 'Claude – remove person']);
    expect(result).toMatchObject({ method: 'content_aware', bounds: { left: 2733, top: 1495, right: 3854, bottom: 2383 } });
  });

  it('puts finishing at the top, replacing the earlier one, and new adjustments just below it', async () => {
    const ps = link();
    calls.length = 0;
    played.length = 0;
    const first = (await ps.request('finish', { documentID: 3, sharpen: { method: 'smart', amount: 80, radius: 1 }, grain: { amount: 4 } })) as Record<string, any>;
    expect(stampSaw).toEqual(['Claude – darken sky', 'Claude – dodge', 'Claude – remove person']);
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'smartSharpen', 'select', 'addNoise']);
    expect(calls).toContain('layer:Claude – grain:neutral');
    expect(group()).toEqual(['Claude – grain', 'Claude – sharpen', 'Claude – darken sky', 'Claude – dodge', 'Claude – remove person']);
    expect(Object.keys(first.layerIDs)).toEqual(['sharpen', 'grain']);
    const again = (await ps.request('finish', { documentID: 3, sharpen: { method: 'high_pass', amount: 60, radius: 2 } })) as Record<string, any>;
    expect(again.replaced).toBe(1);
    expect(group().filter((n) => n === 'Claude – sharpen')).toHaveLength(1);
    expect(again.layers.find((l: Record<string, any>) => l.name === 'Claude – sharpen')).toMatchObject({ blendMode: 'softLight', opacity: 60 });
    await ps.request('adjust', { documentID: 3, layers: [{ name: 'lift shadows', kind: 'levels', settings: { inputBlack: 0, inputWhite: 255, gamma: 1.1 } }] });
    expect(group()).toEqual(['Claude – sharpen', 'Claude – grain', 'Claude – lift shadows', 'Claude – darken sky', 'Claude – dodge', 'Claude – remove person']);
  });

  it('runs Select Sky on a stamp of the photo and its patches once something was removed, then deletes the stamp', async () => {
    const ps = link();
    // A "before" preview hides the group inside a scope Photoshop rolls back; the stub keeps it hidden: show it.
    const claude = psd.layers.find((l: StubLayer) => l.name === 'Claude') as StubLayer;
    claude.visible = true;
    calls.length = 0;
    played.length = 0;
    await ps.request('select', { documentID: 3, name: 'sky', kind: 'sky' });
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'select', 'selectSky']);
    expect(stampSaw).toEqual(['Claude – remove person']);
    expect(calls).toContain('delete:Claude – selection source');
    expect(flat(psd.layers).some((l) => l.name === 'Claude – selection source')).toBe(false);
    expect(visibleInGroup()).toBe(true);
    // With the group hidden, the photo the user sees has no patches: Select Sky reads the photo itself.
    claude.visible = false;
    played.length = 0;
    try {
      await ps.request('select', { documentID: 3, name: 'sky', kind: 'sky' });
    } finally {
      claude.visible = true;
    }
    expect(played).toEqual(['select', 'selectSky']);
  });

  it('removes with Photoshop\'s Remove: keeps its patch layer above the earlier patches and deletes the stamp', async () => {
    const ps = link();
    calls.length = 0;
    played.length = 0;
    await ps.request('remove', { documentID: 3, name: 'remove wire', method: 'remove', selection: 'sky', expand: 12 });
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'select', 'removeButton']);
    expect(calls).toEqual(expect.arrayContaining(['sel:load:Claude – sky:replace', 'sel:expand:12', 'delete:Claude – remove wire']));
    expect(group().slice(-2)).toEqual(['Claude – remove wire', 'Claude – remove person']);
    expect(flat(psd.layers).some((l) => l.name === 'Remove tool edits' || l.name === 'Layer 9')).toBe(false);
    expect(visibleInGroup()).toBe(true);
  });

  it('removes many dust spots in one selection of ellipses and one fill', async () => {
    const ps = link();
    calls.length = 0;
    played.length = 0;
    const ellipses = [
      { left: 100, top: 100, right: 190, bottom: 190 },
      { left: 900, top: 40, right: 990, bottom: 130 },
      { left: 5000, top: 700, right: 5120, bottom: 820 }
    ];
    await ps.request('remove', { documentID: 3, name: 'remove dust', method: 'content_aware', shape: { kind: 'ellipses', ellipses, expand: 10 } });
    expect(calls.filter((c) => c.startsWith('sel:ellipse'))).toEqual(['sel:ellipse:replace', 'sel:ellipse:extend', 'sel:ellipse:extend']);
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'fill']);
    expect(calls).toEqual(expect.arrayContaining(['sel:expand:10', 'clear:Claude – remove dust']));
    expect(group()).toContain('Claude – remove dust');
    await expect(ps.request('remove', { documentID: 3, name: 'remove dust', shape: { kind: 'ellipses', ellipses: [] } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('never asks getPixels for exactly a half or a quarter of the region (Photoshop can return those blank)', async () => {
    const ps = link();
    pixelOptions.length = 0;
    await ps.request('preview', { documentID: 3, size: 1481, bounds: { left: 2769, top: 0, right: 5730, bottom: 2528 } });
    await ps.request('preview', { documentID: 3, size: 1800, bounds: { left: 3000, top: 0, right: 6600, bottom: 1800 } });
    await ps.request('preview', { documentID: 3, size: 1200, bounds: { left: 3000, top: 0, right: 6600, bottom: 1800 } });
    await ps.request('preview', { documentID: 3, size: 4096, bounds: { left: 0, top: 0, right: 3600, bottom: 1800 } });
    expect(pixelOptions.map((o) => o.targetSize)).toEqual([{ width: 1480 }, { width: 1799 }, { width: 1200 }, { width: 3600 }]);
  });
});

describe('plugin-ps Find Distractions', () => {
  const group = (): string[] => (psd.layers.find((l: StubLayer) => l.name === 'Claude')?.layers ?? []).map((l: StubLayer) => l.name);

  it("plays Photoshop's wire removal on a stamp of the photo and its patches, silently, and keeps its layer as the top patch", async () => {
    const ps = link();
    const claude = psd.layers.find((l: StubLayer) => l.name === 'Claude') as StubLayer;
    claude.visible = true;
    calls.length = 0;
    played.length = 0;
    dialogs.length = 0;
    const result = (await ps.request('find_distractions', { documentID: 3, name: 'remove distractions (wires)', kind: 'wires' })) as Record<string, any>;
    expect(played).toEqual(['select', 'mergeVisible', 'set', 'select', 'removeWireDistractors']);
    expect(dialogs.slice(-2)).toEqual(['silent', 'silent']);
    expect(stampSaw.every((name) => name.startsWith('Claude – remove'))).toBe(true);
    expect(calls).toEqual(expect.arrayContaining(['sel:none', 'delete:Claude – distractions source']));
    expect(calls.slice(0, 2)).toEqual(['modal:Claude – remove distractions (wires)', 'suspend:Claude – remove distractions (wires)']);
    expect(calls.at(-1)).toBe('resume:true');
    const names = group();
    const at = names.indexOf('Claude – remove distractions (wires)');
    expect(at).toBeGreaterThan(0);
    expect(names[at - 1]?.startsWith('Claude – remove')).toBe(false);
    expect(names.slice(at).every((n) => n.startsWith('Claude – remove'))).toBe(true);
    expect(flat(psd.layers).some((l) => l.name === 'Remove tool edits' || l.name === 'Claude – distractions source')).toBe(false);
    expect(result).toMatchObject({ kind: 'wires' });
    expect(result.layerID).toBe(flat(psd.layers).find((l) => l.name === 'Claude – remove distractions (wires)')?.id);
    expect(result.layers.some((l: Record<string, any>) => l.name === 'Claude – remove distractions (wires)' && l.claude)).toBe(true);
  });

  it('rolls the step back with NOT_FOUND when Photoshop finds nothing, and refuses an unconfirmed kind', async () => {
    const ps = link();
    calls.length = 0;
    wiresNothing = true;
    try {
      await expect(ps.request('find_distractions', { documentID: 3, name: 'remove distractions (wires) 2', kind: 'wires' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: expect.stringContaining("Couldn't find any wire distractions")
      });
    } finally {
      wiresNothing = false;
    }
    expect(calls).toContain('delete:Claude – distractions source');
    expect(calls.at(-1)).toBe('resume:false');
    expect(group()).not.toContain('Claude – remove distractions (wires) 2');
    played.length = 0;
    await expect(ps.request('find_distractions', { documentID: 3, name: 'remove distractions (people)', kind: 'people' })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(played).toEqual([]);
  });
});
