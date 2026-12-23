/**
 * Test MCP client: starts the server over stdio and calls a tool.
 *
 *   npm run call -- lr_status
 *   npm run call -- get_preview '{"photoId": 123}'
 *   npm run call -- --list          (list the tools)
 *   npm run call -- --dist lr_status (use dist/ instead of the sources)
 *   npm run call -- --verbose ...   (show the server logs)
 *   npm run call -- --session lr_status [label]  (send to the long-lived server of `npm run session`)
 *
 * Returned images are saved to %USERPROFILE%\.claude-lightroom-bridge\call-output\.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHome } from '../src/config.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith('--')));
const positional = argv.filter((a) => !a.startsWith('--'));

// --session: send the call to the long-lived server of `npm run session` (one editing session, no start-up cost).
if (flags.has('--session')) {
  const [name, rawArgs, label] = positional;
  const json = rawArgs?.startsWith('@') ? readFileSync(rawArgs.slice(1), 'utf8') : rawArgs;
  const port = Number(process.env.CLB_SESSION_PORT ?? 47640);
  let out: { text?: string; images?: string[]; ms?: number; isError?: boolean; structured?: unknown; error?: string };
  try {
    const response = await fetch(`http://127.0.0.1:${port}/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, args: json ? JSON.parse(json) : {}, label })
    });
    out = (await response.json()) as typeof out;
  } catch {
    console.error(`No session server on port ${port}: start it with "npm run session" in another terminal.`);
    process.exit(1);
  }
  if (out.error) {
    console.error(out.error);
    process.exit(1);
  }
  console.log(out.text ?? '');
  for (const image of out.images ?? []) console.log(`[image] ${image}`);
  if (flags.has('--json') && out.structured) console.log(JSON.stringify(out.structured, null, 2));
  console.error(`(${out.ms} ms${out.isError ? ', ERROR' : ''})`);
  process.exit(out.isError ? 1 : 0);
}

const useDist = flags.has('--dist');
const args = useDist
  ? [join(root, 'dist', 'index.js')]
  : ['--import', 'tsx', join(root, 'src', 'index.ts')];

const env: Record<string, string> = { ...getDefaultEnvironment() };
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLB_') && process.env[key]) env[key] = process.env[key] as string;
}
if (!env.USERPROFILE && process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;

const transport = new StdioClientTransport({
  command: process.execPath,
  args,
  cwd: root,
  env,
  stderr: flags.has('--verbose') ? 'inherit' : 'ignore'
});
const client = new Client({ name: 'clb-call', version: '0.1.0' });

try {
  await client.connect(transport);
  if (flags.has('--list') || positional.length === 0) {
    const { tools } = await client.listTools();
    for (const tool of tools) console.log(`${tool.name.padEnd(24)} ${tool.title ?? ''}`);
  } else {
    const [name, rawArgs] = positional;
    // `@file.json` reads the arguments from a file (handy for Windows paths with backslashes).
    const json = rawArgs?.startsWith('@') ? readFileSync(rawArgs.slice(1), 'utf8') : rawArgs;
    const toolArgs = json ? (JSON.parse(json) as Record<string, unknown>) : {};
    const started = Date.now();
    const result = await client.callTool({ name: name as string, arguments: toolArgs });
    const outDir = join(defaultHome(), 'call-output');
    let imageIndex = 0;
    for (const block of result.content as Array<Record<string, unknown>>) {
      if (block.type === 'text') console.log(block.text);
      else if (block.type === 'image') {
        mkdirSync(outDir, { recursive: true });
        const ext = block.mimeType === 'image/png' ? 'png' : 'jpg';
        const file = join(outDir, `${name}-${Date.now()}-${imageIndex++}.${ext}`);
        const data = Buffer.from(block.data as string, 'base64');
        writeFileSync(file, data);
        console.log(`[image ${block.mimeType}, ${Math.round(data.length / 1024)} KB] ${file}`);
      } else console.log(JSON.stringify(block));
    }
    if (flags.has('--json') && result.structuredContent) {
      console.log(JSON.stringify(result.structuredContent, null, 2));
    }
    console.error(`(${Date.now() - started} ms${result.isError ? ', ERROR' : ''})`);
    process.exitCode = result.isError ? 1 : 0;
  }
} finally {
  await client.close();
}
