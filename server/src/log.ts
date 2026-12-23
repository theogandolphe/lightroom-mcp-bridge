import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { LogLevel } from './config.js';

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_BYTES = 5 * 1024 * 1024;

export interface Logger {
  debug(message: string, data?: unknown): void;
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
  error(message: string, data?: unknown): void;
}

/**
 * Log to stderr and to <home>/logs/server.log.
 * Never write to stdout: it is the MCP protocol channel.
 */
export function createLogger(home: string | undefined, level: LogLevel): Logger {
  let file: string | undefined;
  if (home) {
    try {
      const dir = join(home, 'logs');
      mkdirSync(dir, { recursive: true });
      file = join(dir, 'server.log');
      try {
        if (statSync(file).size > MAX_BYTES) renameSync(file, `${file}.1`);
      } catch {
        // no file yet
      }
    } catch {
      file = undefined;
    }
  }

  const write = (lvl: LogLevel, message: string, data?: unknown): void => {
    if (ORDER[lvl] < ORDER[level]) return;
    let line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${message}`;
    if (data !== undefined) {
      try {
        line += ` ${data instanceof Error ? (data.stack ?? data.message) : JSON.stringify(data)}`;
      } catch {
        line += ' [non-serializable data]';
      }
    }
    process.stderr.write(`${line}\n`);
    if (file) {
      try {
        appendFileSync(file, `${line}\n`);
      } catch {
        // logging must never bring the server down
      }
    }
  };

  return {
    debug: (m, d) => write('debug', m, d),
    info: (m, d) => write('info', m, d),
    warn: (m, d) => write('warn', m, d),
    error: (m, d) => write('error', m, d)
  };
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {}
};
