import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { servicePreparationConfiguration } from '../src/service/config.js';
import { ServiceStore } from '../src/service/store.js';
import type { HostedServiceWorkspaceResult } from '../src/hosting/service-workspace.js';

const model = 'zai/glm-5.3-flash';
const preparation = { provider: 'eve' as const, model, observedModels: [model], usage: { inputTokens: 1200, outputTokens: 80, costUsd: 0.0006 }, durationMs: 42, toolCalls: 3, traceId: 'prepare-abc123' };
async function fixture(keys: { gatewayApiKey?: string; apiKey?: string }) {
  const directory = await mkdtemp(join(tmpdir(), 'eve-service-test-'));
  const store = await ServiceStore.open(directory);
  const account = await store.createAccount('eve-team', 'free');
  await store.close();
  let executions = 0;
  const options: ServiceOptions = { directory, allowedModels: [model], modelCreditRates: { [model]: 100_000 },
    workspaces: { enabled: true, trustedPreparation: true, preparationProvider: 'eve', artifactDirectory: 'unused-test-artifact', ...keys },
    workspaceExecutor: async (request, configured): Promise<HostedServiceWorkspaceResult> => {
      executions++;
      assert.equal(configured.preparationProvider, 'eve');
      assert.equal(configured.gatewayApiKey, keys.gatewayApiKey);
      return { record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: request.spec.command!,
        state: 'ready', output: 'Prepared native software.', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
        spec: { ...request.spec, files: [{ path: 'run.sh', content: '#!/bin/sh\nexit 0\n', executable: true }] },
        hosting: { provider: 'vercel-sandbox', sandboxName: 'test-disposable-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' },
        preparation: structuredClone(preparation) };
    } };
  const app = await createService(options);
  const headers = { authorization: `Bearer ${account.token}` };
  const created = await app.inject({ method: 'POST', url: '/v1/workspaces', headers,
    payload: { name: 'Eve native workflow', instructions: 'Implement and test native software.', files: [], command: ['sh', 'run.sh'] } });
  assert.equal(created.statusCode, 201, created.body);
  const id = created.json().id;
  const request = { method: 'POST' as const, url: `/v1/workspaces/${id}/prepare`, headers: { ...headers, 'idempotency-key': 'eve-prepare-operation' }, payload: { model } };
  return { app, directory, headers, request, options, executions: () => executions,
    async close() { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('remote configuration defaults to Eve GLM and keeps Codex an explicit provider', () => {
  const gateway = servicePreparationConfiguration({ AI_GATEWAY_API_KEY: 'test-gateway-key' });
  assert.equal(gateway.preparationProvider, 'eve');
  assert.deepEqual(gateway.allowedModels, [model]);
  assert.equal(gateway.gatewayApiKey, 'test-gateway-key');
  assert.equal(gateway.apiKey, undefined);
  const codex = servicePreparationConfiguration({ XENTROPY_SERVICE_AGENT: 'codex', CODEX_MODEL: 'chosen-codex-model', CODEX_API_KEY: 'test-codex-key' });
  assert.equal(codex.preparationProvider, 'codex');
  assert.deepEqual(codex.allowedModels, ['chosen-codex-model']);
  assert.throws(() => servicePreparationConfiguration({ XENTROPY_SERVICE_AGENT: 'unknown' }), /must be eve or codex/);
});

test('Eve availability and admissions require the Gateway key independently of Codex credentials', async () => {
  const missing = await fixture({ apiKey: 'test-codex-key' });
  try {
    const capabilities = (await missing.app.inject({ url: '/v1/capabilities' })).json();
    assert.equal(capabilities.provider, 'eve');
    assert.equal(capabilities.serviceWorkspaces.prepareAvailable, false);
    const denied = await missing.app.inject(missing.request);
    assert.equal(denied.statusCode, 503, denied.body);
    assert.equal(denied.json().code, 'hosting_disabled');
    assert.equal(missing.executions(), 0);
    assert.equal((await missing.app.inject({ url: '/v1/subscription', headers: missing.headers })).json().admittedCalls, 0);
  } finally { await missing.close(); }
  const gateway = await fixture({ gatewayApiKey: 'test-gateway-key' });
  try {
    const capabilities = (await gateway.app.inject({ url: '/v1/capabilities' })).json();
    assert.equal(capabilities.serviceWorkspaces.prepareAvailable, true);
    const prepared = await gateway.app.inject(gateway.request);
    assert.equal(prepared.statusCode, 200, prepared.body);
    assert.equal(gateway.executions(), 1);
    assert.equal(prepared.body.includes('test-gateway-key'), false);
  } finally { await gateway.close(); }
});

test('Eve usage and opaque trace metadata persist and replay without allocating another execution', async () => {
  const f = await fixture({ gatewayApiKey: 'test-gateway-key' });
  let reopened: Awaited<ReturnType<typeof createService>> | undefined;
  try {
    const first = await f.app.inject(f.request);
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(first.json().preparation, preparation);
    assert.equal(first.json().replayed, false);
    const replay = await f.app.inject(f.request);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().callId, first.json().callId);
    assert.deepEqual(replay.json().preparation, preparation);
    assert.equal(f.executions(), 1);
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.deepEqual(usage.records[0].inferenceUsage, preparation.usage);
    assert.deepEqual(usage.records[0].preparation, preparation);
    assert.equal(JSON.stringify(usage).includes(f.directory), false);
    await f.app.close();
    const persisted = JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8'));
    assert.deepEqual(persisted.calls[0].workspaceResult.preparation, preparation);
    reopened = await createService({ ...f.options, workspaces: { ...f.options.workspaces, enabled: false, gatewayApiKey: undefined },
      workspaceExecutor: async () => { throw new Error('Replay must not launch a worker.'); } });
    const restored = await reopened.inject(f.request);
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal(restored.json().replayed, true);
    assert.equal(restored.json().callId, first.json().callId);
    assert.deepEqual(restored.json().preparation, preparation);
    assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 1);
  } finally { await reopened?.close(); await f.close(); }
});
