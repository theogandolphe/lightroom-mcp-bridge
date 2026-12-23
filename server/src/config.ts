import { homedir } from 'node:os';
import { join } from 'node:path';

export const SERVER_NAME = 'claude-lightroom-bridge';
/** Same number as server/package.json and the plugin's Config.lua and Info.lua (server/test/version.test.ts). */
export const SERVER_VERSION = '0.12.1';
export const PROTOCOL_VERSION = 1;

export interface Config {
  /** Folder shared with the plugin: bridge.json, logs, previews. */
  home: string;
  /** Max duration of a command (the Claude app cuts off around 60 s). */
  requestTimeoutMs: number;
  connectTimeoutMs: number;
  helloTimeoutMs: number;
  /** Pause between opening the command port and the response port. */
  socketGapMs: number;
  heartbeatMs: number;
  maxMissedHeartbeats: number;
  /** Releases the connection after this long without a command. */
  idleReleaseMs: number;
  /** How long a tool waits for a long Lightroom computation (AI Denoise) before it answers "still running". */
  longWaitMs: number;
  /** Port the server listens on for the Photoshop plugin (a UXP plugin can only connect out). 0 = chosen by the system. */
  psPort: number;
  /** How long a Photoshop call waits for the plugin to connect once the server listens. */
  psAttachTimeoutMs: number;
  /** Keep the per-photo undo record (two reads around each Develop write). `CLB_UNDO=0` turns it off. */
  undo: boolean;
  /** Refuse a Develop write that grades a PSD or TIFF (crop, vignette and grain pass). `CLB_RENDERED_GUARD=0` turns it off. */
  renderedGuard: boolean;
  logLevel: LogLevel;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function defaultHome(): string {
  return process.env.CLB_HOME && process.env.CLB_HOME !== ''
    ? process.env.CLB_HOME
    : join(homedir(), '.claude-lightroom-bridge');
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const level = process.env.CLB_LOG_LEVEL;
  return {
    home: defaultHome(),
    requestTimeoutMs: intFromEnv('CLB_REQUEST_TIMEOUT_MS', 40_000),
    connectTimeoutMs: intFromEnv('CLB_CONNECT_TIMEOUT_MS', 3_000),
    helloTimeoutMs: intFromEnv('CLB_HELLO_TIMEOUT_MS', 5_000),
    socketGapMs: intFromEnv('CLB_SOCKET_GAP_MS', 300),
    heartbeatMs: intFromEnv('CLB_HEARTBEAT_MS', 2_000),
    maxMissedHeartbeats: intFromEnv('CLB_MAX_MISSED_HEARTBEATS', 3),
    idleReleaseMs: intFromEnv('CLB_IDLE_RELEASE_MS', 600_000),
    longWaitMs: intFromEnv('CLB_LONG_WAIT_MS', 50_000),
    psPort: intFromEnv('CLB_PS_PORT', 47623),
    psAttachTimeoutMs: intFromEnv('CLB_PS_ATTACH_TIMEOUT_MS', 5_000),
    undo: process.env.CLB_UNDO !== '0',
    renderedGuard: process.env.CLB_RENDERED_GUARD !== '0',
    logLevel: level === 'debug' || level === 'warn' || level === 'error' ? level : 'info',
    ...overrides
  };
}
