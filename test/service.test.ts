import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadComponentPackage, type ComponentPackage } from '@xentropy/service-core';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { ServiceStore } from '../src/service/store.js';
import { HostedExecutionError, type HostedComponentRecord } from '../src/hosting/vercel.js';

const component: ComponentPackage = {
  definition: { id: 'echo', version: '1.0.0', description: 'Test service', context: ['spec.md'],
    operation: { name: 'echo', path: '/echo/check', inputSchema: { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'string' } } },
      responses: { '200': { type: 'object', additionalProperties: false, required: ['value'], properties: { value: { type: 'string' } } }, '409': { type: 'object', required: ['value'], properties: { value: { type: 'string' } } } } } },
  documents: { 'spec.md': 'Return the given value. Respond 409 to conflict.' }
};
const opts = { enabled: true, apiKey: 'test-operator-key', coreDirectory: 'unused-test-artifact' };
const result = (request: Parameters<NonNullable<ServiceOptions['executor']>>[0]): HostedComponentRecord => {
  const revision = loadComponentPackage(request.component).revision;
  return { id: 'provider-call', componentId: 'echo', revision, model: request.model, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    result: { status: (request.input as { value: string }).value === 'conflict' ? 409 : 200, body: request.input as Record<string, unknown>, trace: { source: 'codex', revision, requestId: 'test-request', component: 'echo', version: '1.0.0', durationMs: 10 } } };
};
async function fixture(executor: NonNullable<ServiceOptions['executor']> = async request => result(request), overrides: Partial<ServiceOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-service-test-'));
  const store = await ServiceStore.open(directory);
  const account = await store.createAccount('team-one', 'free');
  const second = await store.createAccount('team-two', 'free');
  await store.close();
  const app = await createService({ directory, hosted: opts, allowedModels: ['model', 'selected-model'], executor, ...overrides });
  const headers = { authorization: `Bearer ${account.token}` };
  const publish = await app.inject({ method: 'POST', url: '/v1/components', headers, payload: component });
  assert.equal(publish.statusCode, 201, publish.body);
  const published = publish.json();
  return { app, directory, account, second, headers, published,
    close: async () => { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}
test('account-scoped immutable endpoints preserve native errors, validate preflight and persist idempotency', async () => {
  let executions = 0;
  let date = new Date('2026-10-05T00:00:00Z');
  const f = await fixture(async request => { executions++; return result(request); }, { now: () => date });
  const invoke = (key: string, value: string) => f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': key }, payload: { input: { value }, model: 'selected-model' } });
  try {
    assert.equal((await f.app.inject({ url: '/v1/plans' })).json().billingActive, false);
    assert.equal((await f.app.inject({ url: '/v1/subscription' })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: f.published.invoke, headers: { authorization: `Bearer ${f.second.token}`, 'idempotency-key': 'other-account' }, payload: { input: { value: 'hello' }, model: 'model' } })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: f.published.invoke, headers: f.headers, payload: { input: { value: 'hello' }, model: 'model' } })).statusCode, 400);
    assert.equal((await f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'invalid-input' }, payload: { input: {}, model: 'model' } })).json().code, 'invalid_input');
    assert.equal((await f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'invalid-mode' }, payload: { input: { value: 'hello' }, model: 'model', mode: 'real' } })).statusCode, 400);
    const permissive = structuredClone(component); permissive.definition.id = 'permissive'; permissive.definition.operation.inputSchema = {};
    const permissiveEndpoint = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: permissive })).json().invoke;
    assert.equal((await f.app.inject({ method: 'POST', url: permissiveEndpoint, headers: { ...f.headers, 'idempotency-key': 'missing-input' }, payload: { model: 'model' } })).statusCode, 400);
    const malformedPath = structuredClone(component); malformedPath.definition.operation.path = '/quote?currency=usd';
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: malformedPath })).json().code, 'invalid_operation_path');
    for (const schema of [{ type: 'string', pattern: '^(a+)+$' }, { $id: 'https://same-schema.example/input', type: 'string' }, { $ref: '#/$defs/repeated' }, { type: 'object', properties: { value: { type: 'string', pattern: '^(a+)+$' } } }]) {
      const unsafe = structuredClone(component); unsafe.definition.operation.inputSchema = schema;
      assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: unsafe })).json().code, 'unsupported_free_schema');
    }
    const overflow = await f.app.inject({ method: 'POST', url: permissiveEndpoint, headers: { ...f.headers, 'idempotency-key': 'overflow-input', 'content-type': 'application/json' }, payload: '{"input":1e400,"model":"model"}' });
    assert.equal(overflow.json().code, 'invalid_input');
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 0);
    const first = await invoke('request-one', 'hello');
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().result.body.value, 'hello');
    assert.equal((await invoke('request-one', 'different')).json().code, 'idempotency_conflict');
    const replay = await invoke('request-one', 'hello');
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().callId, first.json().callId);
    const nativeReplay = await f.app.inject({ method: 'POST', url: f.published.native, headers: { ...f.headers, 'idempotency-key': 'request-one', 'x-xentropy-model': 'selected-model' }, payload: { value: 'hello' } });
    assert.equal(nativeReplay.statusCode, 200, nativeReplay.body);
    assert.equal(nativeReplay.headers['x-xentropy-replayed'], 'true');
    date = new Date(date.getTime() + 60_001);
    const native = await f.app.inject({ method: 'POST', url: f.published.native, headers: { ...f.headers, 'idempotency-key': 'native-conflict', 'x-xentropy-model': 'selected-model' }, payload: { value: 'conflict' } });
    assert.equal(native.statusCode, 409, native.body);
    assert.deepEqual(native.json(), { value: 'conflict' });
    assert.equal(native.headers['x-xentropy-source'], 'codex');
    const changed = structuredClone(component); changed.documents['spec.md'] += ' New behavior.';
    const update = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: changed })).json();
    assert.notEqual(update.revision, f.published.revision);
    assert.equal((await invoke('request-one', 'hello')).json().revision, f.published.revision);
    assert.equal(executions, 2);
    const usage = (await f.app.inject({ url: '/v1/usage?limit=1', headers: f.headers })).json();
    assert.equal(usage.records.length, 1); assert.ok(usage.nextCursor);
    assert.equal(usage.records[0].inferenceUsage, null);
    assert.equal(JSON.stringify(usage).includes('hello'), false);
    assert.equal((await f.app.inject({ url: `/v1/usage?before=${usage.nextCursor}`, headers: f.headers })).json().records.length, 1);
    await f.app.close();
    const reopened = await createService({ directory: f.directory, hosted: opts, now: () => date, executor: async () => { throw new Error('Replay must not execute'); } });
    try {
      const saved = await reopened.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'request-one' }, payload: { model: 'selected-model', input: { value: 'hello' } } });
      assert.equal(saved.json().replayed, true, saved.body);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 2);
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});
test('durable admission serializes concurrency and retains failed-call quotas without duplicate inference', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let count = 0;
  const f = await fixture(async request => { count++; entered(); await gate; throw new HostedExecutionError('simulation_failed', 'Model failed.', undefined, 502); });
  const send = (key: string) => f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': key }, payload: { input: { value: 'hello' }, model: 'model' } });
  try {
    const running = send('concurrent-one');
    await started;
    assert.equal((await send('concurrent-one')).json().code, 'execution_in_progress');
    assert.equal((await send('concurrent-two')).json().code, 'concurrency_limit');
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 1);
    release();
    assert.equal((await running).statusCode, 502);
    assert.equal((await send('concurrent-one')).statusCode, 502);
    assert.equal(count, 1);
    assert.equal((await f.app.inject({ url: '/v1/usage', headers: f.headers })).json().records[0].state, 'failed');
    // An interrupted control plane cannot know whether a reserved remote call
    // completed. Reopening must preserve quota and prohibit a worker replay.
    await f.app.close();
    const store = await ServiceStore.open(f.directory);
    await store.update(data => { data.calls[0].state = 'running'; delete data.calls[0].error; });
    await store.close();
    const recovered = await createService({ directory: f.directory, hosted: opts, executor: async () => { count++; throw new Error('Must not run'); } });
    try {
      const replay = await recovered.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'concurrent-one' }, payload: { input: { value: 'hello' }, model: 'model' } });
      assert.equal(replay.json().code, 'execution_indeterminate');
      assert.equal(count, 1);
    } finally { await recovered.close(); }
  } finally { release(); await f.close(); }
});
test('monthly limits persist across restarts, reset in UTC, and indeterminate requests never replay', async () => {
  let date = new Date('2026-10-31T23:59:59Z');
  let executions = 0;
  const f = await fixture(async request => { executions++; return result(request); }, { now: () => date });
  try {
    await f.app.close();
    const store = await ServiceStore.open(f.directory);
    await store.update(data => {
      for (let index = 0; index < 10; index++) data.calls.push({ id: `reserved-${index}`, accountId: f.account.id, componentId: 'echo', revision: f.published.revision, key: `reserved-${index}`, fingerprint: 'unknown', model: 'model', startedAt: date.toISOString(), state: 'running' });
    });
    await store.close();
    const app = await createService({ directory: f.directory, hosted: opts, allowedModels: ['model'], executor: async request => { executions++; return result(request); }, now: () => date });
    const send = () => app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'next-month' }, payload: { input: { value: 'hello' }, model: 'model' } });
    try {
      assert.equal((await send()).json().code, 'monthly_limit');
      assert.equal((await app.inject({ url: '/v1/usage', headers: f.headers })).json().records[0].state, 'indeterminate');
      assert.equal((await app.inject({ url: '/v1/subscription', headers: f.headers })).json().activeCalls, 0);
      date = new Date('2026-11-01T00:00:00Z');
      assert.equal((await send()).json().code, 'rate_limit');
      date = new Date('2026-11-01T00:01:00Z');
      assert.equal((await send()).statusCode, 200);
      assert.equal((await app.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 1);
      assert.equal(executions, 1);
    } finally { await app.close(); }
  } finally { await f.close(); }
});
test('store lock fails closed, secrets are hashed and owner-only, and key rotation revokes old access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-service-credentials-'));
  const store = await ServiceStore.open(directory);
  try {
    const account = await store.createAccount('secure-team', 'free');
    await assert.rejects(ServiceStore.open(directory), /locked/);
    const disk = await readFile(join(directory, 'service.json'), 'utf8');
    assert.equal(disk.includes(account.token), false);
    assert.equal((await stat(join(directory, 'service.json'))).mode & 0o777, 0o600);
    const rotated = await store.rotateCredential(account.id);
    await store.close();
    const app = await createService({ directory, hosted: { ...opts, enabled: false } });
    try {
      assert.equal((await app.inject({ url: '/v1/subscription', headers: { authorization: `Bearer ${account.token}` } })).statusCode, 401);
      assert.equal((await app.inject({ url: '/v1/subscription', headers: { authorization: `Bearer ${rotated.token}` } })).json().plan.id, 'free');
      assert.equal((await app.inject({ url: '/v1/capabilities' })).json().available, false);
    } finally { await app.close(); }
    await writeFile(join(directory, 'service.lock'), JSON.stringify({ pid: 99999999, id: 'dead-owner' }));
    await assert.rejects(ServiceStore.open(directory), /locked/);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('free pilot enforces durable minute, daily and shared budgets, payload caps and approved models', async () => {
  let date = new Date('2026-10-05T00:00:00Z');
  let executions = 0;
  const f = await fixture(async (request, options) => { executions++; assert.equal(options.componentTimeoutMs, 90_000); return result(request); }, { now: () => date, maxDailyCalls: 3 });
  const send = (key: string, headers = f.headers, model = 'model') => f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...headers, 'idempotency-key': key }, payload: { input: { value: 'hello' }, model } });
  try {
    assert.equal((await f.app.inject({ url: '/v1/plans' })).json().status, 'coming-soon');
    assert.equal((await send('expensive-model', f.headers, 'unapproved-expensive-model')).json().code, 'model_not_allowed');
    assert.equal((await f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'too-large-input' }, payload: { input: { value: 'x'.repeat(9 * 1024) }, model: 'model' } })).json().code, 'input_limit');
    const tooLarge = structuredClone(component); tooLarge.documents['spec.md'] = 'x'.repeat(17 * 1024);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: tooLarge })).statusCode, 413);
    assert.equal(executions, 0);
    assert.equal((await send('first-sample')).statusCode, 200);
    const minuteLimit = await send('second-sample');
    assert.equal(minuteLimit.json().code, 'rate_limit'); assert.equal(minuteLimit.headers['retry-after'], '60');
    assert.equal((await send('first-sample')).json().replayed, true);
    date = new Date(date.getTime() + 60_001);
    assert.equal((await send('second-sample')).statusCode, 200);
    date = new Date(date.getTime() + 60_001);
    assert.equal((await send('third-sample')).json().code, 'daily_limit');
    const secondHeaders = { authorization: `Bearer ${f.second.token}` };
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: secondHeaders, payload: component })).statusCode, 201);
    assert.equal((await send('other-first', secondHeaders)).statusCode, 200);
    date = new Date(date.getTime() + 60_001);
    assert.equal((await send('other-second', secondHeaders)).json().code, 'service_daily_limit');
    assert.equal(executions, 3);
    await f.app.close();
    const reopened = await createService({ directory: f.directory, hosted: opts, allowedModels: ['model'], maxDailyCalls: 3, now: () => date, executor: async () => { throw new Error('Global cap must persist'); } });
    try {
      assert.equal((await reopened.inject({ method: 'POST', url: f.published.invoke, headers: { ...secondHeaders, 'idempotency-key': 'other-second' }, payload: { input: { value: 'hello' }, model: 'model' } })).json().code, 'service_daily_limit');
    } finally { await reopened.close(); }
    const disabled = await createService({ directory: f.directory, hosted: opts });
    try {
      assert.equal((await disabled.inject({ url: '/v1/capabilities' })).json().available, false);
      assert.equal((await disabled.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'no-model-approved' }, payload: { input: { value: 'hello' }, model: 'model' } })).json().code, 'model_access_not_configured');
    } finally { await disabled.close(); }
  } finally { await f.close(); }
});

