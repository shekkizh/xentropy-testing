import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workerSource = await readFile(new URL('../runtime/codex.mjs', import.meta.url), 'utf8');
const realSdk = import.meta.resolve('@openai/codex-sdk');

async function runOfflineWorker(terminal) {
  const directory = await mkdtemp(join(tmpdir(), 'codex-worker-regression-'));
  let child;
  let watchdog;
  let timedOut = false;
  try {
    const packageDirectory = join(directory, 'node_modules/@openai/codex-sdk');
    await mkdir(packageDirectory, { recursive: true });
    const fakeCli = join(directory, 'fake-codex.mjs');
    // The real SDK launches this local fake executable. Its descendant retains
    // stdout/stderr after the SDK kills the CLI, reproducing a service left
    // running by an agent. No network, credentials, model or Sandbox is involved.
    await writeFile(fakeCli, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
writeFileSync(${JSON.stringify(join(directory, 'pipe-holder.json'))}, JSON.stringify({ pid: descendant.pid }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'offline-thread' }));
console.log(JSON.stringify({ type: 'turn.started' }));
console.log(JSON.stringify(${JSON.stringify(terminal)}));
// A failure must not be overwritten by a later completion event.
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 99, output_tokens: 99, cached_input_tokens: 0 } }));
setTimeout(() => {}, 30000);
`);
    await chmod(fakeCli, 0o700);
    await writeFile(join(packageDirectory, 'package.json'), JSON.stringify({ type: 'module', exports: './index.mjs' }));
    await writeFile(join(packageDirectory, 'index.mjs'), `
import { Codex as RealCodex } from ${JSON.stringify(realSdk)};
export class Codex extends RealCodex {
  constructor(options) { super({ ...options, codexPathOverride: ${JSON.stringify(fakeCli)} }); }
}
`);
    const worker = join(directory, 'worker.mjs');
    const request = join(directory, 'request.json');
    const result = join(directory, 'result.json');
    await writeFile(worker, workerSource);
    await writeFile(request, JSON.stringify({ prompt: 'Synthetic offline protocol test', model: 'offline-model', timeoutMs: 15_000 }));
    child = spawn(process.execPath, [worker, request, result, join(directory, 'home')], {
      detached: true, stdio: 'ignore', env: { PATH: process.env.PATH },
    });
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    watchdog = setTimeout(() => { timedOut = true; killGroup(); }, 3000);
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(watchdog);
    assert.equal(timedOut, false, 'worker remained alive after writing its terminal result because a descendant held inherited pipes');
    assert.equal(status.code, 0);
    assert.equal(status.signal, null);
    assert.ok(Number.isInteger(JSON.parse(await readFile(join(directory, 'pipe-holder.json'), 'utf8')).pid));
    return JSON.parse(await readFile(result, 'utf8'));
  } finally {
    clearTimeout(watchdog);
    // The guest host normally stops the whole Sandbox. In this offline test,
    // kill the dedicated worker group even after its leader has exited.
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    await rm(directory, { recursive: true, force: true });
  }
}

test('Codex worker exits after turn.completed even when descendants retain SDK pipes', { timeout: 6000 }, async () => {
  const usage = { input_tokens: 12, output_tokens: 3, cached_input_tokens: 5, cache_write_input_tokens: 2 };
  const result = await runOfflineWorker({ type: 'turn.completed', usage });
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.usage, usage);
  assert.equal(result.model, 'offline-model');
  assert.equal(result.errorCode, undefined);
});

test('Codex worker retains a failed terminal event and exits with inherited pipes open', { timeout: 6000 }, async () => {
  const result = await runOfflineWorker({ type: 'turn.failed', error: { message: 'Synthetic provider failure' } });
  assert.equal(result.state, 'failed');
  assert.equal(result.errorCode, 'model_turn_failed');
  assert.equal(result.usage, null);
});
