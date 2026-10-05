// Stage the installed public package for the optional hosted worker.
// Core source is maintained only in shekkizh/xentropy-core.
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const packageName = process.argv[2] ?? '@xentropy/core';
if (!['@xentropy/core', '@xentropy/service-core'].includes(packageName)) throw new Error('Choose a configured core dependency.');
const output = join(root, packageName === '@xentropy/core' ? 'dist-core' : 'dist-service-core');
const packageDirectory = dirname(fileURLToPath(import.meta.resolve(`${packageName}/package.json`)));
const manifest = JSON.parse(await readFile(join(packageDirectory, 'package.json'), 'utf8'));
if (manifest.name !== '@xentropy/core' || manifest.license !== 'Apache-2.0') throw new Error('Install the public @xentropy/core package before building the hosted artifact.');
const files = await readdir(join(packageDirectory, 'dist'));
const allowed = new Set(['index', 'component', 'codex', 'runtime', 'sandbox', 'workflow', 'workspace', 'cli'].flatMap(name => [`${name}.js`, `${name}.d.ts`]).concat('codex-exec.mjs'));
if (files.length !== allowed.size || files.some(name => !allowed.has(name))) throw new Error('Unexpected files in the installed core package.');
await rm(output, {recursive: true, force: true});
await mkdir(output);
for (const name of files) await copyFile(join(packageDirectory, 'dist', name), join(output, name));
await chmod(join(output, 'codex-exec.mjs'), 0o755);
for (const name of ['README.md', 'LICENSE', 'NOTICE']) await copyFile(join(packageDirectory, name), join(output, name));
const {scripts: _scripts, bin: _bin, devDependencies: _dev, ...artifact} = manifest;
await writeFile(join(output, 'package.json'), `${JSON.stringify({...artifact, main: './index.js', types: './index.d.ts', exports: {
  '.': {types: './index.d.ts', import: './index.js'},
  './sandbox': {types: './sandbox.d.ts', import: './sandbox.js'},
  './package.json': './package.json'
}, files: ['*.js', '*.d.ts', 'codex-exec.mjs', 'README.md', 'LICENSE', 'NOTICE']}, null, 2)}\n`);
console.log(`Staged ${packageName} ${manifest.version} from the installed dependency.`);
