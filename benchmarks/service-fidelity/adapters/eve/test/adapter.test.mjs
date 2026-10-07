import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { measureTurn, sanitizeUsage, usageFromEvents, validateRequest } from '../lib/protocol.mjs';
import { executeShell } from '../lib/shell.mjs';

const request = { prompt: 'Prepare the service workspace.', model: 'gpt-6-luna', sandboxName: 'test-sandbox', timeoutMs: 240_000 };
const env = { OPENAI_API_KEY: 'model-secret', VERCEL_TOKEN: 'vercel-secret', VERCEL_TEAM_ID: 'team', VERCEL_PROJECT_ID: 'project' };

test('live validation rejects mock modes and requests containing credentials', () => {
  assert.equal(validateRequest(request, env), request);
  assert.throws(() => validateRequest(request, { ...env, NODE_ENV: 'test' }), /mocking_forbidden/);
  assert.throws(() => validateRequest(request, { ...env, EVE_MOCK_AUTHORED_MODELS: '1' }), /mocking_forbidden/);
  assert.throws(() => validateRequest({ ...request, apiKey: 'secret' }, env), /invalid_request/);
  assert.throws(() => validateRequest({ ...request, timeoutMs: Infinity }, env), /invalid_request/);
  assert.throws(() => validateRequest(request, {}), /missing_model_credentials/);
  assert.throws(() => validateRequest(request, { OPENAI_API_KEY: 'key' }), /missing_sandbox_credentials/);
});

test('measurements preserve unavailable metrics and retain failed-run usage', () => {
  assert.equal(sanitizeUsage(undefined), null);
  assert.deepEqual(sanitizeUsage({ inputTokens: 30, costUsd: undefined, authorization: 'secret' }), { inputTokens: 30 });
  const events = [
    { type: 'step.started', data: { modelId: 'gpt-6-luna' } },
    { type: 'actions.requested', data: { actions: [{ kind: 'tool-call', toolName: 'shell' }] } },
    { type: 'session.failed', data: { usage: { inputTokens: 80, outputTokens: 12 } } },
  ];
  const result = measureTurn({ model: request.model, events, durationMs: 123, errorCode: 'execution_failed' }, env);
  assert.equal(result.state, 'failed');
  assert.deepEqual(result.usage, { inputTokens: 80, outputTokens: 12 });
  assert.equal(result.toolCalls, 1);
  assert.equal(result.summary, null);
});

test('completion requires real model provenance and settled freeform output', () => {
  const events = [
    { type: 'step.started', data: { modelId: 'openai/gpt-6-luna' } },
    { type: 'turn.completed', data: {} },
    { type: 'session.waiting', data: { usage: { inputTokens: 400, outputTokens: 60 } } },
  ];
  const turn = { status: 'waiting', message: 'Done model-secret vercel-secret', toolCalls: [{}], inputRequests: [] };
  const result = measureTurn({ model: request.model, events, turn, durationMs: 12 }, env);
  assert.equal(result.state, 'completed');
  assert.equal(result.summary, 'Done [REDACTED] [REDACTED]');
  assert.equal(result.toolCalls, 1);
  assert.equal(measureTurn({ model: request.model, events: [], turn, durationMs: 12 }, env).errorCode, 'model_provenance_mismatch');
  assert.equal(measureTurn({ model: request.model, events: [{ type: 'step.started', data: { modelId: 'mock-gpt-6-luna' } }], turn, durationMs: 12 }, env).state, 'failed');
  assert.equal(measureTurn({ model: request.model, events, turn: { ...turn, inputRequests: [{}] }, durationMs: 12 }, env).errorCode, 'input_required');
});

test('deadline checkpoints retain completed-call token subtotals marked partial', () => {
  const events = [
    { type: 'step.completed', data: { usage: { inputTokens: 90, outputTokens: 10, costUsd: 0.001 } } },
    { type: 'step.completed', data: { usage: { inputTokens: 160, outputTokens: 50 } } },
  ];
  assert.deepEqual(usageFromEvents(events), { inputTokens: 250, outputTokens: 60, partial: true });
  assert.deepEqual(sanitizeUsage(usageFromEvents(events)), { inputTokens: 250, outputTokens: 60, partial: true });
  assert.equal(usageFromEvents([{ type: 'step.completed', data: {} }]), null);
  events.push({ type: 'session.waiting', data: { usage: { inputTokens: 260, outputTokens: 70 } } });
  assert.deepEqual(usageFromEvents(events), { inputTokens: 260, outputTokens: 70 });
});

