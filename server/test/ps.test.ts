import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/log.js';
import { LrError } from '../src/lr/errors.js';
import { PsLink } from '../src/ps/link.js';
import { FakePhotoshop } from './fake-photoshop.js';
import { callTool, connectMcp, onCleanup } from './helpers.js';

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), 'clb-ps-'));
}

function link(home: string, overrides: Partial<ReturnType<typeof loadConfig>> = {}): PsLink {
  const config = loadConfig({ home, psPort: 0, psAttachTimeoutMs: 1500, helloTimeoutMs: 500, idleReleaseMs: 0, requestTimeoutMs: 1000, ...overrides });
  const ps = new PsLink({ ...config, log: silentLogger, serverVersion: '0' });
  onCleanup(() => ps.close());
  return ps;
}

function fake(home: string): FakePhotoshop {
  const ps = new FakePhotoshop(home);
  ps.start();
  onCleanup(() => ps.stop());
  return ps;
}

function attachFile(home: string): { port?: number; token?: string; running?: boolean; serverPid?: number } {
  return JSON.parse(readFileSync(join(home, 'photoshop.json'), 'utf8'));
}

describe('Photoshop link', () => {
  it('listens on the first call, publishes port and token, and talks to the plugin', async () => {
    const home = tempHome();
    const ps = link(home);
    const photoshop = fake(home);
    photoshop.handlers.echo = (payload) => ({ echoed: payload });
    await expect(ps.request('echo', { a: 1 })).resolves.toEqual({ echoed: { a: 1 } });
    const info = attachFile(home);
    expect(info.running).toBe(true);
    expect(info.port).toBe(ps.port);
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    expect(info.serverPid).toBe(process.pid);
    expect(ps.attached).toMatchObject({ psVersion: '27.10.0', pluginVersion: '0.0.0-fake' });
    expect(photoshop.welcomed).toBe(1);
  });

  it('refuses a connection without the right token', async () => {
    const home = tempHome();
    const ps = link(home);
    const photoshop = fake(home);
    await ps.request('status');
    const intruder = new WebSocket(`ws://127.0.0.1:${ps.port}`);
    const code = await new Promise<number>((resolve) => {
      intruder.on('open', () => intruder.send(JSON.stringify({ type: 'hello', token: 'x'.repeat(64) })));
      intruder.on('close', (closeCode) => resolve(closeCode));
      intruder.on('error', () => undefined);
    });
    expect(code).toBe(4001);
    // the real plugin is still the one answering
    await expect(ps.request('status')).resolves.toMatchObject({ psVersion: '27.10.0' });
    expect(photoshop.welcomed).toBe(1);
  });

  it('closes a connection that never says hello', async () => {
    const home = tempHome();
    const ps = link(home, { psAttachTimeoutMs: 100 });
    await expect(ps.request('status')).rejects.toMatchObject({ code: 'PS_NOT_RUNNING' });
    const silent = new WebSocket(`ws://127.0.0.1:${ps.port}`);
    const code = await new Promise<number>((resolve) => {
      silent.on('close', (closeCode) => resolve(closeCode));
      silent.on('error', () => undefined);
    });
    expect(code).toBe(4002);
  });

  it('says Photoshop is not reachable when no plugin connects', async () => {
    const home = tempHome();
    const ps = link(home, { psAttachTimeoutMs: 100 });
    const error = await ps.request('status').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LrError);
    expect((error as LrError).code).toBe('PS_NOT_RUNNING');
    expect((error as LrError).message).toContain('Photoshop is not open');
  });

  it('a second server on the same port says who holds Photoshop', async () => {
    const home = tempHome();
    const first = link(home);
    fake(home);
    await first.request('status');
    const second = link(home, { psPort: first.port ?? 0 });
    const error = (await second.request('status').catch((e: unknown) => e)) as LrError;
    expect(error.code).toBe('PS_NOT_ATTACHED');
    expect(error.message).toContain(`process ${process.pid}`);
  });

  it('passes plugin errors through with their code', async () => {
    const home = tempHome();
    const ps = link(home);
    const photoshop = fake(home);
    photoshop.handlers.status = () => ({ error: { code: 'PS_BUSY', message: 'A dialog is open in Photoshop.' } });
    await expect(ps.request('status')).rejects.toMatchObject({ code: 'PS_BUSY', message: 'A dialog is open in Photoshop.' });
  });

  it('times out a command the plugin does not answer', async () => {
    const home = tempHome();
    const ps = link(home, { requestTimeoutMs: 100 });
    const photoshop = fake(home);
    photoshop.handlers.slow = () => new Promise(() => undefined);
    await expect(ps.request('slow')).rejects.toMatchObject({ code: 'PS_TIMEOUT' });
  });

  it('releases after the idle delay: photoshop.json stopped, and listens again on the next call', async () => {
    const home = tempHome();
    const ps = link(home, { idleReleaseMs: 50 });
    const photoshop = fake(home);
    await ps.request('status');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(attachFile(home).running).toBe(false);
    expect(ps.port).toBeUndefined();
    await expect(ps.request('status')).resolves.toMatchObject({ psVersion: '27.10.0' });
    expect(photoshop.welcomed).toBe(2);
  });
});

describe('ps_status', () => {
  it('is read-only and strict; ps_raw only exists with CLB_DEV_TOOLS', async () => {
    const client = await connectMcp(tempHome());
    const { tools } = await client.listTools();
    const status = tools.find((t) => t.name === 'ps_status');
    expect(status?.annotations?.readOnlyHint).toBe(true);
    expect(tools.some((t) => t.name === 'ps_raw')).toBe(process.env.CLB_DEV_TOOLS === '1');
  });

  it('lists the open documents and flags a busy Photoshop', async () => {
    const home = tempHome();
    const photoshop = fake(home);
    photoshop.handlers.status = () => ({
      pluginVersion: '0.1.0',
      psVersion: '27.10.0',
      activeDocumentId: 7,
      documents: [
        { id: 7, name: 'DSC01234.psd', path: 'C:\\Users\\T\\Pictures\\Claude Exports\\Set\\DSC01234.psd', width: 7008, height: 4672, bitsPerChannel: 'bit16', saved: true },
        { id: 9, name: 'Untitled-1', path: null, width: 1000, height: 1000, saved: false }
      ],
      modal: true,
      activeTool: { title: 'Crop Tool', isModal: true }
    });
    const client = await connectMcp(home);
    const result = await callTool(client, 'ps_status');
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Photoshop 27.10.0');
    expect(result.text).toContain('doc 7: DSC01234.psd (active) 7008×4672, bit16');
    expect(result.text).toContain('doc 9: Untitled-1 1000×1000, unsaved changes');
    expect(result.text).toContain('busy with the user (tool: Crop Tool)');
    expect(result.structured).toMatchObject({ connected: true, plugin: { psVersion: '27.10.0' } });
  });

  it('explains when Photoshop is closed, without a tool error', async () => {
    const client = await connectMcp(tempHome());
    const result = await callTool(client, 'ps_status');
    expect(result.isError).toBe(false);
    expect(result.text).toContain('Photoshop is not reachable');
    expect(result.text).toContain('[PS_NOT_RUNNING]');
    expect(result.structured).toMatchObject({ connected: false });
  });
});
