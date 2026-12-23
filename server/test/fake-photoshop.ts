import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WebSocket } from 'ws';

export interface FakePsErrorReply {
  error: { code: string; message: string; recoverable?: boolean };
}

export type PsHandler = (payload: Record<string, unknown>) => unknown | FakePsErrorReply | Promise<unknown>;

/**
 * Fake Photoshop plugin: does what plugin-ps/ does, as a WebSocket client. It reads photoshop.json every 20 ms while
 * it is not connected, connects with the token it finds there, sends its hello, then answers commands from `handlers`.
 */
export class FakePhotoshop {
  handlers: Record<string, PsHandler> = {};
  received: Array<{ name: string; payload: Record<string, unknown> }> = [];
  welcomed = 0;
  closeCodes: number[] = [];
  private socket: WebSocket | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(readonly home: string) {
    this.handlers.status = () => ({ pluginVersion: '0.0.0-fake', psVersion: '27.10.0', documents: [], activeDocumentId: null, modal: false });
  }

  start(): void {
    this.stopped = false;
    this.poll();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.socket?.close();
    this.socket = undefined;
  }

  get connected(): boolean {
    return this.socket?.readyState === WebSocket.OPEN;
  }

  private poll(): void {
    if (this.stopped) return;
    if (!this.socket) this.tryConnect();
    this.timer = setTimeout(() => this.poll(), 20);
  }

  private tryConnect(): void {
    let info: { port?: number; token?: string; running?: boolean };
    try {
      info = JSON.parse(readFileSync(join(this.home, 'photoshop.json'), 'utf8'));
    } catch {
      return;
    }
    if (!info.running || !info.port || !info.token) return;
    const token = info.token;
    const socket = new WebSocket(`ws://127.0.0.1:${info.port}`);
    this.socket = socket;
    socket.on('open', () => socket.send(JSON.stringify({ type: 'hello', token, protocol: 1, pluginVersion: '0.0.0-fake', psVersion: '27.10.0' })));
    socket.on('message', (data) => void this.onMessage(socket, data.toString()));
    socket.on('close', (code) => {
      this.closeCodes.push(code);
      if (this.socket === socket) this.socket = undefined;
    });
    socket.on('error', () => undefined);
  }

  private async onMessage(socket: WebSocket, text: string): Promise<void> {
    const message = JSON.parse(text) as { type: string; id?: string; name?: string; payload?: Record<string, unknown> };
    if (message.type === 'welcome') {
      this.welcomed += 1;
      return;
    }
    if (message.type !== 'cmd' || !message.id || !message.name) return;
    const payload = message.payload ?? {};
    this.received.push({ name: message.name, payload });
    const handler = this.handlers[message.name];
    if (!handler) {
      socket.send(JSON.stringify({ type: 'res', id: message.id, ok: false, error: { code: 'UNKNOWN_COMMAND', message: `Unknown command: ${message.name}` } }));
      return;
    }
    try {
      const result = await handler(payload);
      if (result && typeof result === 'object' && 'error' in result) {
        socket.send(JSON.stringify({ type: 'res', id: message.id, ok: false, error: (result as FakePsErrorReply).error }));
      } else {
        socket.send(JSON.stringify({ type: 'res', id: message.id, ok: true, result }));
      }
    } catch (error) {
      socket.send(JSON.stringify({ type: 'res', id: message.id, ok: false, error: { code: 'INTERNAL', message: String(error) } }));
    }
  }
}
