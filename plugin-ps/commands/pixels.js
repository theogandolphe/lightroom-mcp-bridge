// Pixel tools: select, delete_selection, adjust, remove, extend, finish. The server checks that the
// document is Claude's, converts preview fractions to pixels and names the layers; each command here is one modal
// scope and one history step "Claude – <what>", rolled back as a whole when anything in it fails.
const photoshop = require('photoshop');
const errors = require('../errors.js');
const modal = require('../modal.js');
const docs = require('../documents.js');
const px = require('../pixels.js');
const D = require('../descriptors.js');

const app = photoshop.app;
const constants = photoshop.constants;

/** Long commands (Select Subject, Remove, Content-Aware Fill on 33 MP) wait this long for Photoshop's modal state. */
const MODAL_WAIT_MS = 10000;

function requireNumber(payload, key) {
  if (typeof payload[key] !== 'number') errors.raise('INVALID_PARAMS', key + ' (a number) is required.');
  return payload[key];
}

function requireName(payload) {
  if (typeof payload.name !== 'string' || px.clean(payload.name) === '') errors.raise('INVALID_PARAMS', 'name is required.');
  return px.clean(payload.name);
}

function info(doc) {
  return { document: docs.describe(doc), layers: docs.layerTree(doc), selections: px.savedSelections(doc) };
}

/** The adjustment descriptor for a kind and its settings (the server validates and maps them). */
function adjustmentType(kind, s) {
  switch (kind) {
    case 'curves':
      return D.curves(s.points, s.channel);
    case 'levels':
      return D.levels(s.inputBlack, s.inputWhite, s.gamma);
    case 'hue_saturation':
      return D.hueSaturation(s.hue, s.saturation, s.lightness);
    case 'color_balance':
      return D.colorBalance(s.shadows, s.midtones, s.highlights);
    case 'black_and_white':
      return D.blackAndWhite(s.mix);
    case 'selective_color':
      return D.selectiveColor(s.corrections);
    case 'gradient_map':
      return D.gradientMap(s.stops);
    default:
      errors.raise('INVALID_PARAMS', 'Unknown adjustment kind: ' + kind + '.');
  }
  return null;
}

