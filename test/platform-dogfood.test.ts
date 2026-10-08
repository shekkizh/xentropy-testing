import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { platformDogfoodSpec, PLATFORM_DOGFOOD_SUCCESS, runPlatformDogfood } from '../scripts/test-platform-dogfood.js';
import { serviceProcessEnvironment } from '../src/platform/service-workspaces.js';

test('allowlisted dogfood package runs hosted API assertions and native commands without provider credentials', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-dogfood-package-'));
  try {
    const spec = await platformDogfoodSpec();
    assert.deepEqual(spec.command, ['sh', 'run.sh']);
    const paths = spec.files.map(file => file.path);
    assert.equal(paths.length, new Set(paths).size);
    for (const path of paths) {
      assert.ok(!path.startsWith('web/'), 'Dogfood must use the hosted API rather than a browser or local server.');
      assert.ok(!/(?:^|\/)(?:\.env(?:\..*)?|\.git|\.codex|agents\.ts|service-routes\.ts)$/.test(path), path);
      assert.notEqual(path, 'src/platform/server.ts');
      const target = join(directory, path);
      await mkdir(dirname(target), { recursive: true });
      const file = spec.files.find(file => file.path === path)!;
      await writeFile(target, Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'), { mode: file.executable ? 0o700 : 0o600 });
    }
    // Reuse installed dependencies, while all relative source imports must resolve
    // against the exact package sent to the real outer hosted workspace.
    await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(directory, 'node_modules'), 'dir');
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'dogfood-client.mjs'], {
        cwd: directory, env: serviceProcessEnvironment(), timeout: 30_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString()).slice(-64 * 1024); });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-64 * 1024); });
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.ok(result.stdout.includes(PLATFORM_DOGFOOD_SUCCESS), result.stdout);
    const evidence = result.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
    assert.deepEqual(evidence, [{ executionAdapter: 'internal-materialized-runtime', executions: 2, usedCreditMicroUsd: 100_000 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('outer dogfood fails closed without credentials and retains only sanitized failure evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-dogfood-evidence-'));
  try {
    const output = join(directory, 'report.json');
    const report = await runPlatformDogfood({ XENTROPY_PLATFORM_DOGFOOD_OUTPUT: output, XENTROPY_HOSTED_SANDBOX: 'vercel', VERCEL_TOKEN: 'private-incomplete-provider-credential' });
    assert.equal(report.passed, false);
    assert.equal(report.errorCode, 'missing_sandbox_credentials');
    assert.equal(report.nestedExecutor, 'internal-materialized-runtime-adapter');
    assert.equal(report.clientAssertionsVerified, undefined);
    const evidence = await readFile(output, 'utf8');
    assert.deepEqual(JSON.parse(evidence), report);
    assert.equal(evidence.includes('private-incomplete-provider-credential'), false);
    assert.equal(evidence.includes(directory), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
