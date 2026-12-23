// Every change goes through run(): refused while the user is in a dialog or a tool (PS_BUSY), then one executeAsModal
// scope and, when a document is given, one history step named "Claude – <action>" (suspendHistory / resumeHistory).
// core.endModalToolState is never called: it would commit or cancel the user's own tool.
const photoshop = require('photoshop');
const errors = require('./errors.js');

const core = photoshop.core;

/** What keeps Photoshop busy with the user, or null. */
async function busyWith() {
  let tool = null;
  try {
    tool = await core.getActiveTool();
  } catch (e) {
    tool = null;
  }
  if (core.isModal()) return 'another command is running';
  if (tool && tool.isModal) return 'the tool "' + (tool.title || '?') + '" is in use';
  return null;
}

async function assertFree() {
  const busy = await busyWith();
  if (busy) {
    errors.raise('PS_BUSY', 'Photoshop is busy: ' + busy + '. Finish or cancel it in Photoshop, then try again.');
  }
}

/**
 * Runs fn(executionContext) in a modal scope. options.documentID + options.historyName: one history step.
 * options.rollback: undo everything fn did when it ends (resumeHistory with commit false), e.g. hide the Claude group
 * for a "before" render. Never use '"' in a history name (kept from the Lightroom rule).
 */
async function run(fn, options) {
  const opts = options || {};
  await assertFree();
  const name = 'Claude – ' + String(opts.historyName || opts.commandName || 'command').replace(/"/g, '”');
  // executeAsModal rethrows its own Error: keep ours so its code (NOT_FOUND…) reaches the server (2026-12-05).
  let raised = null;
  const keep = async function (executionContext) {
    try {
      return await scope(executionContext);
    } catch (e) {
      if (e instanceof errors.BridgeError) raised = e;
      throw e;
    }
  };
  const scope = async function (executionContext) {
    if (opts.documentID === undefined || opts.documentID === null) return fn(executionContext);
    const restore = opts.activate === true ? activate(opts.documentID) : null;
    const host = executionContext.hostControl;
    try {
      const suspension = await host.suspendHistory({ documentID: opts.documentID, name: name });
      let ok = false;
      try {
        const result = await fn(executionContext);
        ok = true;
        return result;
      } finally {
        await host.resumeHistory(suspension, ok && opts.rollback !== true);
      }
    } finally {
      if (restore) restore();
    }
  };
  try {
    return await core.executeAsModal(keep, { commandName: name, timeOut: opts.timeOut || 2000 });
  } catch (e) {
    throw raised || e;
  }
}

/**
 * Recorded descriptors (Select Subject, Color Range, Remove, fills…) act on the active document, whatever document
 * the command names (2026-12-05: Color Range on doc 76 ran on the extension in front and found nothing). options.activate
 * brings the document to the front for the scope; the returned function puts back the one that was in front.
 */
function activate(documentID) {
  const app = photoshop.app;
  const before = app.activeDocument;
  if (before && before.id === documentID) return null;
  let target = null;
  app.documents.forEach(function (d) {
    if (d.id === documentID) target = d;
  });
  if (!target) errors.raise('NOT_FOUND', 'No open document with id ' + documentID + '.');
  app.activeDocument = target;
  return function () {
    let still = false;
    app.documents.forEach(function (d) {
      if (before && d.id === before.id) still = true;
    });
    if (still) app.activeDocument = before;
  };
}

module.exports = { busyWith: busyWith, assertFree: assertFree, run: run };
