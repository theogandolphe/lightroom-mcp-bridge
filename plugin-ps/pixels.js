// Pixel work shared by commands/pixels.js. Everything here runs inside a modal scope opened by the
// command, so a whole tool call is one history step.
// - Saved selections are alpha channels named "Claude – <name>"; Claude only writes or removes channels with that
//   prefix.
// - Claude's layers sit in the "Claude" group in three bands, top to bottom: finishing (sharpen, grain), adjustments
//   (curves, dodge and burn…), patches (remove, extend). A patch is computed from a stamp of the user's layers plus
//   the earlier patches, so adjustments are never baked into it and stay editable above it.
const photoshop = require('photoshop');
const errors = require('./errors.js');
const docs = require('./documents.js');
const D = require('./descriptors.js');

const action = photoshop.action;
const constants = photoshop.constants;
const imaging = photoshop.imaging;

const PREFIX = docs.LAYER_PREFIX;
const TEMP = PREFIX + 'temp selection';
const PATCH = [PREFIX + 'remove', PREFIX + 'extend'];
const FINISH = [PREFIX + 'sharpen', PREFIX + 'grain'];
const SELECTION_MODES = { replace: 'REPLACE', add: 'EXTEND', subtract: 'DIMINISH', intersect: 'INTERSECT' };

function play(descriptors) {
  return action.batchPlay(descriptors, { dialogOptions: 'dontDisplay' });
}

