import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { mkdtemp, mkdir, cp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('production graph API bundles its complete dependency graph and imports without node_modules', async () => {
  execFileSync(process.execPath, ['scripts/build-api.mjs'], { stdio: 'pipe' });
  const first = await readFile('.generated/graph-api.mjs');
  execFileSync(process.execPath, ['scripts/build-api.mjs'], { stdio: 'pipe' });
  assert.deepEqual(await readFile('.generated/graph-api.mjs'), first, 'Identical sources must produce an identical API bundle');
  const metadata = JSON.parse(await readFile('.generated/graph-api.meta.json', 'utf8'));
  const bundled = Object.keys(metadata.inputs);
  for (const dependency of ['eve', 'ai', '@clerk/backend', 'fastify', 'pg']) {
    assert(bundled.some(path => path.includes(`node_modules/${dependency}/`)), `${dependency} must be included in the API bundle`);
  }
  const allowed = new Set([...builtinModules, ...builtinModules.map(name => `node:${name}`), 'pg-native']);
  for (const output of Object.values(metadata.outputs)) {
    for (const dependency of output.imports) {
      assert(!dependency.external || allowed.has(dependency.path), `Unexpected runtime dependency: ${dependency.path}`);
    }
  }
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-api-bundle-'));
  try {
    await mkdir(join(directory, 'api'));
    await mkdir(join(directory, '.generated'));
    await cp('api/graph.mjs', join(directory, 'api/graph.mjs'));
    await cp('.generated/graph-api.mjs', join(directory, '.generated/graph-api.mjs'));
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import handler from './api/graph.mjs';
      if (typeof handler !== 'function') throw new Error('Missing API handler');
      let body;
      const response = { statusCode: 200, setHeader() {}, end(value) { body = JSON.parse(value); } };
      await handler({}, response);
      if (response.statusCode !== 503 || !body.error) throw new Error('Unconfigured API must fail closed');
      console.log('isolated-api-ok');
    `], { cwd: directory, env: { NODE_ENV: 'test' }, encoding: 'utf8' });
    assert.match(output, /isolated-api-ok/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
