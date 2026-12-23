// status: versions, open documents, and whether the user is busy in a tool. Read only.
const photoshop = require('photoshop');
const uxp = require('uxp');
const modal = require('../modal.js');
const docs = require('../documents.js');

const app = photoshop.app;

module.exports = {
  status: async function (payload, ctx) {
    const documents = [];
    app.documents.forEach(function (doc) {
      documents.push(docs.describe(doc));
    });
    const active = docs.read(function () { return app.activeDocument ? app.activeDocument.id : null; });
    let tool = null;
    try {
      tool = await photoshop.core.getActiveTool();
    } catch (e) {
      tool = null;
    }
    let idleSeconds = null;
    try {
      idleSeconds = await photoshop.core.getUserIdleTime();
    } catch (e) {
      idleSeconds = null;
    }
    return {
      pluginVersion: ctx.version,
      psVersion: uxp.host.version,
      uiLocale: docs.read(function () { return uxp.host.uiLocale; }),
      activeDocumentId: active,
      documents: documents,
      modal: (await modal.busyWith()) !== null,
      activeTool: tool ? { title: tool.title, isModal: tool.isModal } : null,
      idleSeconds: idleSeconds
    };
  }
};
