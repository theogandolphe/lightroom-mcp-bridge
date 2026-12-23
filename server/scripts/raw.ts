/**
 * Sends one raw command to the Lightroom plugin and prints the JSON result (developer tool).
 *
 *   npm run raw -- list_presets '{"filter":"Travel"}'
 */
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.js';
import { LrClient } from '../src/lr/client.js';
import { silentLogger } from '../src/log.js';

const [name, rawArgs] = process.argv.slice(2);
if (!name) {
  console.error('Usage: npm run raw -- <command> [json | @file.json]');
  process.exit(2);
}
const json = rawArgs?.startsWith('@') ? readFileSync(rawArgs.slice(1), 'utf8') : rawArgs;
const client = new LrClient({ ...loadConfig(), log: silentLogger, clientName: 'clb-raw', clientVersion: '0' });
try {
  const started = Date.now();
  const result = await client.request(name, json ? JSON.parse(json) : {}, { timeoutMs: Number(process.env.RAW_TIMEOUT_MS ?? 40_000) });
  console.log(JSON.stringify(result, null, 2));
  console.error(`(${Date.now() - started} ms)`);
} catch (error) {
  console.error(error instanceof Error ? `${(error as { code?: string }).code ?? ''} ${error.message}` : error);
  process.exitCode = 1;
} finally {
  client.close();
}
