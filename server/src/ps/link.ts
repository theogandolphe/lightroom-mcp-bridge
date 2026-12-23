import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { PROTOCOL_VERSION, type Config } from '../config.js';
import type { Logger } from '../log.js';
import { pluginError } from '../lr/client.js';
import { LrError } from '../lr/errors.js';
import { markStopped, readAttachInfo, writeAttachInfo } from './discovery.js';

const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** What the plugin says about itself in its hello. */
export interface PsPluginInfo {
  pluginVersion?: string;
  psVersion?: string;
  protocol?: number;
  connectedAt: string;
  /** Origin header of the plugin's WebSocket request. */
  origin?: string;
}

export interface PsLinkOptions
  extends Pick<Config, 'home' | 'psPort' | 'psAttachTimeoutMs' | 'requestTimeoutMs' | 'helloTimeoutMs' | 'idleReleaseMs'> {
  log: Logger;
  serverVersion: string;
}

interface Pending {
  name: string;
  resolve: (value: unknown) => void;
  reject: (error: LrError) => void;
  timer: NodeJS.Timeout;
}

export const psMessages = {
  notRunning: (port: number | undefined, ms: number) =>
    `Photoshop is not open, or the Claude Bridge plugin is not loaded in Photoshop (no plugin connected to 127.0.0.1:${port ?? '?'} ` +
    `within ${Math.round(ms / 1000)} s). Open Photoshop; the plugin connects by itself a few seconds after Photoshop starts.`,
  taken: (port: number, pid: number | undefined) =>
    `Another Claude server${pid ? ` (process ${pid})` : ''} already holds Photoshop on port ${port}: only one session drives Photoshop at a time. ` +
    'Close the other session (Claude app or npm run session) or wait for it to release Photoshop (10 min without a Photoshop call).',
  timeout: (command: string, ms: number) =>
    `Photoshop did not answer "${command}" in ${Math.round(ms / 1000)} s. A dialog may be open, or a long operation is running.`,
  disconnected: () => 'The connection to Photoshop was lost (Photoshop closed or the plugin reloaded). Try again: the plugin reconnects by itself.'
};

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The server side of the Photoshop bridge. A UXP plugin can only open WebSocket clients, so here the server
 * listens (127.0.0.1 only) and the plugin connects; the port and a fresh token are published in photoshop.json.
 *
 * - Listens on the first Photoshop call, stops after `idleReleaseMs` without one (then the port is free for another
 *   session, as the Lightroom connection is released).
 * - The first frame of a connection must be `{"type":"hello","token":…}` within `helloTimeoutMs`; anything else is closed.
 * - One plugin at a time: a new authenticated connection replaces the old one.
 * - Then the messages of docs/protocol.md (`cmd` / `res` / `evt`), one JSON object per text frame.
 */
export class PsLink {
  private wss: WebSocketServer | undefined;
  private listening: Promise<void> | undefined;
  private plugin: WebSocket | undefined;
  private info: PsPluginInfo | undefined;
  private waiters = new Set<() => void>();
  private readonly pending = new Map<string, Pending>();
  private token = '';
  private actualPort: number | undefined;
  private seq = 0;
  private idleTimer: NodeJS.Timeout | undefined;
  private readonly sessionId = `ps-${randomUUID()}`;

  constructor(private readonly opts: PsLinkOptions) {}

  /** The connected plugin, if any. */
  get attached(): PsPluginInfo | undefined {
    return this.plugin ? this.info : undefined;
  }

  /** The port actually listened on (differs from the option when it is 0), or undefined when not listening. */
  get port(): number | undefined {
    return this.actualPort;
  }

  get session(): string {
    return this.sessionId;
  }

  /** Sends a command to the plugin and waits for its answer; starts listening and waits for the plugin if needed. */
  async request<T = unknown>(name: string, payload: Record<string, unknown> = {}, options: { timeoutMs?: number } = {}): Promise<T> {
    await this.ensureListening();
    try {
      await this.waitForPlugin();
      return (await this.send(name, payload, options.timeoutMs ?? this.opts.requestTimeoutMs)) as T;
    } finally {
      this.armIdle();
    }
  }

  /** Stops listening, says bye to the plugin and marks photoshop.json stopped. */
  close(): void {
    this.release('server shutting down');
  }

  private ensureListening(): Promise<void> {
    if (this.wss && !this.listening) return Promise.resolve();
    if (!this.listening) {
      this.listening = this.listen().finally(() => {
        this.listening = undefined;
      });
    }
    return this.listening;
  }

