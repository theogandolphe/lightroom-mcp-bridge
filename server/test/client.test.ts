import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';
import { LrClient, type LrClientOptions } from '../src/lr/client.js';
import { LrError } from '../src/lr/errors.js';
import { silentLogger } from '../src/log.js';
import { FakeLightroom, NO_REPLY } from './fake-lightroom.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeClient(home: string, overrides: Partial<LrClientOptions> = {}): LrClient {
  const client = new LrClient({
    home,
    requestTimeoutMs: 1000,
    connectTimeoutMs: 500,
    helloTimeoutMs: 500,
    socketGapMs: 0,
    heartbeatMs: 0,
    maxMissedHeartbeats: 3,
    idleReleaseMs: 0,
    log: silentLogger,
    clientName: 'test',
    clientVersion: '0',
    ...overrides
  });
  cleanups.push(() => client.close());
  return client;
}

async function startFake(): Promise<FakeLightroom> {
  const fake = new FakeLightroom();
  await fake.start();
  cleanups.push(() => fake.stop());
  return fake;
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'OK';
  } catch (error) {
    return error instanceof LrError ? error.code : `NOT_LRERROR:${String(error)}`;
  }
}

describe('LrClient', () => {
  it('round-trips a command after hello', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({ lrVersion: '15.6', module: 'library' });
    const client = makeClient(fake.home);
    await expect(client.request('status')).resolves.toEqual({ lrVersion: '15.6', module: 'library' });
    expect(fake.names()).toEqual(['hello', 'status']);
    expect(client.connectionState).toBe('ready');
    expect(client.session?.lrVersion).toBe('15.6');
  });

  it('reports Lightroom closed when bridge.json is missing', async () => {
    const client = makeClient(mkdtempSync(join(tmpdir(), 'clb-empty-')));
    expect(await codeOf(client.request('status'))).toBe('LR_NOT_RUNNING');
  });

  it('reports Lightroom closed when the ports are closed', async () => {
    const fake = await startFake();
    await fake.stop();
    const client = makeClient(fake.home);
    expect(await codeOf(client.request('status'))).toBe('LR_NOT_RUNNING');
  });

  it('reports the bridge stopped (running=false)', async () => {
    const fake = await startFake();
    fake.writeBridge(false);
    const client = makeClient(fake.home);
    expect(await codeOf(client.request('status'))).toBe('LR_NOT_RUNNING');
  });

  it('reports the bridge stopped even without ports in bridge.json', async () => {
    const home = mkdtempSync(join(tmpdir(), 'clb-stopped-'));
    writeFileSync(join(home, 'bridge.json'), JSON.stringify({ protocol: 1, token: 'x'.repeat(64), running: false }));
    const client = makeClient(home);
    expect(await codeOf(client.request('status'))).toBe('LR_NOT_RUNNING');
  });

  it('rereads bridge.json while it is being written', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({ module: 'library' });
    writeFileSync(join(fake.home, 'bridge.json'), '{"protocol":1,"recei');
    setTimeout(() => fake.writeBridge(true), 50);
    const client = makeClient(fake.home);
    await expect(client.request('status')).resolves.toEqual({ module: 'library' });
  });

  it('retries while the plugin reopens its sockets', async () => {
    const fake = await startFake();
    const ports = { receivePort: fake.receivePort, sendPort: fake.sendPort };
    await fake.stop();
    fake.writeBridge(true);
    fake.handlers.status = () => ({ module: 'develop' });
    setTimeout(() => void fake.start(ports), 250);
    const client = makeClient(fake.home, { connectTimeoutMs: 2000 });
    await expect(client.request('status')).resolves.toEqual({ module: 'develop' });
  });

  it('turns the Lua JSON `[]` into an empty object', async () => {
    const fake = await startFake();
    fake.handlers.status = () => [];
    const client = makeClient(fake.home);
    await expect(client.request('status')).resolves.toEqual({});
  });

  it('rejects a wrong token', async () => {
    const fake = new FakeLightroom();
    fake.fileToken = 'wrong-token-0123456789';
    await fake.start();
    cleanups.push(() => fake.stop());
    const client = makeClient(fake.home);
    expect(await codeOf(client.request('status'))).toBe('BAD_TOKEN');
  });

  it('refuses when another session is active', async () => {
    const fake = await startFake();
    fake.activeSession = 's-other';
    const client = makeClient(fake.home);
    expect(await codeOf(client.request('status'))).toBe('BUSY');
  });

  it('times out when the plugin does not answer, then ignores the late response', async () => {
    const fake = await startFake();
    let late: string | undefined;
    fake.handlers.slow = (_p, msg) => {
      late = msg.id;
      return NO_REPLY;
    };
    fake.handlers.status = () => ({ ok: 1 });
    const client = makeClient(fake.home, { requestTimeoutMs: 200 });
    expect(await codeOf(client.request('slow'))).toBe('PLUGIN_TIMEOUT');
    fake.reply({ type: 'res', id: late, ok: true, result: 'too late' });
    await expect(client.request('status')).resolves.toEqual({ ok: 1 });
  });

  it('passes plugin errors through with their code', async () => {
    const fake = await startFake();
    fake.handlers.get_photo_info = () => ({ error: { code: 'NOT_FOUND', message: 'Photo 12 not found' } });
    const client = makeClient(fake.home);
    await expect(client.request('get_photo_info', { id: 12 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Photo 12 not found'
    });
  });

  it('reconnects by itself after Lightroom restarts', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({ run: 1 });
    const client = makeClient(fake.home);
    await client.request('status');
    const ports = { receivePort: fake.receivePort, sendPort: fake.sendPort };
    await fake.stop();
    await delay(50);
    expect(client.connectionState).toBe('idle');
    expect(await codeOf(client.request('status'))).toBe('LR_NOT_RUNNING');
    await fake.start(ports);
    await expect(client.request('status')).resolves.toEqual({ run: 1 });
  });

  it('drops the connection when pings go unanswered', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({});
    const client = makeClient(fake.home, { heartbeatMs: 50, maxMissedHeartbeats: 2 });
    await client.request('status');
    fake.handlers.ping = () => NO_REPLY;
    await delay(400);
    expect(client.connectionState).toBe('idle');
  });

  it('does not count missed pings during a long command', async () => {
    const fake = await startFake();
    fake.handlers.long = async () => {
      await delay(400);
      return { done: true };
    };
    const client = makeClient(fake.home, { heartbeatMs: 50, maxMissedHeartbeats: 2, requestTimeoutMs: 2000 });
    await client.connect();
    fake.handlers.ping = () => NO_REPLY;
    await expect(client.request('long')).resolves.toEqual({ done: true });
  });

  it('releases the connection when idle, then reconnects on demand', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({});
    const client = makeClient(fake.home, { idleReleaseMs: 100 });
    await client.request('status');
    await delay(400);
    expect(client.connectionState).toBe('idle');
    expect(fake.names()).toContain('bye');
    expect(fake.activeSession).toBeUndefined();
    await client.request('status');
    expect(fake.names().filter((n) => n === 'hello')).toHaveLength(2);
  });

  it('a second client waits in vain: clear message', async () => {
    const fake = await startFake();
    fake.handlers.status = () => ({});
    const first = makeClient(fake.home);
    await first.request('status');
    const second = makeClient(fake.home);
    expect(await codeOf(second.request('status'))).toBe('PLUGIN_TIMEOUT');
    await expect(first.request('status')).resolves.toEqual({});
  });
});
