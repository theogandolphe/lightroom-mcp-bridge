// Documents and layers. The server decides what is allowed (paths in the bridge's folders, Claude's
// documents and layers only); these commands do what they are asked on the document they are given.
const photoshop = require('photoshop');
const uxp = require('uxp');
const errors = require('../errors.js');
const modal = require('../modal.js');
const docs = require('../documents.js');
const px = require('../pixels.js');
const log = require('../log.js');

const app = photoshop.app;

/** File URLs UXP may accept for a Windows path. */
function urlsFor(path) {
  const forward = String(path).replace(/\\/g, '/');
  return ['file:' + forward, 'file:///' + forward, 'file:/' + forward];
}

async function fileEntry(path, create) {
  const lfs = uxp.storage.localFileSystem;
  let last = null;
  for (const url of urlsFor(path)) {
    try {
      const entry = create ? await lfs.createEntryWithUrl(url, { overwrite: false }) : await lfs.getEntryWithUrl(url);
      log.debug((create ? 'create' : 'open') + ' entry from ' + url.slice(0, url.indexOf(':') + 4) + '…');
      return entry;
    } catch (e) {
      last = e;
    }
  }
  errors.raise(create ? 'INVALID_PARAMS' : 'FILE_MISSING', (create ? 'Cannot create ' : 'Cannot open ') + path + ': ' + (last && last.message ? last.message : String(last)));
  return null;
}

function info(doc) {
  return { document: docs.describe(doc), layers: docs.layerTree(doc), selections: px.savedSelections(doc) };
}

function requireNumber(payload, key) {
  if (typeof payload[key] !== 'number') errors.raise('INVALID_PARAMS', key + ' (a number) is required.');
  return payload[key];
}

module.exports = {
  /** A document and its layers, read only. Without documentID: the active document. */
  doc_info: async function (payload) {
    return info(docs.get(payload.documentID));
  },

  /** Opens a file (or finds it already open) and marks it as Claude's. */
  open: async function (payload) {
    if (typeof payload.path !== 'string' || payload.path === '') errors.raise('INVALID_PARAMS', 'path is required.');
    const already = docs.findByPath(payload.path);
    if (already) {
      docs.claimed.add(already.id);
      return Object.assign(info(already), { alreadyOpen: true });
    }
    const entry = await fileEntry(payload.path, false);
    const doc = await modal.run(async function () {
      return app.open(entry);
    }, { commandName: 'open' });
    if (!doc) errors.raise('INTERNAL', 'Photoshop did not open ' + payload.path + '.');
    docs.claimed.add(doc.id);
    return Object.assign(info(doc), { alreadyOpen: false });
  },

  /** Marks a document the user named as Claude's (the server only sends it when they asked). */
  adopt: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    docs.claimed.add(doc.id);
    return info(doc);
  },

  /** Closes a document, discarding unsaved changes (the server refuses unless they were saved or discard was asked). */
  close: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const described = docs.describe(doc);
    await modal.run(async function () {
      doc.closeWithoutSaving();
    }, { commandName: 'close' });
    docs.claimed.delete(described.id);
    return { closed: described };
  },

  /** Saves in place, or as a new PSD / PSB file (never over an existing file), layers kept. */
  save: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const started = Date.now();
    if (typeof payload.path === 'string' && payload.path !== '') {
      const format = payload.format === 'psb' ? 'psb' : 'psd';
      const entry = await fileEntry(payload.path, true);
      await modal.run(async function () {
        await doc.saveAs[format](entry, { layers: true, embedColorProfile: true, maximizeCompatibility: true, alphaChannels: true, annotations: true, spotColor: true }, false);
      }, { commandName: 'save' });
    } else {
      if (!docs.read(function () { return doc.path; })) errors.raise('INVALID_PARAMS', 'This document was never saved: give a path.');
      await modal.run(async function () {
        await doc.save();
      }, { commandName: 'save' });
    }
    return Object.assign(info(doc), { ms: Date.now() - started });
  },

  /** Changes a layer's opacity, blend mode, visibility or name: one history step. */
  set_layer: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const layer = docs.findLayer(doc, requireNumber(payload, 'layerID'));
    await modal.run(async function () {
      if (typeof payload.opacity === 'number') layer.opacity = Math.max(0, Math.min(100, payload.opacity));
      if (typeof payload.blendMode === 'string') layer.blendMode = docs.blendMode(payload.blendMode);
      if (typeof payload.visible === 'boolean') layer.visible = payload.visible;
      if (typeof payload.name === 'string' && payload.name !== '') layer.name = payload.name.replace(/"/g, '”');
    }, { documentID: doc.id, historyName: 'layer ' + (payload.name || layer.name) });
    return info(doc);
  },

  /** Deletes a layer (or group with its content): one history step. */
  delete_layer: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    const layer = docs.findLayer(doc, requireNumber(payload, 'layerID'));
    const name = layer.name;
    await modal.run(async function () {
      layer.delete();
    }, { documentID: doc.id, historyName: 'delete ' + name });
    return info(doc);
  },

  /** A new empty pixel layer "Claude – <name>" in the Claude group (base of the pixel tools; tests and probes). */
  add_layer: async function (payload) {
    const doc = docs.get(requireNumber(payload, 'documentID'));
    if (typeof payload.name !== 'string' || payload.name === '') errors.raise('INVALID_PARAMS', 'name is required.');
    const created = await modal.run(async function () {
      const layer = await docs.addPixelLayer(doc, payload.name, payload);
      return layer.id;
    }, { documentID: doc.id, historyName: payload.name });
    return Object.assign(info(doc), { layerID: created });
  }
};
