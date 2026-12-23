import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SERVER_VERSION } from '../src/config.js';
import { formatPsStatus } from '../src/tools/ps-status.js';
import { formatStatus } from '../src/tools/status.js';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

describe('version', () => {
  it('is the same in the server, its package and the plugin', () => {
    const pkg = JSON.parse(read('server/package.json')) as { version: string };
    expect(SERVER_VERSION).toBe(pkg.version);
    expect(read('plugin/ClaudeBridge.lrplugin/Config.lua')).toContain(`PLUGIN_VERSION = '${SERVER_VERSION}',`);
    const [major, minor, revision] = SERVER_VERSION.split('.');
    expect(read('plugin/ClaudeBridge.lrplugin/Info.lua')).toContain(
      `VERSION = { major = ${major}, minor = ${minor}, revision = ${revision},`
    );
    expect((JSON.parse(read('plugin-ps/manifest.json')) as { version: string }).version).toBe(SERVER_VERSION);
    expect(read('plugin-ps/bridge.js')).toContain(`const VERSION = '${SERVER_VERSION}';`);
  });

  it('ps_status says which side is behind', () => {
    expect(formatPsStatus({ psVersion: '27.10.0', pluginVersion: '0.8.1' }, '0.8.1')).toBe(
      'Photoshop 27.10.0 — Claude Bridge plugin 0.8.1, server 0.8.1\nNo document open.'
    );
    expect(formatPsStatus({ pluginVersion: '0.1.0' }, '0.8.1')).toContain('install the latest claude-photoshop-bridge.ccx');
    expect(formatPsStatus({ pluginVersion: '0.9.0' }, '0.8.1')).toContain('install the latest extension');
  });

  it('lr_status says which side is behind', () => {
    expect(formatStatus({ lrVersion: '16.0.1', pluginVersion: '0.8.0' }, '0.8.0')).toBe(
      'Lightroom Classic 16.0.1 — Claude Bridge plugin 0.8.0, server 0.8.0'
    );
    expect(formatStatus({ pluginVersion: '0.1.0' }, '0.8.0')).toContain('reload the plugin in Lightroom');
    expect(formatStatus({ pluginVersion: '0.9.0' }, '0.8.0')).toContain('install the latest extension');
    // Lanes (0.11): a plugin that reports them says what runs; one that does not yet (not reloaded) says so.
    const lanes = formatStatus({ pluginVersion: '0.11.0', lanes: { waiting: 2, running: ['denoise', 'export_previews'] } }, '0.11.0');
    expect(lanes).toContain('Plugin commands running: denoise, export_previews; waiting: 2');
    expect(formatStatus({ pluginVersion: '0.11.0', lanes: { waiting: 0, running: [] } }, '0.11.0')).not.toContain('Plugin commands');
    expect(formatStatus({ pluginVersion: '0.11.0', lanes: { waiting: 0, running: [], serial: true } }, '0.11.0')).toContain('".serial"');
    expect(formatStatus({ pluginVersion: '0.11.0', queueLength: 3 }, '0.11.0')).toContain('still runs commands one at a time');
    expect(formatStatus({ pluginVersion: '0.10.0', queueLength: 3 }, '0.10.0')).not.toContain('still runs commands');
  });
});