module.exports = {
  /**
   * Builds a selection and saves it as the channel "Claude – <name>"; returns its mask (long edge `size`), its bounds
   * and the document. The selection is not left active.
   */
  select: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const name = requireName(payload);
    const size = typeof payload.size === 'number' ? Math.max(64, Math.min(2048, Math.round(payload.size))) : 800;
    const started = Date.now();
    const out = await modal.run(async function () {
      const channel = await px.saveSelection(doc, payload);
      const bounds = px.selectionBounds(doc);
      const mask = await px.readSelection(doc, size);
      await doc.selection.deselect();
      return { channel: channel, bounds: bounds, mask: mask };
    }, { documentID: doc.id, activate: true, historyName: 'select ' + name, timeOut: MODAL_WAIT_MS });
    return Object.assign(info(doc), out, { ms: Date.now() - started });
  },

  /** Removes the saved selection "Claude – <name>". */
  delete_selection: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const name = requireName(payload);
    const channel = px.requireChannel(doc, name);
    await modal.run(async function () {
      await channel.remove();
    }, { documentID: doc.id, activate: true, historyName: 'delete selection ' + name });
    return info(doc);
  },

  /**
   * Adds adjustment layers in the Claude group (above patches, below finishing), each masked by a saved selection or
   * an inline shape when given: layers [{name, kind, settings, selection? | shape?, expand?, feather?, opacity?,
   * blendMode?}]. All in one history step.
   */
  adjust: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    if (!Array.isArray(payload.layers) || payload.layers.length === 0) errors.raise('INVALID_PARAMS', 'layers must be a non-empty list.');
    const historyName = typeof payload.historyName === 'string' ? payload.historyName : px.clean(payload.layers[0].name);
    const started = Date.now();
    const made = await modal.run(async function () {
      const ids = [];
      for (const spec of payload.layers) {
        const type = adjustmentType(spec.kind, spec.settings || {});
        const masked = await px.useSelection(doc, spec);
        if (!masked) await doc.selection.deselect();
        await px.play([D.makeAdjustmentLayer(px.layerName(requireName(spec)), type)]);
        const layer = px.activeLayer(doc);
        await px.place(doc, layer, 'adjust');
        if (typeof spec.opacity === 'number') layer.opacity = Math.max(0, Math.min(100, spec.opacity));
        if (typeof spec.blendMode === 'string') layer.blendMode = docs.blendMode(spec.blendMode);
        await doc.selection.deselect();
        ids.push(layer.id);
      }
      return ids;
    }, { documentID: doc.id, activate: true, historyName: historyName, timeOut: MODAL_WAIT_MS });
    return Object.assign(info(doc), { layerIDs: made, ms: Date.now() - started });
  },

  /**
   * Removes what is inside a selection (saved, or an inline shape) on a new patch layer "Claude – remove …":
   * method "content_aware" (Edit > Fill, local) or "remove" (Photoshop's Remove, which follows the Remove Tool's
   * Generative AI option). The patch is computed from the user's layers and the earlier patches only.
   */
  remove: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const name = requireName(payload);
    const method = payload.method === 'remove' ? 'remove' : 'content_aware';
    const started = Date.now();
    const out = await modal.run(async function () {
      const stamped = await px.stamp(doc, name, ['patch']);
      if (!(await px.useSelection(doc, payload))) errors.raise('INVALID_PARAMS', 'selection or shape is required.');
      const bounds = px.selectionBounds(doc);
      let patch = stamped;
      if (method === 'remove') {
        const show = px.hideClaudeExcept(doc, ['patch']);
        try {
          await px.play([D.selectLayer(stamped.id), D.remove()]);
        } finally {
          show();
        }
        patch = px.activeLayer(doc);
        if (patch.id === stamped.id) errors.raise('INTERNAL', 'Remove made no layer: nothing was changed.');
        stamped.delete();
        patch.name = px.layerName(name);
      } else {
        await px.play([D.contentAwareFill()]);
        await doc.selection.inverse();
        await stamped.clear();
      }
      await doc.selection.deselect();
      await px.place(doc, patch, 'patch');
      return { layerID: patch.id, bounds: bounds, method: method };
    }, { documentID: doc.id, activate: true, historyName: name, timeOut: MODAL_WAIT_MS });
    return Object.assign(info(doc), out, { ms: Date.now() - started });
  },

  /**
   * Extends the frame on a merged duplicate (a new document, Claude's; the source is not changed): canvas size
   * {width, height, horizontal, vertical}, then Content-Aware Fill of the new strips (document pixels) on a patch
   * layer "Claude – extend …".
   */
  extend: async function (payload) {
    const source = docs.get(requireNumber(payload, 'documentID'));
    const name = requireName(payload);
    const width = requireNumber(payload, 'width');
    const height = requireNumber(payload, 'height');
    if (!Array.isArray(payload.strips) || payload.strips.length === 0) errors.raise('INVALID_PARAMS', 'strips must be a non-empty list.');
    const started = Date.now();
    const copy = await modal.run(async function () {
      await px.play([D.duplicateDocument(source.id, typeof payload.title === 'string' ? payload.title : source.name)]);
      return app.activeDocument;
    }, { commandName: 'duplicate for ' + name, timeOut: MODAL_WAIT_MS });
    if (!copy || copy.id === source.id) errors.raise('INTERNAL', 'Photoshop made no duplicate: nothing was changed.');
    docs.claimed.add(copy.id);
    const layerID = await modal.run(async function () {
      await px.play([D.canvasSize(width, height, payload.horizontal, payload.vertical)]);
      const layer = await px.stamp(copy, name, ['patch']);
      const replace = constants.SelectionType.REPLACE;
      const extend = constants.SelectionType.EXTEND;
      for (let i = 0; i < payload.strips.length; i++) {
        await copy.selection.selectRectangle(payload.strips[i], i === 0 ? replace : extend);
      }
      await px.play([D.selectLayer(layer.id), D.contentAwareFill()]);
      await copy.selection.inverse();
      await layer.clear();
      await copy.selection.deselect();
      await px.place(copy, layer, 'patch');
      return layer.id;
    }, { documentID: copy.id, activate: true, historyName: name, timeOut: MODAL_WAIT_MS });
    return Object.assign(info(copy), { sourceDocumentID: source.id, layerID: layerID, ms: Date.now() - started });
  },

  /**
   * Finishing layers at the top of the Claude group, each replacing the one of the same name: sharpen {method "smart"
   * | "high_pass", amount, radius, noiseReduction} on a stamp of everything below, grain {amount} on a 50 % gray
   * Overlay layer.
   */
  finish: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    if (!payload.sharpen && !payload.grain) errors.raise('INVALID_PARAMS', 'Give sharpen, grain or both.');
    const started = Date.now();
    const out = await modal.run(async function () {
      const made = {};
      let replaced = 0;
      await doc.selection.deselect();
      if (payload.sharpen) {
        const s = payload.sharpen;
        replaced += px.deleteNamed(doc, 'sharpen');
        const layer = await px.stamp(doc, 'sharpen', ['patch', 'adjust']);
        if (s.method === 'high_pass') {
          await px.play([D.highPass(s.radius)]);
          layer.blendMode = docs.blendMode('soft light');
          layer.opacity = Math.max(0, Math.min(100, s.amount));
        } else {
          await px.play([D.smartSharpen(s.amount, s.radius, s.noiseReduction || 0)]);
        }
        await px.place(doc, layer, 'finish');
        made.sharpen = layer.id;
      }
      if (payload.grain) {
        replaced += px.deleteNamed(doc, 'grain');
        const layer = await docs.addPixelLayer(doc, 'grain', { blendMode: 'overlay', fillNeutral: true });
        await px.play([D.selectLayer(layer.id), D.addNoise(payload.grain.amount, true)]);
        await px.place(doc, layer, 'finish');
        made.grain = layer.id;
      }
      return { layerIDs: made, replaced: replaced };
    }, { documentID: doc.id, activate: true, historyName: payload.sharpen && payload.grain ? 'sharpen and grain' : payload.sharpen ? 'sharpen' : 'grain', timeOut: MODAL_WAIT_MS });
    return Object.assign(info(doc), out, { ms: Date.now() - started });
  }
};