test('shutdown aborts a worker and holds the ledger lock until terminal persistence finishes', async () => {
  let entered!: () => void; let cancelled!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const aborted = new Promise<void>(resolve => { cancelled = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(async request => {
    entered();
    await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
    cancelled(); await gate;
    throw new HostedExecutionError('hosted_run_aborted', 'Cancelled.', undefined, 504);
  });
  try {
    const running = f.app.inject({ method: 'POST', url: f.published.invoke, headers: { ...f.headers, 'idempotency-key': 'shutdown-sample' }, payload: { input: { value: 'hello' }, model: 'model' } });
    await started;
    const closing = f.app.close();
    await aborted;
    await assert.rejects(ServiceStore.open(f.directory), /locked/);
    release();
    assert.equal((await running).statusCode, 504);
    await closing;
    const recovered = await ServiceStore.open(f.directory);
    try { assert.equal(recovered.snapshot().calls[0].state, 'failed'); }
    finally { await recovered.close(); }
  } finally { release(); await f.close(); }
});


test('native endpoints preserve JSON string, null and array response bodies', async () => {
  let date = new Date('2026-10-05T00:00:00Z');
  let body: unknown = 'hello';
  const f = await fixture(async request => ({ ...result(request), result: { ...result(request).result, body } }), { now: () => date });
  try {
    const scalar = structuredClone(component); scalar.definition.operation.responses = { '200': {} };
    const descriptor = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: scalar })).json();
    for (const [index, value] of ['hello', null, [1, 2]].entries()) {
      body = value;
      const response = await f.app.inject({ method: 'POST', url: descriptor.native, headers: { ...f.headers, 'x-xentropy-model': 'model', 'idempotency-key': `scalar-case-${index}` }, payload: { value: 'hello' } });
      assert.equal(response.statusCode, 200, response.body);
      assert.match(String(response.headers['content-type']), /application\/json/);
      assert.deepEqual(response.json(), value);
      date = new Date(date.getTime() + 86_400_000);
    }
  } finally { await f.close(); }
});
