/**
 * Checks the Photoshop plugin (plugin-ps/) without Photoshop:
 * - manifest.json: manifest v5, Photoshop host, startup load, the same version as bridge.js, network limited to
 *   127.0.0.1 (or "all"), full file access;
 * - JavaScript syntax and names that do not exist (TypeScript checks the JS files against ES2022 + DOM, with
 *   `photoshop`, `uxp`, `fs` and `os` declared as untyped modules);
 * - every member called on Photoshop's modules (core, imaging, action, app) and on uxp.host exists in Adobe's
 *   reference copied in docs/ps-uxp/ (skipped with a warning when it is missing, like lint:lua without the SDK);
 * - batchPlay descriptors (`_obj: "…"`) only in plugin-ps/descriptors.js, where each one carries its probe date.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(serverDir, '..');
const pluginDir = join(repo, 'plugin-ps');
const docsDir = join(repo, 'docs', 'ps-uxp');

const problems: string[] = [];
const warnings: string[] = [];

function walk(dir: string): string[] {
  let out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out = out.concat(walk(full));
    else if (entry.endsWith('.js')) out.push(full);
  }
  return out;
}

const files = walk(pluginDir);
const sources = new Map(files.map((file) => [file, readFileSync(file, 'utf8')]));
const rel = (file: string): string => relative(repo, file).replace(/\\/g, '/');

// 1. Manifest
const manifestPath = join(pluginDir, 'manifest.json');
try {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>;
  if (manifest.manifestVersion !== 5) problems.push('manifest.json: manifestVersion must be 5.');
  const host = Array.isArray(manifest.host) ? manifest.host[0] : manifest.host;
  if (host?.app !== 'PS') problems.push('manifest.json: host.app must be "PS".');
  if (host?.data?.apiVersion !== 2) problems.push('manifest.json: host.data.apiVersion must be 2.');
  if (host?.data?.loadEvent !== 'startup') problems.push('manifest.json: host.data.loadEvent must be "startup" (no panel to open).');
  const version = /const VERSION = '([^']+)'/.exec(sources.get(join(pluginDir, 'bridge.js')) ?? '')?.[1];
  if (manifest.version !== version) problems.push(`manifest.json: version ${manifest.version} differs from VERSION ${version} in bridge.js.`);
  const domains = manifest.requiredPermissions?.network?.domains;
  const local = (d: unknown): boolean => typeof d === 'string' && /^(ws|http):\/\/127\.0\.0\.1(:\d+)?$/.test(d);
  if (!(domains === 'all' || (Array.isArray(domains) && domains.length > 0 && domains.every(local)))) {
    problems.push('manifest.json: requiredPermissions.network.domains must list only 127.0.0.1 origins, or be "all".');
  }
  if (manifest.requiredPermissions?.localFileSystem !== 'fullAccess') {
    problems.push('manifest.json: requiredPermissions.localFileSystem must be "fullAccess" (photoshop.json, logs, export folder).');
  }
} catch (error) {
  problems.push(`manifest.json: ${(error as Error).message}`);
}

// 2. Syntax and unknown names, through TypeScript on the JS files
const work = mkdtempSync(join(tmpdir(), 'clb-lint-ps-'));
try {
  writeFileSync(
    join(work, 'ambient.d.ts'),
    ["declare module 'photoshop' { const m: any; export = m; }", "declare module 'uxp' { const m: any; export = m; }",
      "declare module 'fs' { const m: any; export = m; }", "declare module 'os' { const m: any; export = m; }",
      'declare var require: (id: string) => any;', 'declare var module: { exports: any };'].join('\n')
  );
  writeFileSync(
    join(work, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        allowJs: true, checkJs: true, noEmit: true, strict: false, noImplicitAny: false,
        target: 'es2022', module: 'nodenext', lib: ['es2022', 'dom'], types: []
      },
      files: [join(work, 'ambient.d.ts'), ...files]
    })
  );
  const tsc = join(serverDir, 'node_modules', 'typescript', 'bin', 'tsc');
  const run = spawnSync(process.execPath, [tsc, '-p', join(work, 'tsconfig.json'), '--pretty', 'false'], { encoding: 'utf8' });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
  if (run.status !== 0) {
    for (const line of output.split(/\r?\n/).filter(Boolean)) problems.push(line.replace(repo, '').replace(/\\/g, '/'));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

// 3. Members of Photoshop's modules against Adobe's reference
if (!existsSync(docsDir)) {
  warnings.push('docs/ps-uxp/ is missing: Photoshop API names not checked (copy Adobe\'s reference there).');
} else {
  const names = (file: string): Set<string> => {
    const text = readFileSync(join(docsDir, file), 'utf8');
    const found = new Set<string>();
    for (const m of text.matchAll(/^#{2,4}\s+([A-Za-z_][\w]*)/gm)) found.add(m[1] as string);
    for (const m of text.matchAll(/^\|\s*~*([A-Za-z_][\w]*)~*\s*\|/gm)) found.add(m[1] as string);
    return found;
  };
  const api: Record<string, Set<string>> = {
    core: names('ps-reference/media/photoshopcore.md'),
    imaging: names('ps-reference/media/imaging.md'),
    action: names('ps-reference/media/photoshopaction.md'),
    app: names('ps-reference/classes/photoshop.md'),
    host: names('uxp-api/reference-js/modules/uxp/host-information/host.md')
  };
  const patterns: Array<[RegExp, keyof typeof api]> = [
    [/\b(?:photoshop\.)?core\.(\w+)/g, 'core'],
    [/\b(?:photoshop\.)?imaging\.(\w+)/g, 'imaging'],
    [/\b(?:photoshop\.)?action\.(\w+)/g, 'action'],
    [/\b(?:photoshop\.)?app\.(\w+)/g, 'app'],
    [/\buxp\.host\.(\w+)/g, 'host']
  ];
  for (const [file, source] of sources) {
    const code = source.replace(/\/\/.*$/gm, '');
    for (const [pattern, module] of patterns) {
      for (const m of code.matchAll(pattern)) {
        const member = m[1] as string;
        if (!api[module]?.has(member)) problems.push(`${rel(file)}: ${module}.${member} is not in Adobe's reference (docs/ps-uxp).`);
      }
    }
  }
}

// 4. Descriptors only in descriptors.js
for (const [file, source] of sources) {
  if (file.endsWith('descriptors.js')) continue;
  if (/_obj\s*:\s*['"]/.test(source)) problems.push(`${rel(file)}: batchPlay descriptors belong in plugin-ps/descriptors.js, with their probe date.`);
}

for (const warning of warnings) console.warn(`warning: ${warning}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(`lint:ps: ${problems.length} problem(s) in ${files.length} file(s).`);
  process.exit(1);
}
console.log(`lint:ps: ${files.length} file(s) OK.`);
