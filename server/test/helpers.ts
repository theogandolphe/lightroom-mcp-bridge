import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { LrClient } from '../src/lr/client.js';
import { PsLink } from '../src/ps/link.js';
import { silentLogger } from '../src/log.js';
import { createServer } from '../src/server.js';
import { UndoJournal } from '../src/undo/journal.js';
import { UndoRecorder } from '../src/undo/recorder.js';
import { FakeLightroom } from './fake-lightroom.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

export function onCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

export async function startFake(): Promise<FakeLightroom> {
  const fake = new FakeLightroom();
  await fake.start();
  cleanups.push(() => fake.stop());
  return fake;
}

/**
 * MCP client connected in memory to a server that talks to the fake Lightroom in `home`.
 * The undo record is off unless a test asks for it (`undo: true`): it reads every photo before and after each write,
 * which would add commands to the lists the other tests check.
 */
export async function connectMcp(home: string, overrides: Partial<Config> = {}): Promise<Client> {
  return (await connectParts(home, overrides)).client;
}

/** As connectMcp, with the server's Lightroom client and undo record at hand. */
export async function connectParts(home: string, overrides: Partial<Config> = {}): Promise<{ client: Client; lr: LrClient; undo: UndoRecorder }> {
  const config = loadConfig({
    home,
    socketGapMs: 0,
    heartbeatMs: 0,
    idleReleaseMs: 0,
    requestTimeoutMs: 1000,
    psPort: 0,
    psAttachTimeoutMs: 300,
    undo: false,
    // Off unless a test asks for it: the check reads the file kinds before a write, one more command in the lists.
    renderedGuard: false,
    ...overrides
  });
  const lr = new LrClient({ ...config, log: silentLogger, clientName: 'test', clientVersion: '0' });
  const ps = new PsLink({ ...config, log: silentLogger, serverVersion: '0' });
  const undo = new UndoRecorder(lr, new UndoJournal(), silentLogger, { enabled: config.undo });
  const server = createServer({ client: lr, config, log: silentLogger, ps, undo });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close();
    lr.close();
    ps.close();
  });
  return { client, lr, undo };
}

export interface ToolOutput {
  text: string;
  isError: boolean;
  structured: Record<string, unknown> | undefined;
  images: Array<{ data: string; mimeType: string }>;
}

export async function callTool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolOutput> {
  const result = await client.callTool({ name, arguments: args });
  const content = (result.content ?? []) as Array<Record<string, unknown>>;
  return {
    text: content
      .filter((block) => block.type === 'text')
      .map((block) => block.text as string)
      .join('\n'),
    isError: result.isError === true,
    structured: result.structuredContent as Record<string, unknown> | undefined,
    images: content
      .filter((block) => block.type === 'image')
      .map((block) => ({ data: block.data as string, mimeType: block.mimeType as string }))
  };
}
