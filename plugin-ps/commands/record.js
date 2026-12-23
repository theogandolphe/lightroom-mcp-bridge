// Probe recorder: listens to Photoshop's notifications while the user does an action by hand once
// (Select > Subject, Edit > Content-Aware Fill, Remove Tool > Find distractions…), so the exact batchPlay descriptor
// can be read and written into descriptors.js. Read only: it listens, it never plays anything. Each captured
// notification is also written to logs\photoshop.log, so it survives the server going away.
// Photoshop 27.11.1 refuses a listener on 'all' ("Registering for 'all' events is not allowed", 2026-12-06): events
// are named, by default the Remove Tool's.
const photoshop = require('photoshop');
const errors = require('../errors.js');
const log = require('../log.js');

const action = photoshop.action;

/** Event names from Photoshop's action terminology (Photoshop.exe), plus what usually follows them. */
const DEFAULT_EVENTS = [
  'removeWireDistractors', 'findPeopleDistractors', 'selectPeopleDistractors', 'findGeneralDistractors',
  'removeReflectionsDistractors', 'removeButton', 'select', 'set', 'make', 'delete', 'fill'
];
/** Longest descriptor text written to the log. */
const LOG_CHARS = 4000;

let recording = null;

async function stopListening() {
  if (!recording) return [];
  const current = recording;
  recording = null;
  try {
    await action.removeNotificationListener(current.events, current.listener);
  } catch (e) {
    log.warn('record: removeNotificationListener failed: ' + (e && e.message ? e.message : String(e)));
  }
  return current.captured;
}

module.exports = {
  /** Starts recording the notifications of `events` (default: the Remove Tool's). Replaces a recording in progress. */
  record_start: async function (payload) {
    await stopListening();
    const events = Array.isArray(payload.events) && payload.events.length > 0 ? payload.events.map(String) : DEFAULT_EVENTS.slice();
    if (events.indexOf('all') >= 0) errors.raise('INVALID_PARAMS', "Photoshop refuses a listener on 'all': name the events.");
    const captured = [];
    const listener = function (eventName, descriptor) {
      if (captured.length >= 200) return;
      captured.push({ at: new Date().toISOString(), event: eventName, descriptor: descriptor });
      let text = '';
      try {
        text = JSON.stringify(descriptor);
      } catch (e) {
        text = String(descriptor);
      }
      log.info('record: ' + eventName + ' ' + (text.length > LOG_CHARS ? text.slice(0, LOG_CHARS) + '…' : text));
    };
    await action.addNotificationListener(events, listener);
    recording = { events: events, listener: listener, captured: captured, startedAt: Date.now() };
    log.info('record: listening to ' + events.join(', '));
    return { recording: true, events: events };
  },

  /** What was recorded so far, without stopping. */
  record_peek: async function () {
    if (!recording) errors.raise('NOT_FOUND', 'No recording in progress: call record_start first.');
    return { events: recording.events, captured: recording.captured, seconds: Math.round((Date.now() - recording.startedAt) / 1000) };
  },

  /** Stops recording and returns every captured notification (event name and descriptor). */
  record_stop: async function () {
    const captured = await stopListening();
    return { captured: captured };
  }
};
