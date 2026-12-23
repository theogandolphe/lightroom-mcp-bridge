import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { PROTOCOL_VERSION, type Config } from '../config.js';
import type { Logger } from '../log.js';
import { readBridgeInfo } from './discovery.js';
import { LrError, messages, toLrError } from './errors.js';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const RETRY_DELAY_MS = 150;

/**
 * The plugin JSON (rxi/json.lua) encodes an empty Lua table as `[]`: a command result is
 * always an object, so a top-level `[]` result means `{}`.
 */
function normalizeResult(value: unknown): unknown {
  if (Array.isArray(value) && value.length === 0) return {};
  return value ?? null;
}

export type ConnectionState = 'idle' | 'connecting' | 'ready';

export interface SessionInfo {
  session: string;
  pluginVersion?: string;
  lrVersion?: string;
  protocol?: number;
  receivePort: number;
  sendPort: number;
  connectedAt: string;
}

export interface LrClientOptions
  extends Pick<
    Config,
    | 'home'
    | 'requestTimeoutMs'
    | 'connectTimeoutMs'
    | 'helloTimeoutMs'
    | 'socketGapMs'
    | 'heartbeatMs'
    | 'maxMissedHeartbeats'
    | 'idleReleaseMs'
  > {
  log: Logger;
  clientName: string;
  clientVersion: string;
}

interface Pending {
  name: string;
  resolve: (value: unknown) => void;
  reject: (error: LrError) => void;
  timer: NodeJS.Timeout;
}

/**
 * What a listener of the client hears: a command about to go out, the end of that command (answer, error or
 * timeout), and each new connection (`again`: not this client's first one, so another client may have used Lightroom
 * in between; `restarted`: the plugin's token changed since the last one, so Lightroom or the plugin started again).
 */
export type CommandEvent =
  | { phase: 'send'; name: string; payload: Record<string, unknown> }
  | { phase: 'settle'; name: string; payload: Record<string, unknown>; ok: boolean }
  | { phase: 'connected'; again: boolean; restarted: boolean };

/** A function put around every command (`LrClient.intercept`): `next` sends the command and gives its answer. */
export type Interceptor = (name: string, payload: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>;

interface WireResponse {
  type: 'res';
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string; recoverable?: boolean };
}

/**
 * The error of a plugin response. A plugin whose Errors.lua does not know a code yet (it is a plugin root file,
 * loaded only on Reload Plug-in) reports it as INTERNAL with the text "CLB:CODE:message": the code is read back here.
 */
export function pluginError(error: { code?: string; message?: string; recoverable?: boolean } | undefined): LrError {
  const code = error?.code ?? 'INTERNAL';
  const message = error?.message ?? 'Unknown error returned by the plugin.';
  const raised = code === 'INTERNAL' ? /^CLB:([A-Z_]+):([\s\S]*)$/.exec(message) : null;
  if (raised?.[1] && raised[2] !== undefined) return new LrError(raised[1], raised[2], true);
  return new LrError(code, message, error?.recoverable ?? true);
}

/**
 * TCP client for the ClaudeBridge plugin.
 *
 * - Two sockets: commands (plugin in `receive` mode) and responses (plugin in `send` mode).
 * - Connects on demand, released after `idleReleaseMs` without a command.
 * - Heartbeat: `maxMissedHeartbeats` unanswered pings → reconnect on the next call.
 *   Missed pings do not count while a command is running (the plugin may be busy).
 */
export class LrClient {
  private state: ConnectionState = 'idle';
  private cmd: Socket | undefined;
  private evt: Socket | undefined;
  private connecting: Promise<void> | undefined;
  private readonly pending = new Map<string, Pending>();
  private seq = 0;
  private token: string | undefined;
  private readonly sessionId = `s-${randomUUID()}`;
  private sessionInfo: SessionInfo | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  private missed = 0;
  private pingInFlight = false;
  private idleTimer: NodeJS.Timeout | undefined;
  private generation = 0;
  private lastErrorValue: LrError | undefined;
  /** Token of the last successful connection: a new one means the plugin started again. */
  private knownToken: string | undefined;
  private readonly listeners = new Set<(event: CommandEvent) => void>();
  private interceptor: Interceptor | undefined;

