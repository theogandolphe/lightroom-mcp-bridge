/**
 * Builds dist/claude-lightroom-bridge.mcpb, the extension to install in the Claude app.
 *
 *   npm run pack
 *
 * Steps: compile the server, stage it with its production dependencies only (sharp's Windows build included),
 * start the staged server to read its tool list (which proves the bundle runs on its own), write the manifest,
 * validate and pack it with the official `mcpb` CLI.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { execFileSync, execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(serverRoot, '..');
const stage = join(repo, 'dist', 'mcpb-stage');
const output = join(repo, 'dist', 'claude-lightroom-bridge.mcpb');
const mcpb = join(serverRoot, 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js');

/** Production packages of the server, as paths relative to server/ (from npm itself, so nothing is guessed). */
export function productionPackages(root: string): string[] {
  const out = execSync('npm ls --omit=dev --all --parseable', { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && resolve(line) !== resolve(root))
    .map((line) => relative(root, line));
}

/** First line of a tool description: the manifest shows it in the extension's tool list. */
export function shortDescription(text: string | undefined): string {
  const first = (text ?? '').split('\n')[0]?.trim() ?? '';
  const sentence = /^(.*?[.:])(\s|$)/.exec(first)?.[1] ?? first;
  return sentence.length > 200 ? `${sentence.slice(0, 197)}…` : sentence;
}

async function listTools(entry: string): Promise<Array<{ name: string; description: string }>> {
  // CLB_HOME points to an empty folder: the tool list does not need Lightroom, and no real log is touched.
  const home = join(stage, '..', 'mcpb-probe-home');
  mkdirSync(home, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: dirname(entry),
    env: { ...getDefaultEnvironment(), CLB_HOME: home },
    stderr: 'ignore'
  });
  const client = new Client({ name: 'clb-pack', version: '0.1.0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => ({ name: t.name, description: shortDescription(t.description) }));
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log('1/5 Compiling the server…');
  execSync('npm run -s build', { cwd: serverRoot, stdio: 'inherit' });

  console.log('2/5 Staging the server and its production dependencies…');
  // The stage folder is build output under dist/ (ignored by git): it is rebuilt from scratch each time.
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, 'server'), { recursive: true });
  cpSync(join(serverRoot, 'dist'), join(stage, 'server', 'dist'), { recursive: true, filter: (src) => !src.endsWith('.map') });
  const pkg = JSON.parse(readFileSync(join(serverRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  writeFileSync(
    join(stage, 'server', 'package.json'),
    `${JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', main: 'dist/index.js', license: pkg.license, dependencies: pkg.dependencies }, null, 2)}\n`
  );
  const packages = productionPackages(serverRoot);
  for (const path of packages) cpSync(join(serverRoot, path), join(stage, 'server', path), { recursive: true, dereference: true });
  if (!packages.some((p) => p.split(sep).join('/').startsWith('node_modules/@img/sharp-win32-x64'))) {
    throw new Error("sharp's Windows build (@img/sharp-win32-x64) is not installed: run npm install on Windows x64 first.");
  }
  for (const file of ['README.md', 'LICENSE']) {
    if (existsSync(join(repo, file))) cpSync(join(repo, file), join(stage, file));
  }
  await sharp(join(repo, 'mcpb', 'icon.svg')).resize(512, 512).png().toFile(join(stage, 'icon.png'));

  console.log('3/5 Starting the staged server to read its tools…');
  const tools = await listTools(join(stage, 'server', 'dist', 'index.js'));
  if (tools.length === 0) throw new Error('The staged server lists no tools.');

  console.log('4/5 Writing and validating the manifest…');
  const manifest = JSON.parse(readFileSync(join(repo, 'mcpb', 'manifest.json'), 'utf8')) as Record<string, unknown>;
  manifest.version = pkg.version;
  manifest.tools = tools;
  writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  execFileSync(process.execPath, [mcpb, 'validate', join(stage, 'manifest.json')], { stdio: 'inherit' });

  console.log('5/5 Packing…');
  rmSync(output, { force: true });
  execFileSync(process.execPath, [mcpb, 'pack', stage, output], { stdio: 'inherit' });
  const mb = (statSync(output).size / 1024 / 1024).toFixed(1);
  console.log(`\n${output} — ${mb} MB, ${tools.length} tools, ${packages.length} packages.`);
  console.log('Install it: Claude app > Settings > Extensions > Advanced settings > Install Extension (double-clicking the file does not work).');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
