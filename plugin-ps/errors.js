// Expected errors carry a code from docs/protocol.md (plus PS_BUSY, CANCELLED); anything else becomes INTERNAL.
class BridgeError extends Error {
  constructor(code, message, recoverable) {
    super(message);
    this.code = code;
    this.recoverable = recoverable !== false;
  }
}

function raise(code, message) {
  throw new BridgeError(code, message);
}

/** The error part of a `res` frame. */
function toWire(error) {
  if (error instanceof BridgeError) return { code: error.code, message: error.message, recoverable: error.recoverable };
  const text = error && error.message ? error.message : String(error);
  // Esc or Plugins > Cancel Plugin Command ends executeAsModal; the next call then throws (docs: executeAsModal).
  if (/cancel/i.test(text)) return { code: 'CANCELLED', message: 'The user cancelled the command in Photoshop (Esc).', recoverable: true };
  // executeAsModal refused: another plugin, or (not confirmed) a dialog of the user's is open.
  if (/modal state/i.test(text)) {
    return { code: 'PS_BUSY', message: 'Photoshop is busy (' + text + '). Close the dialog or finish the action in Photoshop, then try again.', recoverable: true };
  }
  return { code: 'INTERNAL', message: text, recoverable: false };
}

module.exports = { BridgeError: BridgeError, raise: raise, toWire: toWire };
