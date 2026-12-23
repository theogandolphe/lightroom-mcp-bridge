// Find Distractions: Photoshop's own detection and removal of wires and cables (Remove Tool > Find
// distractions), on a new patch layer "Claude – remove distractions (…)" at the bottom of the Claude group, in one
// history step. Photoshop does not say where it removed anything: the server compares renders before and after.
// - The detection reads one layer: a temporary stamp of the photo and the visible patches (the earlier removals), so
//   adjustments and finishing are not baked in and what was already removed is not removed again. The stamp is deleted.
// - Photoshop writes its fills on a new layer "Remove tool edits" above the stamp (outputToNewLayer); it is renamed and
//   moved into the patch band. The photo and the user's layers are never painted on.
// - Played with dialog option "silent": an error comes back as a result instead of an alert that would wait for the user.
const photoshop = require('photoshop');
const errors = require('../errors.js');
const log = require('../log.js');
const modal = require('../modal.js');
const docs = require('../documents.js');
const px = require('../pixels.js');
const D = require('../descriptors.js');

/** Wires on 33 MP took 30 s; the modal wait only covers Photoshop being busy when the command starts. */
const MODAL_WAIT_MS = 10000;

/** What each kind plays, and its words for the messages. */
const KINDS = {
  wires: { descriptor: D.removeWires, what: 'wires and cables' }
};

/**
 * Plays descriptors silently and raises when Photoshop answers one of them with an error: "Couldn't find any …" is
 * NOT_FOUND (nothing to remove), anything else LR_ERROR with Photoshop's message.
 */
async function playChecked(descriptors) {
  const results = await photoshop.action.batchPlay(descriptors, { dialogOptions: 'silent' });
  (results || []).forEach(function (r) {
    if (r && r._obj === 'error') {
      const message = String(r.message || 'Photoshop refused the command.') + (r.result !== undefined ? ' (' + r.result + ')' : '');
      if (/couldn.?t find any|no distractors|no pixels/i.test(message)) errors.raise('NOT_FOUND', message);
      errors.raise('LR_ERROR', message);
    }
  });
  return results;
}

module.exports = {
  /**
   * {documentID, name, kind "wires"}: runs Find Distractions for that kind on the photo and its patches; returns the
   * document info, the new layer's id and the time Photoshop took. NOT_FOUND (nothing changed, the step rolled back)
   * when Photoshop finds nothing.
   */
  find_distractions: async function (payload) {
    if (typeof payload.documentID !== 'number') errors.raise('INVALID_PARAMS', 'documentID (a number) is required.');
    const doc = docs.get(payload.documentID);
    if (typeof payload.name !== 'string' || px.clean(payload.name) === '') errors.raise('INVALID_PARAMS', 'name is required.');
    const name = px.clean(payload.name);
    const kind = KINDS[payload.kind];
    if (!kind) errors.raise('INVALID_PARAMS', 'kind must be "wires" (people is not confirmed yet), got ' + JSON.stringify(payload.kind) + '.');
    const started = Date.now();
    const out = await modal.run(async function () {
      await doc.selection.deselect();
      const source = await px.stamp(doc, 'distractions source', ['patch']);
      let patch = null;
      try {
        const ran = Date.now();
        await playChecked([D.selectLayer(source.id), kind.descriptor()]);
        log.info('find_distractions: ' + kind.what + ' in ' + (Date.now() - ran) + ' ms');
        patch = px.activeLayer(doc);
      } finally {
        source.delete();
      }
      if (!patch || patch.id === source.id) errors.raise('NOT_FOUND', 'Photoshop found no ' + kind.what + ' to remove: nothing was changed.');
      patch.name = px.layerName(name);
      await px.place(doc, patch, 'patch');
      return { layerID: patch.id, kind: payload.kind };
    }, { documentID: doc.id, activate: true, historyName: name, timeOut: MODAL_WAIT_MS });
    return Object.assign({ document: docs.describe(doc), layers: docs.layerTree(doc), selections: px.savedSelections(doc) }, out, { ms: Date.now() - started });
  }
};
