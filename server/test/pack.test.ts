import { readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { productionPackages, shortDescription } from '../scripts/pack.js';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(serverRoot, '..', 'mcpb', 'manifest.json'), 'utf8')) as {
  manifest_version: string;
  name: string;
  server: { type: string; entry_point: string; mcp_config: { command: string; args: string[] } };
  compatibility: { platforms: string[]; runtimes: { node: string } };
  tools: unknown[];
};

describe('extension packaging', () => {
  it('manifest template points to the compiled server', () => {
    expect(manifest.manifest_version).toBe('0.3');
    expect(manifest.name).toBe('claude-lightroom-bridge');
    expect(manifest.server.type).toBe('node');
    expect(manifest.server.entry_point).toBe('server/dist/index.js');
    expect(manifest.server.mcp_config).toMatchObject({ command: 'node', args: ['${__dirname}/server/dist/index.js'] });
    expect(manifest.compatibility.platforms).toEqual(['win32']);
    // Filled at pack time from the running server.
    expect(manifest.tools).toEqual([]);
  });

  it('stages production dependencies only', () => {
    const packages = productionPackages(serverRoot).map((p) => p.split(sep).join('/'));
    expect(packages).toContain('node_modules/sharp');
    expect(packages).toContain('node_modules/zod');
    expect(packages).toContain('node_modules/@modelcontextprotocol/server');
    expect(packages.some((p) => p.startsWith('node_modules/@img/sharp-'))).toBe(true);
    for (const dev of ['vitest', 'typescript', 'tsx', 'luaparse', '@anthropic-ai/mcpb', '@modelcontextprotocol/client']) {
      expect(packages).not.toContain(`node_modules/${dev}`);
    }
  });

  it('shortens tool descriptions to their first sentence', () => {
    expect(shortDescription('Checks that Lightroom Classic is reachable. Call it first.')).toBe('Checks that Lightroom Classic is reachable.');
    expect(shortDescription('Creates a new mask on 1 to 50 photos. Kinds:\n- subject')).toBe('Creates a new mask on 1 to 50 photos.');
    expect(shortDescription(undefined)).toBe('');
    expect(shortDescription('x'.repeat(400)).length).toBe(198);
  });
});
