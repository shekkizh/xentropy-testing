import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist-core');
const sourcePackage = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const dependencyNames = ['@openai/codex-sdk', '@openai/codex', 'ajv'];
const dependencies = Object.fromEntries(dependencyNames.map(name => {
  const version = sourcePackage.dependencies[name];
  if (!version) throw new Error(`Missing core dependency: ${name}`);
  return [name, version];
}));

await rm(output, { recursive: true, force: true });
await mkdir(output);
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--project', 'tsconfig.core.json'], {
  cwd: root, stdio: 'inherit'
});

// Imports are compiled from the real source graph. Fail if a future change pulls
// platform code or a hosted provider across the core package boundary.
const modules = ['index', 'component', 'codex', 'runtime', 'sandbox', 'workflow'];
const expected = new Set(modules.flatMap(name => [`${name}.js`, `${name}.d.ts`]));
const emitted = await readdir(output);
if (emitted.length !== expected.size || emitted.some(name => !expected.has(name))) {
  throw new Error(`Unexpected core build output: ${emitted.join(', ')}. Keep platform/provider implementations outside the core import graph.`);
}
await copyFile(join(root, 'src/codex-exec.mjs'), join(output, 'codex-exec.mjs'));
await chmod(join(output, 'codex-exec.mjs'), 0o755);
await copyFile(join(root, 'docs/core.md'), join(output, 'README.md'));
await writeFile(join(output, 'package.json'), `${JSON.stringify({
  name: '@xentropy/core', version: sourcePackage.version, private: true,
  type: 'module', description: 'Contract-driven component simulation and workflow runtime',
  main: './index.js', types: './index.d.ts',
  exports: { '.': { types: './index.d.ts', import: './index.js' } },
  files: ['*.js', '*.d.ts', 'codex-exec.mjs', 'README.md'],
  engines: { node: '>=22' }, dependencies
}, null, 2)}\n`);
console.log(`Built private @xentropy/core: ${modules.length} modules, ${dependencyNames.length} runtime dependencies.`);