  private async listen(): Promise<void> {
    const port = this.opts.psPort;
    const wss = new WebSocketServer({ host: '127.0.0.1', port, maxPayload: MAX_FRAME_BYTES });
    try {
      await new Promise<void>((resolve, reject) => {
        wss.once('listening', resolve);
        wss.once('error', reject);
      });
    } catch (error) {
      wss.close();
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        const holder = readAttachInfo(this.opts.home);
        throw new LrError('PS_NOT_ATTACHED', psMessages.taken(port, holder?.running ? holder.serverPid : undefined));
      }
      throw new LrError('INTERNAL', `Cannot listen for Photoshop on 127.0.0.1:${port}: ${(error as Error).message}`, false);
    }
    const address = wss.address();
    this.actualPort = typeof address === 'object' && address ? address.port : port;
    this.token = randomBytes(32).toString('hex');
    this.wss = wss;
    wss.on('connection', (socket, request) => this.onConnection(socket, request));
    wss.on('error', (error) => this.opts.log.warn('Photoshop listener error', error));
    writeAttachInfo(this.opts.home, {
      protocol: PROTOCOL_VERSION,
      port: this.actualPort,
      token: this.token,
      serverPid: process.pid,
      serverVersion: this.opts.serverVersion,
      startedAt: new Date().toISOString(),
      running: true
    });
    this.opts.log.info(`Listening for the Photoshop plugin on 127.0.0.1:${this.actualPort}`);
  }

  private onConnection(socket: WebSocket, request: IncomingMessage): void {
    const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
    const helloTimer = setTimeout(() => socket.close(4002, 'hello expected'), this.opts.helloTimeoutMs);
    helloTimer.unref();
    socket.once('message', (data) => {
      clearTimeout(helloTimer);
      const hello = this.parse(data);
      const token = typeof hello?.token === 'string' ? hello.token : '';
      if (hello?.type !== 'hello' || !this.token || !sameToken(token, this.token)) {
        this.opts.log.warn('Photoshop connection refused: no hello with the right token');
        socket.close(4001, 'bad token');
        return;
      }
      this.accept(socket, hello, origin);
    });
    socket.on('error', (error) => this.opts.log.debug('Photoshop socket error', error.message));
  }

  private accept(socket: WebSocket, hello: Record<string, unknown>, origin: string | undefined): void {
    const previous = this.plugin;
    if (previous) {
      this.plugin = undefined;
      this.failPending(new LrError('DISCONNECTED', psMessages.disconnected()));
      previous.close(4000, 'replaced by a new connection');
    }
    this.plugin = socket;
    this.info = {
      pluginVersion: typeof hello.pluginVersion === 'string' ? hello.pluginVersion : undefined,
      psVersion: typeof hello.psVersion === 'string' ? hello.psVersion : undefined,
      protocol: typeof hello.protocol === 'number' ? hello.protocol : undefined,
      connectedAt: new Date().toISOString(),
      origin
    };
    socket.send(JSON.stringify({ type: 'welcome', session: this.sessionId, serverVersion: this.opts.serverVersion }));
    socket.on('message', (data) => this.onMessage(data));
    socket.on('close', () => {
      if (this.plugin !== socket) return;
      this.plugin = undefined;
      this.opts.log.info('Photoshop plugin disconnected');
      this.failPending(new LrError('DISCONNECTED', psMessages.disconnected()));
    });
    this.opts.log.info(
      `Photoshop plugin connected: Photoshop ${this.info.psVersion ?? '?'}, plugin ${this.info.pluginVersion ?? '?'}` +
        (origin ? `, origin ${origin}` : '')
    );
    for (const wake of this.waiters) wake();
    this.waiters.clear();
  }

  private parse(data: RawData): Record<string, unknown> | undefined {
    try {
      const value: unknown = JSON.parse(data.toString());
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  private onMessage(data: RawData): void {
    const message = this.parse(data);
    if (!message) {
      this.opts.log.warn('Unreadable frame from the Photoshop plugin');
      return;
    }
    if (message.type === 'res' && typeof message.id === 'string') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.result ?? {});
      } else {
        pending.reject(pluginError(message.error as { code?: string; message?: string; recoverable?: boolean } | undefined));
      }
      return;
    }
    if (message.type === 'evt' && message.name === 'log') {
      const payload = (message.payload ?? {}) as { level?: string; message?: string };
      this.opts.log.info(`[photoshop] ${payload.level ?? 'info'}: ${payload.message ?? ''}`);
    }
  }

  private waitForPlugin(): Promise<void> {
    if (this.plugin) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.waiters.delete(wake);
        reject(new LrError('PS_NOT_RUNNING', psMessages.notRunning(this.actualPort, this.opts.psAttachTimeoutMs)));
      }, this.opts.psAttachTimeoutMs);
      this.waiters.add(wake);
    });
  }

  private send(name: string, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const socket = this.plugin;
    if (!socket) return Promise.reject(new LrError('DISCONNECTED', psMessages.disconnected()));
    const id = `p-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new LrError('PS_TIMEOUT', psMessages.timeout(name, timeoutMs)));
      }, timeoutMs);
      this.pending.set(id, { name, resolve, reject, timer });
      socket.send(JSON.stringify({ type: 'cmd', id, name, session: this.sessionId, payload }), (error) => {
        if (!error) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        reject(new LrError('DISCONNECTED', psMessages.disconnected()));
      });
      this.opts.log.debug(`→ photoshop ${name} (${id})`);
    });
  }

  private failPending(error: LrError): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    if (this.opts.idleReleaseMs <= 0 || !this.wss) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size > 0) {
        this.armIdle();
        return;
      }
      this.release('idle');
    }, this.opts.idleReleaseMs);
    this.idleTimer.unref();
  }

  private release(reason: string): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    for (const wake of this.waiters) wake();
    this.waiters.clear();
    this.failPending(new LrError('DISCONNECTED', psMessages.disconnected()));
    const { plugin, wss } = this;
    this.plugin = undefined;
    this.wss = undefined;
    this.actualPort = undefined;
    if (plugin) {
      this.opts.log.info(`Releasing Photoshop (${reason})`);
      try {
        plugin.send(JSON.stringify({ type: 'bye', reason }));
      } catch {
        // the socket may already be closing
      }
      plugin.close(1000, reason);
    }
    if (wss) {
      for (const client of wss.clients) client.terminate();
      wss.close();
      if (this.token) markStopped(this.opts.home, this.token);
    }
    this.token = '';
  }
}