  constructor(private readonly opts: LrClientOptions) {}

  /** Follows every command sent through `request` (the render cache drops what a write changes). Returns the unsubscribe. */
  onEvent(listener: (event: CommandEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Puts one function around every command sent through `request` (the undo record reads a photo before and after
   * each write). It gets the command and `next`, which sends it; commands it sends itself come back through it.
   */
  intercept(interceptor: Interceptor | undefined): void {
    this.interceptor = interceptor;
  }

  private emit(event: CommandEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.opts.log.warn('A command listener failed', toLrError(error).message);
      }
    }
  }

  get connectionState(): ConnectionState {
    return this.state;
  }

  get session(): SessionInfo | undefined {
    return this.sessionInfo;
  }

  get lastError(): LrError | undefined {
    return this.lastErrorValue;
  }

  /** Sends a command to the plugin and waits for its response. Connects if needed. */
  async request<T = unknown>(
    name: string,
    payload: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {}
  ): Promise<T> {
    if (!this.interceptor) return this.dispatch<T>(name, payload, options);
    return (await this.interceptor(name, payload, () => this.dispatch(name, payload, options))) as T;
  }

  private async dispatch<T = unknown>(name: string, payload: Record<string, unknown>, options: { timeoutMs?: number }): Promise<T> {
    this.emit({ phase: 'send', name, payload });
    let ok = false;
    try {
      await this.ensureConnected();
      try {
        const result = (await this.send(name, payload, options.timeoutMs ?? this.opts.requestTimeoutMs)) as T;
        ok = true;
        return result;
      } finally {
        this.armIdle();
      }
    } finally {
      this.emit({ phase: 'settle', name, payload, ok });
    }
  }

  /** Connects without sending a command (useful for diagnostics). */
  async connect(): Promise<void> {
    await this.ensureConnected();
    this.armIdle();
  }

  /** Closes the connection cleanly (sends `bye`). */
  close(): void {
    this.release('server shutting down');
  }

