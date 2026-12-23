/**
 * Packs skill/lightroom-pro-edit into dist/lightroom-pro-edit.zip, the file to upload in the Claude app
 * (Settings > Capabilities > Skills). The archive holds one folder, lightroom-pro-edit/, with SKILL.md at its root.
 *
 *   npm run pack:skill
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { entriesOf, zip } from './zip.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const name = 'lightroom-pro-edit';
const entries = entriesOf(join(root, 'skill', name), name);
if (!entries.some((e) => e.name === `${name}/SKILL.md`)) throw new Error('SKILL.md is missing from the skill folder.');
const out = join(root, 'dist', `${name}.zip`);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, zip(entries));
console.log(`${out} — ${entries.length} file(s): ${entries.map((e) => e.name).join(', ')}`);
