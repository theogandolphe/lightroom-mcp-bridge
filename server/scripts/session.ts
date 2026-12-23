/**
 * Development session: keeps one MCP server process (so one bridge connection and one editing session) alive
 * and takes tool calls over HTTP on 127.0.0.1, so a series of `npm run call -- --session …` behaves like one
 * conversation in the Claude app: one "Claude – before …" snapshot per photo, no server start per call, and
 * timings that are those of a long-lived server.
 *
 *   npm run session                 (start; stops with Ctrl+C or POST /stop)
 *   npm run session -- --dist       (use dist/ instead of the sources)
 *   npm run session -- --serial     (one call at a time, in arrival order; by default calls run side by side)
 *   npm run call -- --session get_preview '{"id": 123, "stats": true}'
 *
 * POST /call  {"name": "...", "args": {...}, "label"?: "file prefix for the images"}
 *   → {"text": "...", "images": ["path", …], "ms": 123, "isError": false, "structured"?: {...}}
 * GET  /tools → the tool list.   POST /stop → closes the server.
 *
 * Local only (127.0.0.1), no authentication: a developer tool, not part of the extension.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHome } from '../src/config.js';

export const SESSION_PORT = Number(process.env.CLB_SESSION_PORT ?? 47640);

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const args = flags.has('--dist') ? [join(root, 'dist', 'index.js')] : ['--import', 'tsx', join(root, 'src', 'index.ts')];

const env: Record<string, string> = { ...getDefaultEnvironment() };
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLB_') && process.env[key]) env[key] = process.env[key] as string;
}
if (!env.USERPROFILE && process.env.USERPROFILE) env.USERPROFILE = process.env.USERPROFILE;
// The session server is a developer tool: it also offers lr_raw (one raw plugin command).
env.CLB_DEV_TOOLS = '1';
// Lightroom takes one client at a time and a server keeps the connection 10 minutes after its last call: two
// session servers (two worktrees) or a session server and the Claude app would lock each other out. A session
// server lets go after 20 s instead (the next call reconnects in about half a second; the editing session and
// its snapshots stay, they belong to the process). CLB_IDLE_RELEASE_MS overrides it.
if (!env.CLB_IDLE_RELEASE_MS) env.CLB_IDLE_RELEASE_MS = '20000';

const transport = new StdioClientTransport({
  command: process.execPath,
  args,
  cwd: root,
  env,
  stderr: flags.has('--verbose') ? 'inherit' : 'ignore'
});
const client = new Client({ name: 'clb-session', version: '0.1.0' });
await client.connect(transport);

const outDir = join(defaultHome(), 'call-output');
mkdirSync(outDir, { recursive: true });

function safeLabel(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 60) : '';
}

async function body(request: import('node:http').IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

// Calls run side by side, as the Claude app sends them when several agents share one server (the plugin's lanes
// keep the order of calls on one photo). --serial runs them one at a time, in arrival order.
const serialCalls = flags.has('--serial');
let queue: Promise<unknown> = Promise.resolve();
let callCount = 0;

const http = createServer((request, response) => {
  const reply = (status: number, value: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  };
  void (async () => {
    try {
      if (request.method === 'GET' && request.url === '/tools') {
        const { tools } = await client.listTools();
        reply(200, { tools: tools.map((t) => ({ name: t.name, title: t.title })) });
      } else if (request.method === 'POST' && request.url === '/stop') {
        reply(200, { stopping: true });
        await client.close();
        http.close();
      } else if (request.method === 'POST' && request.url === '/call') {
        const input = JSON.parse(await body(request)) as { name: string; args?: Record<string, unknown>; label?: string };
        const call = ++callCount;
        const work = async () => {
          const started = Date.now();
          const result = await client.callTool({ name: input.name, arguments: input.args ?? {} });
          const ms = Date.now() - started;
          const texts: string[] = [];
          const images: string[] = [];
          for (const block of result.content as Array<Record<string, unknown>>) {
            if (block.type === 'text') texts.push(block.text as string);
            else if (block.type === 'image') {
              const ext = block.mimeType === 'image/png' ? 'png' : 'jpg';
              const prefix = safeLabel(input.label) || `${input.name}-${Date.now()}-${call}`;
              const file = join(outDir, `${prefix}${images.length > 0 ? `-${images.length}` : ''}.${ext}`);
              writeFileSync(file, Buffer.from(block.data as string, 'base64'));
              images.push(file);
            }
          }
          return { text: texts.join('\n'), images, ms, isError: result.isError === true, structured: result.structuredContent };
        };
        const run = serialCalls ? queue.then(work) : work();
        if (serialCalls) queue = run.catch(() => undefined);
        reply(200, await run);
      } else {
        reply(404, { error: 'unknown route' });
      }
    } catch (error) {
      reply(500, { error: error instanceof Error ? error.message : String(error) });
    }
  })();
});

http.listen(SESSION_PORT, '127.0.0.1', () => {
  console.log(`Session server on http://127.0.0.1:${SESSION_PORT} (images in ${outDir})`);
});
