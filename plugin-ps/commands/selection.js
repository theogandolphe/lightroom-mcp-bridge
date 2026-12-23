// selection_mask: the active selection of a document as an 8-bit gray mask (raw bytes, base64), scaled so the
// document's long edge is `size` px; Photoshop returns only the selection's bounding box (`sourceBounds`). Read only.
const modal = require('../modal.js');
const docs = require('../documents.js');
const px = require('../pixels.js');

module.exports = {
  selection_mask: async function (payload) {
    const doc = docs.get(payload.documentID);
    const size = typeof payload.size === 'number' ? Math.max(64, Math.min(2048, Math.round(payload.size))) : 800;
    const started = Date.now();
    return modal.run(async function () {
      const mask = await px.readSelection(doc, size);
      return Object.assign({ documentID: doc.id }, mask, { ms: Date.now() - started });
    }, { commandName: 'selection mask' });
  }
};
