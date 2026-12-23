// Developer commands for probing Photoshop, reached only through the server's ps_raw (CLB_DEV_TOOLS=1).
// batch_play runs recorded descriptors (Plugins > Development > Record Action Commands) on a test document, in one
// modal scope and, with documentID, one history step. Every descriptor that works is moved into descriptors.js with
// its probe date before a tool uses it.
const photoshop = require('photoshop');
const errors = require('../errors.js');
const modal = require('../modal.js');

module.exports = {
  batch_play: async function (payload) {
    if (!Array.isArray(payload.descriptors) || payload.descriptors.length === 0) {
      errors.raise('INVALID_PARAMS', '"descriptors" must be a non-empty array of batchPlay descriptors.');
    }
    const started = Date.now();
    const result = await modal.run(function () {
      return photoshop.action.batchPlay(payload.descriptors, { dialogOptions: payload.dialogOptions || 'dontDisplay' });
    }, {
      documentID: typeof payload.documentID === 'number' ? payload.documentID : undefined,
      historyName: payload.historyName || 'probe',
      timeOut: typeof payload.timeOut === 'number' ? payload.timeOut : undefined
    });
    return { result: result, ms: Date.now() - started };
  },

  /** Reads Photoshop state without a modal scope (get descriptors only), to see what a property returns. */
  batch_get: async function (payload) {
    if (!Array.isArray(payload.descriptors) || payload.descriptors.length === 0) {
      errors.raise('INVALID_PARAMS', '"descriptors" must be a non-empty array of "get" descriptors.');
    }
    payload.descriptors.forEach(function (d) {
      if (!d || d._obj !== 'get') errors.raise('INVALID_PARAMS', 'batch_get only runs "get" descriptors; use batch_play for changes.');
    });
    return { result: await photoshop.action.batchPlay(payload.descriptors, {}) };
  },

  /** Whether Photoshop is busy with the user, as modal.js sees it (compare with a dialog open). */
  busy_check: async function () {
    return { busyWith: await modal.busyWith(), isModal: photoshop.core.isModal() };
  }
};
