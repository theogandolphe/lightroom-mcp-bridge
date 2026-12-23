/** Error codes: see docs/protocol.md. */
export type LrErrorCode =
  | 'LR_NOT_RUNNING'
  | 'PLUGIN_TIMEOUT'
  | 'DISCONNECTED'
  | 'BAD_TOKEN'
  | 'BUSY'
  | 'UNKNOWN_COMMAND'
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'NOT_DEVELOP'
  | 'FILE_MISSING'
  | 'CATALOG_BUSY'
  | 'TIMEOUT'
  | 'RELOAD_NEEDED'
  | 'INTERNAL'
  | 'PROTOCOL';

export class LrError extends Error {
  readonly code: LrErrorCode | string;
  readonly recoverable: boolean;

  constructor(code: LrErrorCode | string, message: string, recoverable = true) {
    super(message);
    this.name = 'LrError';
    this.code = code;
    this.recoverable = recoverable;
  }
}

export const messages = {
  notRunning: (detail?: string) =>
    'Lightroom Classic is not open, or the Claude Bridge is not started in Lightroom' +
    (detail ? ` (${detail})` : '') +
    '. Open Lightroom; if the problem persists, use File > Plug-in Extras > Claude Bridge > Start bridge.',
  pluginTimeout: (command: string, ms: number) =>
    `The Lightroom plugin is not responding (command "${command}", ${Math.round(ms / 1000)} s). ` +
    'Lightroom may be busy: a dialog is open, the Plug-in Manager is open, or a long operation is running.',
  helloTimeout: () =>
    'The Lightroom plugin does not answer the connection. Another client (Claude app or Claude Code) may already be connected, ' +
    'or Lightroom is blocked by a dialog.',
  badToken: () =>
    'The plugin rejected the connection token. Restart the bridge in Lightroom (File > Plug-in Extras > Claude Bridge > Stop bridge, then Start bridge) and try again.',
  busy: () =>
    'Another client is already connected to the bridge (Claude app or Claude Code). Close the other session or wait for it to be released (10 min of inactivity).',
  disconnected: () =>
    'The connection to Lightroom was lost (Lightroom closed or plugin reloaded). Try again: reconnection is automatic.'
};

export function toLrError(error: unknown): LrError {
  if (error instanceof LrError) return error;
  if (error instanceof Error) return new LrError('INTERNAL', error.message, false);
  return new LrError('INTERNAL', String(error), false);
}