test('shell connects to the existing sandbox, bounds output and does not forward credentials', async () => {
  let options;
  const shellEnv = { ...env, FIDELITY_EVE_SANDBOX_NAME: 'test-sandbox', FIDELITY_EVE_DEADLINE: '120000' };
  const result = await executeShell('node --test', { env: shellEnv, now: () => 1000, monotonicNow: () => 0, connect: async getOptions => {
    assert.equal(getOptions.name, 'test-sandbox');
    assert.equal(getOptions.token, 'vercel-secret');
    return { asUser: username => {
      assert.equal(username, 'nobody');
      return { runCommand: async commandOptions => {
      options = commandOptions;
      options.stdout.write('a'.repeat(15_000));
      options.stderr.write('diagnostic');
      return { exitCode: 1 };
    } }; } };
  } });
  assert.equal(options.cmd, 'timeout');
  assert.deepEqual(options.args.slice(0,5), ['--signal=TERM', '--kill-after=2s', '17s', 'node', '-e']);
  assert.equal(options.args.at(-1), 'node --test');
  assert.equal(options.cwd, '/candidate');
  assert.equal(options.timeoutMs, 20_000);
  assert.equal(options.env, undefined);
  assert.equal(result.stdout.length, 12_000);
  assert.equal(result.stderr, 'diagnostic');
  assert.equal(result.truncated, true);
  assert.equal(result.exitCode, 1);
});

test('shell respects the remaining deadline and sanitizes SDK errors', async () => {
  const shellEnv = { ...env, FIDELITY_EVE_SANDBOX_NAME: 'test-sandbox', FIDELITY_EVE_DEADLINE: '47500' };
  const result = await executeShell('false', { env: shellEnv, now: () => 2000, monotonicNow: () => 0, connect: async () => ({ asUser: username => {
    assert.equal(username, 'nobody');
    return { runCommand: async options => { assert.equal(options.timeoutMs, 500); throw new Error('Authorization: vercel-secret'); } }; },
  }) });
  assert.equal(result.errorCode, 'shell_execution_failed');
  assert.equal(JSON.stringify(result).includes('vercel-secret'), false);
  const expired = await executeShell('false', { env: shellEnv, now: () => 48000,
    connect: async () => { throw new Error('must not connect'); } });
  assert.equal(expired.errorCode, 'timeout');
});

test('launcher writes an explicit failed result without starting a model in test mode', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eve-adapter-test-'));
  try {
    const input = join(directory, 'request.json');
    const output = join(directory, 'result.json');
    await writeFile(input, JSON.stringify(request));
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('../run.mjs', import.meta.url)), input, output], {
      env: { ...env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(child.status, 1);
    const result = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(result.state, 'failed');
    assert.equal(result.errorCode, 'mocking_forbidden');
    assert.equal(result.usage, null);
    assert.equal(result.toolCalls, null);
    assert.equal(JSON.stringify(result).includes('secret'), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});


test('Gateway model IDs require only Gateway model credentials and matching provenance', () => {
  const gatewayRequest = { ...request, model: 'zai/glm-5.3-flash' };
  const gatewayEnv = { ...env, OPENAI_API_KEY: undefined, AI_GATEWAY_API_KEY: 'gateway-secret' };
  assert.equal(validateRequest(gatewayRequest, gatewayEnv), gatewayRequest);
  assert.throws(() => validateRequest(gatewayRequest, env), /missing_model_credentials/);
  assert.throws(() => validateRequest({ ...gatewayRequest, model: 'zai/glm/flash' }, gatewayEnv), /invalid_request/);
  const events = [
    { type: 'step.started', data: { modelId: gatewayRequest.model } },
    { type: 'turn.completed', data: {} },
  ];
  const turn = { status: 'waiting', message: 'Done gateway-secret', toolCalls: [], inputRequests: [] };
  const result = measureTurn({ model: gatewayRequest.model, events, turn, durationMs: 1 }, gatewayEnv);
  assert.equal(result.state, 'completed');
  assert.equal(result.summary, 'Done [REDACTED]');
  const fallback = [{ type: 'step.started', data: { modelId: 'openai/gpt-6-luna' } }, events[1]];
  assert.equal(measureTurn({ model: gatewayRequest.model, events: fallback, turn, durationMs: 1 }, gatewayEnv).errorCode, 'model_provenance_mismatch');
});
