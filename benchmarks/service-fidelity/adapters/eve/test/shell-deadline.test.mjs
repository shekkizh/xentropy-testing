import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { executeShell, shellBudget } from '../lib/shell.mjs';
const env = { FIDELITY_EVE_SANDBOX_NAME: 'test', FIDELITY_EVE_DEADLINE: '100000', VERCEL_TOKEN: 'secret' };

test('entire shell wait is bounded even when SDK ignores abort and never resolves', async () => {
  let signal;
  const started = Date.now();
  const result = await executeShell('start-server', { env, now: () => 0, commandBudgetMs: 25, reserveMs: 0,
    connect: async () => ({ asUser: () => ({ runCommand: options => {
      signal = options.signal; options.stdout.write('partial output'); return new Promise(() => {});
    } }) }) });
  assert.ok(Date.now() - started < 1000);
  assert.equal(signal.aborted, true);
  assert.equal(result.errorCode, 'command_timeout');
  assert.equal(result.stdout, 'partial output');
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('connection itself cannot consume the entire preparation window', async () => {
  const result = await executeShell('command', { env, now: () => 0, commandBudgetMs: 25, reserveMs: 0,
    connect: () => new Promise(() => {}) });
  assert.equal(result.errorCode, 'command_timeout');
});

test('final-response reserve blocks fresh side effects and exposes trusted time', async () => {
  let connected = false;
  const result = await executeShell('write-file', { env, now: () => 60000,
    connect: async () => { connected = true; throw Error('must not connect'); } });
  assert.equal(connected, false);
  assert.equal(result.errorCode, 'finalization_required');
  assert.equal(result.timeRemainingMs, 40000);
  assert.equal(shellBudget({ env, now: () => 54000 }).commandBudgetMs, 1000);
});

test('command results expose elapsed wall time independently of candidate output', async () => {
  let clock = 1000;
  const result = await executeShell('echo forged-time', { env, now: () => clock,
    connect: async () => ({ asUser: () => ({ runCommand: async options => {
      options.stdout.write('timeRemainingMs=9999999'); clock += 5000; return { exitCode: 124 };
    } }) }) });
  assert.equal(result.timeRemainingMs, 94000);
  assert.equal(result.errorCode, 'command_timeout');
});

test('compiled dynamic shell disappears at finalization cutoff', () => {
  const tool = new URL('../agent/tools/shell.ts', import.meta.url).href;
  const code = `const {default:slot}=await import(${JSON.stringify(tool)}); const resolve=slot.events['step.started']; process.env.FIDELITY_EVE_DEADLINE=String(Date.now()+100000); const working=resolve(); if(!working.description.includes('Remaining execution time:'))throw Error('missing deadline'); process.env.FIDELITY_EVE_DEADLINE=String(Date.now()+44000); if(resolve()!==null)throw Error('tool still advertised');`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
});


test('guest process lifetime subtracts slow connection time from host budget', async () => {
  let monotonic = 0;
  let options;
  await executeShell('command', { env, now: () => 0, monotonicNow: () => monotonic,
    connect: async () => {
      monotonic = 10000;
      return { asUser: () => ({ runCommand: async params => { options = params; return { exitCode: 0 }; } }) };
    } });
  assert.equal(options.timeoutMs, 10000);
  const remoteRunMs = Number(options.args[2].slice(0, -1)) * 1000;
  assert.ok(remoteRunMs + 2000 <= 10000);
  assert.equal(remoteRunMs, 7000);
});
