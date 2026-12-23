import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const NO_REPLY = Symbol('no-reply');

export interface FakeErrorReply {
  error: { code: string; message: string; recoverable?: boolean };
}

export type Handler = (
  payload: Record<string, unknown>,
  message: WireCommand
) => unknown | typeof NO_REPLY | FakeErrorReply | Promise<unknown>;

export interface WireCommand {
  type: 'cmd';
  id: string;
  name: string;
  token?: string;
  session?: string;
  payload: Record<string, unknown>;
}

/**
 * Fake Lightroom plugin: mimics the two LrSocket sockets (commands in receive mode, responses in send mode),
 * writes bridge.json and replays responses. Only one connection is served per port, like LrSocket.
 */
export class FakeLightroom {
  readonly home: string;
  token = 'test-token-0123456789abcdef';
  fileToken: string | undefined;
  received: WireCommand[] = [];
  handlers: Record<string, Handler> = {};
  activeSession: string | undefined;

  private cmdServer: Server | undefined;
  private evtServer: Server | undefined;
  private cmdConn: Socket | undefined;
  private evtConn: Socket | undefined;
  private outbox: string[] = [];
  private sockets = new Set<Socket>();
  receivePort = 0;
  sendPort = 0;

  constructor(home?: string) {
    this.home = home ?? mkdtempSync(join(tmpdir(), 'clb-test-'));
    this.handlers.hello = (_payload, msg) => {
      if (this.activeSession && this.activeSession !== msg.session) {
        return { error: { code: 'BUSY', message: 'busy' } };
      }
      this.activeSession = msg.session;
      return { session: msg.session, pluginVersion: '0.0.0-fake', lrVersion: '15.6', protocol: 1 };
    };
    this.handlers.ping = () => ({ pong: true });
    this.handlers.bye = () => {
      this.activeSession = undefined;
      return { bye: true };
    };
  }

  async start(ports: { receivePort?: number; sendPort?: number } = {}): Promise<void> {
    this.cmdServer = createServer((socket) => {
      this.track(socket);
      this.onCommandConnection(socket);
    });
    this.evtServer = createServer((socket) => {
      this.track(socket);
      this.onEventConnection(socket);
    });
    this.receivePort = await listen(this.cmdServer, ports.receivePort ?? this.receivePort);
    this.sendPort = await listen(this.evtServer, ports.sendPort ?? this.sendPort);
    this.writeBridge(true);
  }

  writeBridge(running: boolean): void {
    writeFileSync(
      join(this.home, 'bridge.json'),
      JSON.stringify({
        protocol: 1,
        receivePort: this.receivePort,
        sendPort: this.sendPort,
        token: this.fileToken ?? this.token,
        pluginVersion: '0.0.0-fake',
        lrVersion: '15.6',
        running
      })
    );
  }

  /** Simulates Lightroom closing (sockets cut, bridge.json left as is). */
  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.cmdConn = undefined;
    this.evtConn = undefined;
    this.activeSession = undefined;
    await Promise.all([close(this.cmdServer), close(this.evtServer)]);
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => this.sockets.delete(socket));
  }

  names(): string[] {
    return this.received.map((m) => m.name).filter((n) => n !== 'ping');
  }

  private onCommandConnection(socket: Socket): void {
    if (this.cmdConn && !this.cmdConn.destroyed) {
      // LrSocket handles a single connection: the next ones get no answer.
      socket.on('error', () => {});
      return;
    }
    this.cmdConn = socket;
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.cmdConn === socket) this.cmdConn = undefined;
    });
    let buffer = '';
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) void this.handle(JSON.parse(line) as WireCommand);
        index = buffer.indexOf('\n');
      }
    });
  }

  private onEventConnection(socket: Socket): void {
    if (this.evtConn && !this.evtConn.destroyed) {
      socket.on('error', () => {});
      return;
    }
    this.evtConn = socket;
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.evtConn === socket) this.evtConn = undefined;
    });
    for (const line of this.outbox.splice(0)) socket.write(line);
  }

  private async handle(msg: WireCommand): Promise<void> {
    this.received.push(msg);
    if (msg.token !== this.token) {
      this.reply({ type: 'res', id: msg.id, ok: false, error: { code: 'BAD_TOKEN', message: 'token rejected' } });
      return;
    }
    const handler = this.handlers[msg.name];
    if (!handler) {
      this.reply({ type: 'res', id: msg.id, ok: false, error: { code: 'UNKNOWN_COMMAND', message: msg.name } });
      return;
    }
    const out = await handler(msg.payload ?? {}, msg);
    if (out === NO_REPLY) return;
    if (out && typeof out === 'object' && 'error' in out) {
      this.reply({ type: 'res', id: msg.id, ok: false, error: (out as FakeErrorReply).error });
      return;
    }
    this.reply({ type: 'res', id: msg.id, ok: true, result: out });
  }

  reply(message: unknown): void {
    const line = `${JSON.stringify(message)}\n`;
    if (this.evtConn && !this.evtConn.destroyed) this.evtConn.write(line);
    else this.outbox.push(line);
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function close(server: Server | undefined): Promise<void> {
  return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
}
