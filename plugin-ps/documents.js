// Documents and layers: lookup, descriptions, and which documents and layers are Claude's.
// - A document is Claude's when the bridge opened it in this Photoshop session (`open`), or the user named it (`adopt`).
//   The server also accepts documents whose file is in the bridge's export folder (it knows that folder).
// - A layer is Claude's when it is the top-level group "Claude", inside it, or named "Claude – …".
//   The user's layers and the background are never changed: the server checks `claude` before set_layer / delete_layer.
const photoshop = require('photoshop');
const errors = require('./errors.js');

const app = photoshop.app;
const constants = photoshop.constants;

const GROUP_NAME = 'Claude';
const LAYER_PREFIX = 'Claude – ';

/** Ids of the documents opened by the bridge or named by the user, for as long as Photoshop (and the plugin) run. */
const claimed = new Set();

function read(fn) {
  try {
    const value = fn();
    return value === undefined ? null : value;
  } catch (e) {
    return null;
  }
}

function list() {
  const out = [];
  app.documents.forEach(function (doc) {
    out.push(doc);
  });
  return out;
}

function find(id) {
  let found = null;
  list().forEach(function (doc) {
    if (doc.id === id) found = doc;
  });
  return found;
}

/** The document with this id, or the active one when id is not a number; NOT_FOUND otherwise. */
function get(id) {
  if (typeof id !== 'number') {
    const active = read(function () { return app.activeDocument; });
    if (!active) errors.raise('NOT_FOUND', 'No document is open in Photoshop.');
    return active;
  }
  const doc = find(id);
  if (!doc) errors.raise('NOT_FOUND', 'No open Photoshop document has the id ' + id + ' (it was closed?). ps_status lists the open documents.');
  return doc;
}

function samePath(a, b) {
  const norm = function (p) { return String(p || '').replace(/\//g, '\\').toLowerCase(); };
  return norm(a) !== '' && norm(a) === norm(b);
}

function findByPath(path) {
  let found = null;
  list().forEach(function (doc) {
    if (samePath(read(function () { return doc.path; }), path)) found = doc;
  });
  return found;
}

function describe(doc) {
  return {
    id: doc.id,
    name: read(function () { return doc.name; }),
    title: read(function () { return doc.title; }),
    path: read(function () { return doc.path || null; }),
    width: read(function () { return doc.width; }),
    height: read(function () { return doc.height; }),
    resolution: read(function () { return doc.resolution; }),
    bitsPerChannel: read(function () { return String(doc.bitsPerChannel); }),
    mode: read(function () { return String(doc.mode); }),
    colorProfileName: read(function () { return doc.colorProfileName; }),
    saved: read(function () { return doc.saved; }),
    layerCount: read(function () { return doc.layers.length; }),
    claimed: claimed.has(doc.id)
  };
}

function isGroup(layer) {
  return String(read(function () { return layer.kind; })) === String(constants.LayerKind.GROUP);
}

/** Every layer, top to bottom, groups before their content, with depth, parent and the `claude` mark. */
function layerTree(doc) {
  const out = [];
  function walk(layers, depth, parentID, insideClaude) {
    layers.forEach(function (layer) {
      const name = read(function () { return layer.name; }) || '';
      const group = isGroup(layer);
      const claudeGroup = group && depth === 0 && name === GROUP_NAME;
      const claude = insideClaude || claudeGroup || name.indexOf(LAYER_PREFIX) === 0;
      out.push({
        id: layer.id,
        name: name,
        kind: String(read(function () { return layer.kind; })),
        depth: depth,
        parentID: parentID,
        visible: read(function () { return layer.visible; }),
        opacity: read(function () { return layer.opacity; }),
        blendMode: String(read(function () { return layer.blendMode; })),
        isBackground: read(function () { return layer.isBackgroundLayer; }) === true,
        locked: read(function () { return layer.locked; }) === true,
        claude: claude
      });
      if (group) walk(read(function () { return layer.layers; }) || [], depth + 1, layer.id, claude);
    });
  }
  walk(doc.layers, 0, null, false);
  return out;
}

function findLayer(doc, id) {
  let found = null;
  function walk(layers) {
    layers.forEach(function (layer) {
      if (found) return;
      if (layer.id === id) {
        found = layer;
        return;
      }
      if (isGroup(layer)) walk(read(function () { return layer.layers; }) || []);
    });
  }
  walk(doc.layers);
  if (!found) errors.raise('NOT_FOUND', 'Document ' + doc.id + ' has no layer with the id ' + id + '. ps_list_layers lists them.');
  return found;
}

/** The top-level "Claude" group, or null. */
function claudeGroup(doc) {
  let found = null;
  doc.layers.forEach(function (layer) {
    if (!found && isGroup(layer) && layer.name === GROUP_NAME) found = layer;
  });
  return found;
}

/** The "Claude" group, created at the top of the stack when missing. Inside a modal scope. */
async function ensureClaudeGroup(doc) {
  let group = claudeGroup(doc);
  if (!group) group = await doc.createLayerGroup({ name: GROUP_NAME });
  const top = doc.layers[0];
  if (top && top.id !== group.id) group.move(top, constants.ElementPlacement.PLACEBEFORE);
  return group;
}

/** A new empty pixel layer "Claude – <name>" in the Claude group. Inside a modal scope. */
async function addPixelLayer(doc, name, options) {
  const opts = options || {};
  const group = await ensureClaudeGroup(doc);
  const create = { name: LAYER_PREFIX + String(name).replace(/"/g, '”') };
  if (typeof opts.opacity === 'number') create.opacity = opts.opacity;
  if (opts.blendMode) create.blendMode = blendMode(opts.blendMode);
  if (opts.fillNeutral === true) create.fillNeutral = true;
  const layer = await doc.createPixelLayer(create);
  layer.move(group, constants.ElementPlacement.PLACEINSIDE);
  return layer;
}

/** Photoshop's BlendMode constant from its name ("SOFTLIGHT", "softLight" or "soft light"). */
function blendMode(name) {
  const key = String(name).replace(/[\s_-]/g, '').toUpperCase();
  const value = constants.BlendMode[key];
  if (value === undefined) errors.raise('INVALID_PARAMS', 'Unknown blend mode: ' + name + '.');
  return value;
}

module.exports = {
  GROUP_NAME: GROUP_NAME,
  LAYER_PREFIX: LAYER_PREFIX,
  claimed: claimed,
  read: read,
  list: list,
  find: find,
  get: get,
  findByPath: findByPath,
  describe: describe,
  isGroup: isGroup,
  layerTree: layerTree,
  findLayer: findLayer,
  claudeGroup: claudeGroup,
  ensureClaudeGroup: ensureClaudeGroup,
  addPixelLayer: addPixelLayer,
  blendMode: blendMode
};
