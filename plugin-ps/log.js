// Log to the UXP Developer Tool console and to logs\photoshop.log in the shared folder. Appends are chained so
// lines never interleave; a failing write is reported once to the console and never stops the plugin.
const fs = require('fs');
const paths = require('./paths.js');

let chain = Promise.resolve();
let dirReady = false;
let writeFailed = false;
let forward = null;

function line(level, message) {
  return new Date().toISOString() + ' ' + level.toUpperCase().padEnd(5) + ' ' + message + '\n';
}

function write(level, message) {
  const text = line(level, message);
  console.log(text.trimEnd());
  if (forward && level !== 'debug') {
    try {
      forward(level, message);
    } catch (e) {
      // the server may be gone; the file still has the line
    }
  }
  chain = chain
    .then(function () {
      if (dirReady) return null;
      return fs.mkdir(paths.logDir, { recursive: true }).then(function () {
        dirReady = true;
      }, function () {
        dirReady = true;
      });
    })
    .then(function () {
      return fs.writeFile(paths.logFile, text, { encoding: 'utf-8', flag: 'a' });
    })
    .catch(function (error) {
      if (!writeFailed) console.log('Claude Bridge: cannot write ' + paths.logFile + ': ' + error);
      writeFailed = true;
    });
}

module.exports = {
  debug: function (message) { write('debug', message); },
  info: function (message) { write('info', message); },
  warn: function (message) { write('warn', message); },
  error: function (message) { write('error', message); },
  /** Also sends each line to the server (set by the bridge while connected, null otherwise). */
  setForward: function (fn) { forward = fn; }
};
