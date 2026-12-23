/**
 * Packs plugin-ps/ into dist/claude-photoshop-bridge.ccx, the Photoshop plugin for daily use (a plugin loaded with
 * the UXP Developer Tool is lost when Photoshop restarts). A .ccx is a zip with manifest.json at its root (Adobe,
 * "Packaging Your Plugin"); Creative Cloud installs it on a double click ("Install locally"), or
 * scripts\install.ps1 hands it to Adobe's UnifiedPluginInstallerAgent.
 *
 *   npm run pack:ps
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_VERSION } from '../src/config.js';
import { entriesOf, zip } from './zip.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = join(root, 'plugin-ps');
const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8')) as { id: string; version: string };
if (manifest.version !== SERVER_VERSION) {
  throw new Error(`plugin-ps/manifest.json is ${manifest.version}, the server ${SERVER_VERSION}: one number everywhere.`);
}
// Hidden files (editor or developer markers) stay out of the package.
const entries = entriesOf(source, '').filter((e) => !e.name.split('/').some((part) => part.startsWith('.')));
if (!entries.some((e) => e.name === 'manifest.json')) throw new Error('manifest.json is missing from plugin-ps.');
const out = join(root, 'dist', 'claude-photoshop-bridge.ccx');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, zip(entries));
console.log(`${out} — ${manifest.id} ${manifest.version}, ${entries.length} file(s): ${entries.map((e) => e.name).join(', ')}`);
