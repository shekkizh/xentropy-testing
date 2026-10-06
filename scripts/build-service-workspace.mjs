// Stage the platform-owned generic runtime for disposable remote workspaces.
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist-service-workspace');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
const compiled = spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--ignoreConfig', '--target', 'ES2023', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--strict', '--types', 'node', '--skipLibCheck', '--noEmit', 'false', '--rootDir', 'src/platform', '--outDir', output, 'src/platform/service-workspaces.ts', 'src/platform/service-agent.ts'], { cwd: root, stdio: 'inherit' });
if (compiled.status !== 0) throw new Error('Could not compile the service workspace runtime.');
await copyFile(join(root, 'src/hosting/service-workspace-worker.mjs'), join(output, 'service-workspace-worker.mjs'));
const source = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const dependencies = Object.fromEntries(['@openai/codex', '@openai/codex-sdk'].map(name => {
  const version = source.dependencies[name]?.replace(/^[~^]/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Generic workspace runtime dependencies must have explicit release versions.');
  return [name, version];
}));
await writeFile(join(output, 'package.json'), JSON.stringify({ name: 'xentropy-service-workspace-worker', version: '1.0.0', private: true, type: 'module', dependencies }, null, 2));
console.log('Staged the generic service workspace runtime.');
