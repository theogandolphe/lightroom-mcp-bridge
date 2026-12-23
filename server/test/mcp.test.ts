import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { connectMcp as connect, onCleanup } from './helpers.js';
import { FakeLightroom } from './fake-lightroom.js';

describe('MCP server', () => {
  it('exposes lr_status as read-only', async () => {
    const client = await connect(mkdtempSync(join(tmpdir(), 'clb-mcp-')));
    const { tools } = await client.listTools();
    const status = tools.find((t) => t.name === 'lr_status');
    expect(status?.annotations?.readOnlyHint).toBe(true);
  });

  it('every tool refuses an argument it does not know (a mistyped name must not be dropped silently)', async () => {
    const client = await connect(mkdtempSync(join(tmpdir(), 'clb-mcp-')));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(30);
    const loose = tools.filter((t) => (t.inputSchema as { additionalProperties?: unknown }).additionalProperties !== false).map((t) => t.name);
    expect(loose).toEqual([]);
    const result = await client.callTool({ name: 'create_mask', arguments: { ids: [1], kind: 'subject', adjustments: { Exposure: 0.3 } } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('adjustments');
  });

  it('lr_status summarizes the Lightroom state', async () => {
    const fake = new FakeLightroom();
    await fake.start();
    onCleanup(() => fake.stop());
    fake.handlers.status = () => ({
      pluginVersion: '0.1.0',
      lrVersion: '15.6',
      module: 'develop',
      catalog: { name: 'Travel 2026', path: 'C:\\Travel 2026.lrcat' },
      selection: { count: 3, activePhoto: { id: 42, fileName: 'DSC01234.ARW' } }
    });
    const client = await connect(fake.home);
    const result = await client.callTool({ name: 'lr_status', arguments: {} });
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(text).toContain('Lightroom Classic 15.6');
    expect(text).toContain('Travel 2026');
    expect(text).toContain('DSC01234.ARW');
    expect(result.structuredContent).toMatchObject({ connected: true });
  });

  it('lr_status explains when Lightroom is closed, without a tool error', async () => {
    const client = await connect(mkdtempSync(join(tmpdir(), 'clb-mcp-')));
    const result = await client.callTool({ name: 'lr_status', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ connected: false, error: { code: 'LR_NOT_RUNNING' } });
  });
});