function clean(name) {
  return String(name).replace(/"/g, '”').trim();
}

function layerName(name) {
  const n = clean(name);
  return n.indexOf(PREFIX) === 0 ? n : PREFIX + n;
}

function selectionType(mode) {
  return constants.SelectionType[SELECTION_MODES[mode] || 'REPLACE'];
}

// ---- Saved selections ------------------------------------------------------------------------------------

function findChannel(doc, fullName) {
  let found = null;
  const channels = docs.read(function () { return doc.channels; });
  if (!channels) return null;
  channels.forEach(function (channel) {
    if (!found && docs.read(function () { return channel.name; }) === fullName) found = channel;
  });
  return found;
}

/** Names (without "Claude – ") of Claude's saved selections in this document. */
function savedSelections(doc) {
  const out = [];
  const channels = docs.read(function () { return doc.channels; });
  if (!channels) return out;
  channels.forEach(function (channel) {
    const name = docs.read(function () { return channel.name; }) || '';
    if (name.indexOf(PREFIX) === 0 && name !== TEMP) out.push(name.slice(PREFIX.length));
  });
  return out;
}

function requireChannel(doc, name) {
  const channel = findChannel(doc, layerName(name));
  if (!channel) errors.raise('NOT_FOUND', 'Document ' + doc.id + ' has no saved selection "' + clean(name) + '": ps_select makes one.');
  return channel;
}

function selectionBounds(doc) {
  const b = docs.read(function () { return doc.selection.bounds; });
  if (!b) return null;
  return { left: Math.round(b.left), top: Math.round(b.top), right: Math.round(b.right), bottom: Math.round(b.bottom) };
}

/** The bottom layer of the stack (the photo itself in a file from Lightroom). */
function bottomLayer(doc) {
  return doc.layers[doc.layers.length - 1];
}

/** Replaces the active selection with one shape: {kind, bounds | points | range… | from}. */
async function makeShape(doc, shape) {
  const selection = doc.selection;
  const replace = constants.SelectionType.REPLACE;
  switch (shape.kind) {
    case 'subject':
    case 'sky': {
      // Select Subject / Sky read the active layer only (sampleAllLayers false, as probed). The photo at the bottom
      // still holds what Claude removed (a removed boat's masts left two holes in Select Sky), so once there are
      // patches they read a stamp of the photo and its patches, deleted right after.
      const detect = shape.kind === 'subject' ? D.selectSubject() : D.selectSky();
      if (!hasVisiblePatches(doc)) {
        await play([D.selectLayer(bottomLayer(doc).id), detect]);
        break;
      }
      const source = await stamp(doc, 'selection source', ['patch']);
      try {
        await play([D.selectLayer(source.id), detect]);
      } finally {
        await source.delete();
      }
      break;
    }
    case 'rectangle':
      await selection.selectRectangle(shape.bounds, replace);
      break;
    case 'ellipse':
      await selection.selectEllipse(shape.bounds, replace);
      break;
    case 'ellipses': {
      // Many small areas in one selection (dust spots): one fill for all, so no fill copies a spot into another.
      if (!Array.isArray(shape.ellipses) || shape.ellipses.length === 0) errors.raise('INVALID_PARAMS', 'ellipses must be a non-empty list of bounds.');
      for (let i = 0; i < shape.ellipses.length; i++) {
        await selection.selectEllipse(shape.ellipses[i], i === 0 ? replace : constants.SelectionType.EXTEND);
      }
      break;
    }
    case 'polygon':
      await selection.selectPolygon(shape.points, replace);
      break;
    case 'luminosity':
      // Color Range only searches inside the active selection: start from none.
      await selection.deselect();
      await play([D.luminosityRange(shape.range, shape.fuzziness, { lower: shape.lower, upper: shape.upper })]);
      break;
    case 'saved':
      await selection.load(requireChannel(doc, shape.from), replace);
      break;
    case 'all':
      await selection.selectAll();
      break;
    default:
      errors.raise('INVALID_PARAMS', 'Unknown selection kind: ' + shape.kind + '.');
  }
}

/** invert, expand, contract, feather (pixels), in that order. */
async function refine(doc, shape) {
  const selection = doc.selection;
  if (shape.invert === true) await selection.inverse();
  if (shape.expand > 0) await selection.expand(Math.min(500, Math.round(shape.expand)));
  if (shape.contract > 0) await selection.contract(Math.min(500, Math.round(shape.contract)));
  if (shape.feather > 0) await selection.feather(Math.min(1000, shape.feather));
}

/** Makes and refines a shape; NOT_FOUND when nothing is selected (no subject found, a range that matches nothing). */
async function shapeSelection(doc, shape) {
  await makeShape(doc, shape);
  await refine(doc, shape);
  if (!selectionBounds(doc)) errors.raise('NOT_FOUND', 'The selection is empty (' + shape.kind + ' found nothing): nothing was changed.');
}

/**
 * Builds the selection {name, kind…, mode} and saves it in the channel "Claude – <name>". mode "add", "subtract" or
 * "intersect" combines the new shape with the selection already saved under that name. Leaves it active.
 */
async function saveSelection(doc, payload) {
  await shapeSelection(doc, payload);
  const full = layerName(payload.name);
  const target = findChannel(doc, full);
  const mode = payload.mode || 'replace';
  if (mode !== 'replace') {
    if (!target) errors.raise('NOT_FOUND', 'No saved selection "' + clean(payload.name) + '" to ' + mode + ' to: make it first with mode "replace".');
    const old = findChannel(doc, TEMP);
    if (old) await old.remove();
    await doc.selection.save(TEMP);
    const temp = findChannel(doc, TEMP);
    await doc.selection.load(target, constants.SelectionType.REPLACE);
    await doc.selection.load(temp, selectionType(mode));
    await temp.remove();
    if (!selectionBounds(doc)) errors.raise('NOT_FOUND', 'Nothing is left of "' + clean(payload.name) + '" after ' + mode + ': nothing was changed.');
  }
  if (target) await doc.selection.saveTo(target, constants.SelectionType.REPLACE);
  else await doc.selection.save(full);
  return full;
}

/** Makes the selection for a change: a saved one by name, or an inline shape. */
async function useSelection(doc, payload) {
  if (typeof payload.selection === 'string' && payload.selection !== '') {
    await doc.selection.load(requireChannel(doc, payload.selection), constants.SelectionType.REPLACE);
    await refine(doc, { expand: payload.expand, feather: payload.feather });
  } else if (payload.shape && typeof payload.shape === 'object') {
    await shapeSelection(doc, payload.shape);
  } else {
    return false;
  }
  if (!selectionBounds(doc)) errors.raise('NOT_FOUND', 'The selection is empty: nothing was changed.');
  return true;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 of a byte array (no btoa assumption in UXP). */
function base64(bytes) {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  if (i < bytes.length) {
    const rest = bytes.length - i;
    const n = (bytes[i] << 16) | (rest > 1 ? bytes[i + 1] << 8 : 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (rest > 1 ? B64[(n >> 6) & 63] : '=') + '=';
  }
  return out;
}

/**
 * The active selection as an 8-bit gray mask scaled so the document's long edge is `size` px. Photoshop returns only
 * the selection's bounding box: `sourceBounds` (document pixels) says where it sits.
 */
async function readSelection(doc, size) {
  const landscape = doc.width >= doc.height;
  let result;
  try {
    result = await imaging.getSelection({
      documentID: doc.id,
      sourceBounds: { left: 0, top: 0, right: doc.width, bottom: doc.height },
      targetSize: landscape ? { width: Math.min(size, doc.width) } : { height: Math.min(size, doc.height) }
    });
  } catch (e) {
    errors.raise('NOT_FOUND', 'No selection to read (' + (e && e.message ? e.message : String(e)) + ').');
  }
  const data = result.imageData;
  try {
    const raw = await data.getData({ chunky: true });
    const bytes = new Uint8Array(raw.length);
    const full = data.componentSize === 16 ? 32768 : data.componentSize === 32 ? 1 : 255;
    for (let i = 0; i < raw.length; i++) {
      const v = data.componentSize === 8 ? raw[i] : Math.round((raw[i] / full) * 255);
      bytes[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
    return {
      width: data.width,
      height: data.height,
      componentSize: data.componentSize,
      sourceBounds: result.sourceBounds,
      maskBase64: base64(bytes)
    };
  } finally {
    data.dispose();
  }
}

// ---- Layers in the Claude group ---------------------------------------------------------------------------

/** A Photoshop collection (layers, channels) as a plain array: the collections only promise forEach and indexing. */
function toArray(collection) {
  const out = [];
  if (collection) collection.forEach(function (item) { out.push(item); });
  return out;
}

function children(group) {
  return group ? toArray(docs.read(function () { return group.layers; })) : [];
}

function startsWithAny(name, prefixes) {
  return prefixes.some(function (p) { return name.indexOf(p) === 0; });
}

/** "patch", "finish" or "adjust", from the layer's name. */
function role(layer) {
  const name = docs.read(function () { return layer.name; }) || '';
  if (startsWithAny(name, PATCH)) return 'patch';
  if (startsWithAny(name, FINISH)) return 'finish';
  return 'adjust';
}

function activeLayer(doc) {
  const active = docs.read(function () { return doc.activeLayers; });
  const layer = active && active.length > 0 ? active[0] : null;
  if (!layer) errors.raise('INTERNAL', 'Photoshop gave no active layer after the change.');
  return layer;
}

/** Moves a layer into the Claude group, in the band of its role (see the top of this file). */
async function place(doc, layer, which) {
  const group = await docs.ensureClaudeGroup(doc);
  const inside = children(group).filter(function (l) { return l.id !== layer.id; });
  const P = constants.ElementPlacement;
  const finishes = inside.filter(function (l) { return role(l) === 'finish'; });
  const patches = inside.filter(function (l) { return role(l) === 'patch'; });
  if (which === 'adjust' && finishes.length > 0) layer.move(finishes[finishes.length - 1], P.PLACEAFTER);
  else if (which === 'patch' && patches.length > 0) layer.move(patches[0], P.PLACEBEFORE);
  else if (which === 'patch' && inside.length > 0) layer.move(inside[inside.length - 1], P.PLACEAFTER);
  else layer.move(group, P.PLACEINSIDE);
  return group;
}

/**
 * Hides the layers of the Claude group whose role is not in `keep`, and returns a function that shows them again.
 * Patches are stamped from the user's layers and the earlier patches; finishing from everything but finishing.
 */
function hideClaudeExcept(doc, keep) {
  const group = docs.claudeGroup(doc);
  if (!group) return function () { return undefined; };
  const hidden = [];
  children(group).forEach(function (layer) {
    if (keep.indexOf(role(layer)) < 0 && layer.visible) {
      layer.visible = false;
      hidden.push(layer);
    }
  });
  return function () {
    hidden.forEach(function (layer) { layer.visible = true; });
  };
}

/** Whether the Claude group shows at least one patch (remove, extend) over the photo. */
function hasVisiblePatches(doc) {
  const group = docs.claudeGroup(doc);
  if (!group || !group.visible) return false;
  return children(group).some(function (layer) { return layer.visible && role(layer) === 'patch'; });
}

/** Top-level layers that are visible and not the Claude group. */
function visibleUserLayers(doc) {
  return toArray(doc.layers).filter(function (layer) {
    return layer.visible && !(docs.isGroup(layer) && layer.name === docs.GROUP_NAME);
  });
}

/**
 * A new pixel layer "Claude – <name>" holding what is visible now (Claude's layers outside `keep` hidden). Created just
 * above the bottom layer and left active; the caller places it. A single visible layer is duplicated (stamping needs two).
 */
async function stamp(doc, name, keep) {
  const show = hideClaudeExcept(doc, keep);
  try {
    const group = docs.claudeGroup(doc);
    const claudeVisible = children(group).some(function (l) { return l.visible; });
    const user = visibleUserLayers(doc);
    if (user.length === 1 && !claudeVisible) {
      const copy = await user[0].duplicate();
      copy.name = layerName(name);
      await play([D.selectLayer(copy.id)]);
      return copy;
    }
    await play([D.selectLayer(bottomLayer(doc).id), D.stampVisible(), D.renameActiveLayer(layerName(name))]);
    return activeLayer(doc);
  } finally {
    show();
  }
}

/** Deletes the Claude layers named exactly "Claude – <name>" (a finishing layer is replaced, not stacked). */
function deleteNamed(doc, name) {
  const group = docs.claudeGroup(doc);
  if (!group) return 0;
  const full = layerName(name);
  let count = 0;
  children(group).forEach(function (layer) {
    if (layer.name === full) {
      layer.delete();
      count += 1;
    }
  });
  return count;
}

module.exports = {
  TEMP: TEMP,
  toArray: toArray,
  children: children,
  play: play,
  clean: clean,
  layerName: layerName,
  findChannel: findChannel,
  savedSelections: savedSelections,
  requireChannel: requireChannel,
  selectionBounds: selectionBounds,
  makeShape: makeShape,
  refine: refine,
  shapeSelection: shapeSelection,
  saveSelection: saveSelection,
  useSelection: useSelection,
  readSelection: readSelection,
  base64: base64,
  role: role,
  activeLayer: activeLayer,
  place: place,
  hideClaudeExcept: hideClaudeExcept,
  stamp: stamp,
  deleteNamed: deleteNamed
};