  private ensureConnected(): Promise<void> {
    if (this.state === 'ready') return Promise.resolve();
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = undefined;
      });
    }
    return this.connecting;
  }

  private async doConnect(): Promise<void> {
    this.state = 'connecting';
    const gen = ++this.generation;
    try {
      const info = await readBridgeInfo(this.opts.home);
      this.token = info.token;

      const cmd = await this.openSocket(info.receivePort);
      this.assertGeneration(gen, cmd);
      this.cmd = cmd;
      cmd.on('data', () => {
        // possible LrSocket acknowledgements: ignored
      });
      this.watchSocket(cmd, gen, 'command');

      if (this.opts.socketGapMs > 0) await delay(this.opts.socketGapMs);
      this.assertGeneration(gen);

      const evt = await this.openSocket(info.sendPort);
      this.assertGeneration(gen, evt);
      this.evt = evt;
      this.attachReader(evt, gen);
      this.watchSocket(evt, gen, 'response');

      let hello: Record<string, unknown>;
      try {
        hello = (await this.send(
          'hello',
          { client: this.opts.clientName, clientVersion: this.opts.clientVersion, protocol: PROTOCOL_VERSION },
          this.opts.helloTimeoutMs
        )) as Record<string, unknown>;
      } catch (error) {
        const e = toLrError(error);
        if (e.code === 'PLUGIN_TIMEOUT') throw new LrError('PLUGIN_TIMEOUT', messages.helloTimeout());
        if (e.code === 'BAD_TOKEN') throw new LrError('BAD_TOKEN', messages.badToken());
        if (e.code === 'BUSY') throw new LrError('BUSY', messages.busy());
        throw e;
      }
      this.assertGeneration(gen);

      this.sessionInfo = {
        session: typeof hello?.session === 'string' ? hello.session : this.sessionId,
        pluginVersion: typeof hello?.pluginVersion === 'string' ? hello.pluginVersion : info.pluginVersion,
        lrVersion: typeof hello?.lrVersion === 'string' ? hello.lrVersion : info.lrVersion,
        protocol: typeof hello?.protocol === 'number' ? hello.protocol : undefined,
        receivePort: info.receivePort,
        sendPort: info.sendPort,
        connectedAt: new Date().toISOString()
      };
      if (this.sessionInfo.protocol !== undefined && this.sessionInfo.protocol !== PROTOCOL_VERSION) {
        this.opts.log.warn(
          `Protocol version mismatch: plugin ${this.sessionInfo.protocol}, server ${PROTOCOL_VERSION}`
        );
      }
      this.state = 'ready';
      this.lastErrorValue = undefined;
      this.startHeartbeat(gen);
      this.opts.log.info('Connected to the Lightroom plugin', this.sessionInfo);
      const again = this.knownToken !== undefined;
      const restarted = again && this.knownToken !== info.token;
      this.knownToken = info.token;
      this.emit({ phase: 'connected', again, restarted });
    } catch (error) {
      const e = toLrError(error);
      this.teardown(e);
      throw e;
    }
  }

  private assertGeneration(gen: number, socket?: Socket): void {
    if (gen !== this.generation) {
      socket?.destroy();
      throw new LrError('DISCONNECTED', messages.disconnected());
    }
  }

  /**
   * Opens a TCP connection. A refusal (ECONNREFUSED) is retried until `connectTimeoutMs`:
   * the plugin reopens both sockets after every disconnection, which leaves a short gap.
   */
  private async openSocket(port: number): Promise<Socket> {
    const deadline = Date.now() + this.opts.connectTimeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      try {
        return await this.tryConnect(port, Math.max(remaining, 1));
      } catch (error) {
        const refused = (error as { refused?: boolean }).refused === true;
        if (!refused || deadline - Date.now() <= RETRY_DELAY_MS) throw error;
        await delay(RETRY_DELAY_MS);
      }
    }
  }

  private tryConnect(port: number, timeoutMs: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new LrError('LR_NOT_RUNNING', messages.notRunning(`no answer on port ${port}`)));
      }, timeoutMs);
      const onError = (err: NodeJS.ErrnoException): void => {
        clearTimeout(timer);
        socket.destroy();
        const refused = err.code === 'ECONNREFUSED';
        const detail = refused ? `port ${port} closed` : `${err.code ?? ''} ${err.message}`.trim();
        reject(Object.assign(new LrError('LR_NOT_RUNNING', messages.notRunning(detail)), { refused }));
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.off('error', onError);
        resolve(socket);
      });
    });
  }

  private watchSocket(socket: Socket, gen: number, label: string): void {
    socket.on('error', (err) => {
      if (gen === this.generation) this.opts.log.warn(`Error on the ${label} socket`, err.message);
    });
    socket.on('close', () => {
      if (gen !== this.generation) return;
      this.opts.log.warn(`${label} socket closed by Lightroom`);
      this.teardown(new LrError('DISCONNECTED', messages.disconnected()));
    });
  }

  private attachReader(socket: Socket, gen: number): void {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim() !== '') this.handleLine(line, gen);
        index = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_LINE_BYTES) {
        buffer = '';
        this.opts.log.error('Message from the plugin too long, connection reset');
        if (gen === this.generation) {
          this.teardown(new LrError('PROTOCOL', 'Message received from the Lightroom plugin is too long.'));
        }
      }
    });
  }

  private handleLine(line: string, gen: number): void {
    if (gen !== this.generation) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.opts.log.warn('Unreadable line received from the plugin', line.slice(0, 200));
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    const msg = message as Omit<Partial<WireResponse>, 'type'> & { type?: string; name?: string; payload?: unknown };
    if (msg.type === 'res' && typeof msg.id === 'string') {
      const pending = this.pending.get(msg.id);
      if (!pending) {
        this.opts.log.debug(`Late response ignored (${msg.id})`);
        return;
      }
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(normalizeResult(msg.result));
      } else {
        pending.reject(pluginError(msg.error));
      }
      return;
    }
    if (msg.type === 'evt') {
      this.opts.log.debug(`Plugin event: ${msg.name ?? '?'}`, msg.payload);
    }
  }

  private send(name: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const socket = this.cmd;
    if (!socket || socket.destroyed) {
      return Promise.reject(new LrError('DISCONNECTED', messages.disconnected()));
    }
    const id = `c-${++this.seq}`;
    const wire = JSON.stringify({ type: 'cmd', id, name, token: this.token, session: this.sessionId, payload });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LrError('PLUGIN_TIMEOUT', messages.pluginTimeout(name, timeoutMs)));
      }, timeoutMs);
      this.pending.set(id, { name, resolve, reject, timer });
      if (name !== 'ping') this.opts.log.debug(`→ ${name} (${id})`);
      socket.write(`${wire}\n`, (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new LrError('DISCONNECTED', messages.disconnected()));
        }
      });
    });
  }

  private hasBusyRequest(): boolean {
    for (const p of this.pending.values()) if (p.name !== 'ping') return true;
    return false;
  }

  private startHeartbeat(gen: number): void {
    this.stopHeartbeat();
    this.missed = 0;
    this.pingInFlight = false;
    if (this.opts.heartbeatMs <= 0) return;
    this.heartbeat = setInterval(() => {
      if (gen !== this.generation || this.state !== 'ready') return;
      if (this.pingInFlight) {
        if (!this.hasBusyRequest()) this.missed += 1;
        if (this.missed >= this.opts.maxMissedHeartbeats) {
          this.opts.log.warn(`${this.missed} heartbeats unanswered: connection dropped`);
          this.teardown(new LrError('DISCONNECTED', messages.disconnected()));
        }
        return;
      }
      this.pingInFlight = true;
      this.send('ping', {}, this.opts.heartbeatMs * (this.opts.maxMissedHeartbeats + 1))
        .then(() => {
          if (gen === this.generation) this.missed = 0;
        })
        .catch(() => {
          // counted by the timer
        })
        .finally(() => {
          if (gen === this.generation) this.pingInFlight = false;
        });
    }, this.opts.heartbeatMs);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.opts.idleReleaseMs <= 0 || this.state !== 'ready') return;
    this.idleTimer = setTimeout(() => {
      if (this.hasBusyRequest()) {
        this.armIdle();
        return;
      }
      this.release('idle');
    }, this.opts.idleReleaseMs);
    this.idleTimer.unref();
  }

  private release(reason: string): void {
    const socket = this.cmd;
    if (this.state === 'ready' && socket && !socket.destroyed) {
      this.opts.log.info(`Releasing the Lightroom connection (${reason})`);
      const wire = JSON.stringify({
        type: 'cmd',
        id: `c-${++this.seq}`,
        name: 'bye',
        token: this.token,
        session: this.sessionId,
        payload: { reason }
      });
      socket.end(`${wire}\n`);
    }
    this.teardown();
  }

  private teardown(error?: LrError): void {
    this.generation += 1;
    this.state = 'idle';
    this.stopHeartbeat();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    this.pingInFlight = false;
    const failure = error ?? new LrError('DISCONNECTED', messages.disconnected());
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(failure);
    }
    this.pending.clear();
    const { cmd, evt } = this;
    this.cmd = undefined;
    this.evt = undefined;
    // give `bye` time to go out before cutting
    if (cmd && !cmd.destroyed) setTimeout(() => cmd.destroy(), 200).unref();
    evt?.destroy();
    this.sessionInfo = undefined;
    if (error) {
      this.lastErrorValue = error;
      this.opts.log.debug(`Connection closed: ${error.code}`);
    }
  }
}
