// Command name → function, from the files in commands/ (listed here: UXP cannot list its own files at require time).
// Commands run one at a time, in the order they arrive (Photoshop allows one modal scope anyway).
const errors = require('./errors.js');
const log = require('./log.js');

const groups = [
  require('./commands/status.js'),
  require('./commands/preview.js'),
  require('./commands/documents.js'),
  require('./commands/probe.js'),
  require('./commands/record.js'),
  require('./commands/selection.js'),
  require('./commands/pixels.js'),
  require('./commands/distractions.js')
];

const commands = {};
groups.forEach(function (group) {
  Object.keys(group).forEach(function (name) {
    commands[name] = group[name];
  });
});

let queue = Promise.resolve();

/** Runs one `cmd` frame; resolves with the `res` frame (never rejects). */
function dispatch(message, ctx) {
  const run = function () {
    const fn = commands[message.name];
    if (!fn) {
      log.warn(message.name + ' (' + message.id + ') failed: UNKNOWN_COMMAND');
      return Promise.resolve({ type: 'res', id: message.id, ok: false, error: { code: 'UNKNOWN_COMMAND', message: 'Unknown Photoshop plugin command: ' + message.name, recoverable: false } });
    }
    const started = Date.now();
    return Promise.resolve()
      .then(function () {
        return fn(message.payload || {}, ctx);
      })
      .then(function (result) {
        log.debug(message.name + ' (' + message.id + ') ok in ' + (Date.now() - started) + ' ms');
        return { type: 'res', id: message.id, ok: true, result: result === undefined || result === null ? {} : result };
      }, function (error) {
        const wire = errors.toWire(error);
        log.warn(message.name + ' (' + message.id + ') failed: ' + wire.code + ' ' + wire.message);
        return { type: 'res', id: message.id, ok: false, error: wire };
      });
  };
  const result = queue.then(run, run);
  queue = result.then(function () { return null; }, function () { return null; });
  return result;
}

module.exports = { dispatch: dispatch, names: Object.keys(commands) };
