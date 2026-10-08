import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { ServiceStore, type ServiceData } from '../src/service/store.js';
import { serviceSandboxAuthentication } from '../src/service/config.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';
import type { HostedServiceWorkspaceResult } from '../src/hosting/service-workspace.js';
import { HostedExecutionError } from '../src/hosting/errors.js';

const workspaceOptions = { enabled: true, trustedPreparation: true, apiKey: 'operator-secret', artifactDirectory: 'unused-test-artifact' };
const spec = (extra: Partial<ServiceWorkspaceSpec> = {}): ServiceWorkspaceSpec => ({ name: 'Native CBOR workspace', instructions: 'Keep REST and RPC CBOR native.', files: [], command: ['sh', 'run.sh'], ...extra });
type WorkspaceRequest = Parameters<NonNullable<ServiceOptions['workspaceExecutor']>>[0];
function completed(request: WorkspaceRequest): HostedServiceWorkspaceResult {
  return { record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: [...request.spec.command!],
    state: request.operation === 'prepare' ? 'ready' : 'passed', output: request.operation === 'prepare' ? 'Prepared native services.' : 'Native tests passed.', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
  spec: structuredClone(request.spec), hosting: { provider: 'vercel-sandbox', sandboxName: 'test-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
}
async function fixture(overrides: Partial<ServiceOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-hosted-services-'));
  const store = await ServiceStore.open(directory);
  const first = await store.createAccount('first-team', 'free');
  const second = await store.createAccount('second-team', 'free');
  await store.close();
  let date = new Date('2026-10-05T00:00:00Z');
  const options: ServiceOptions = { directory, workspaces: workspaceOptions, allowedModels: ['chosen-model'], modelCreditRates: { 'chosen-model': 100_000 }, runCreditMicroUsd: 50_000, now: () => date,
    workspaceExecutor: async request => completed(request), ...overrides };
  const app = await createService(options);
  const headers = { authorization: `Bearer ${first.token}` };
  const other = { authorization: `Bearer ${second.token}` };
  const create = async (value = spec(), auth = headers) => {
    const response = await app.inject({ method: 'POST', url: '/v1/workspaces', headers: auth, payload: value });
    assert.equal(response.statusCode, 201, response.body);
    return response.json();
  };
  const execute = (id: string, operation: 'prepare' | 'run', key: string, auth = headers) => app.inject({ method: 'POST', url: `/v1/workspaces/${id}/${operation}`,
    headers: { ...auth, 'idempotency-key': key }, payload: operation === 'prepare' ? { model: 'chosen-model' } : {} });
  return { app, directory, first, second, headers, other, create, execute, options, advance: (ms = 60_001) => { date = new Date(date.getTime() + ms); },
    async close() { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('hosted workspace CRUD preserves native bytes and executable flags with account isolation and payload caps', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject({ url: '/v1/workspaces' })).statusCode, 401);
    const binary = Buffer.alloc(1024 * 1024 + 1, 0xff);
    const expected = new Map([['docs/service.md', Buffer.from('# Original\nNative interfaces.\n')], ['fixtures/request.cbor', binary], ['tests/run.sh', Buffer.from('#!/bin/sh\nexit 0\n')]]);
    const original = spec({ files: [...expected].map(([path, bytes]) => ({ path, content: bytes.toString('base64'), encoding: 'base64', ...(path.endsWith('.sh') ? { executable: true } : {}) })) });
    const created = await f.create(original);
    assert.equal(created.state, 'draft');
    assert.equal(created.command[0], 'sh');
    const route = `/v1/workspaces/${created.id}`;
    const inspected = await f.app.inject({ url: `${route}/files`, headers: f.headers });
    assert.equal(inspected.statusCode, 200, inspected.body);
    assert.deepEqual(inspected.json(), { files: original.files.map(file => ({ ...file, executable: file.executable === true })) });
    for (const file of inspected.json().files) assert.deepEqual(Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'), expected.get(file.path));
    assert.equal((await f.app.inject({ url: `${route}/files` })).statusCode, 401);
    assert.deepEqual((await f.app.inject({ url: '/v1/workspaces', headers: f.other })).json(), []);
    for (const suffix of ['', '/files']) assert.equal((await f.app.inject({ url: route + suffix, headers: f.other })).statusCode, 404);
    assert.equal((await f.app.inject({ url: '/v1/workspaces/missing/files', headers: f.headers })).statusCode, 404);
    assert.equal((await f.execute(created.id, 'run', 'not-your-workspace', f.other)).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: `${route}/cancel`, headers: f.other, payload: {} })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: f.headers, payload: spec({ files: [{ path: '../outside', content: 'no' }] }) })).statusCode, 400);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: {} })).statusCode, 404);
    const oversized = await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: f.headers, payload: { ...spec(), instructions: 'x'.repeat(16 * 1024 * 1024) } });
    assert.equal(oversized.statusCode, 413); assert.match(oversized.json().error, /16 MiB/);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 0);
  } finally { await f.close(); }
});

test('retired workspace exports return 404 without executing or charging', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async request => { executions++; return completed(request); } });
  try {
    const created = await f.create();
    for (const method of ['GET', 'POST'] as const) {
      const response = await f.app.inject({ method, url: `/v1/workspaces/${created.id}/export`, headers: f.headers });
      assert.equal(response.statusCode, 404, response.body);
      assert.equal(response.json().files, undefined);
    }
    assert.equal(executions, 0);
    const subscription = (await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json();
    assert.equal(subscription.admittedCalls, 0);
    assert.equal(subscription.credits.usedMicroUsd, 0);
  } finally { await f.close(); }
});

test('prepare and run use the workspace ledger, replay saved artifacts, and keep control-plane workspace IDs', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async (request, options) => {
    executions++; assert.equal(options.timeoutMs, 240_000);
    const result = completed(request);
    result.spec.files.push({ path: `${request.operation}.txt`, content: request.operation });
    return result;
  } });
  try {
    const created = await f.create();
    const next = await f.create(spec({ name: 'Second workflow' }));
    const invoke = (key: string) => f.execute(next.id, 'run', key);
    const prepared = await f.execute(created.id, 'prepare', 'prepare-request');
    assert.equal(prepared.statusCode, 200, prepared.body);
    assert.equal(prepared.json().record.id, created.id);
    assert.equal(prepared.json().record.state, 'ready');
    assert.equal((await invoke('prepare-request')).json().code, 'idempotency_conflict');
    assert.equal((await invoke('second-workspace-call')).statusCode, 200);
    assert.equal((await f.execute(created.id, 'run', 'prepare-request')).json().code, 'idempotency_conflict');
    f.advance();
    const ran = await f.execute(created.id, 'run', 'run-request');
    assert.equal(ran.statusCode, 200, ran.body);
    assert.equal(ran.json().record.state, 'passed');
    assert.equal(ran.json().record.id, created.id);
    const replay = await f.execute(created.id, 'prepare', 'prepare-request');
    assert.equal(replay.json().replayed, true);
    assert.equal(replay.json().callId, prepared.json().callId);
    assert.equal(replay.json().record.state, 'ready');
    assert.equal(replay.json().spec.files.some((file: { path: string }) => file.path === 'run.txt'), false);
    assert.equal((await f.app.inject({ url: `/v1/workspaces/${created.id}`, headers: f.headers })).json().state, 'passed');
    assert.deepEqual((await f.app.inject({ url: `/v1/workspaces/${created.id}/files`, headers: f.headers })).json(), { files: ran.json().spec.files });
    f.advance();
    assert.equal((await invoke('second-workspace-call')).json().replayed, true);
    assert.equal(executions, 3);
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.equal(usage.records.length, 3); assert.equal(usage.records[0].workspaceId, created.id); assert.equal(usage.records[0].operation, 'run');
    assert.equal(usage.records[0].cleanup, 'stopped'); assert.equal(JSON.stringify(usage).includes('Native tests passed'), false);
    await f.app.close();
    const reopened = await createService({ ...f.options, workspaces: { ...workspaceOptions, enabled: false }, allowedModels: [], workspaceExecutor: async () => { throw new Error('Replay must never allocate'); } });
    try {
      const saved = await reopened.inject({ method: 'POST', url: `/v1/workspaces/${created.id}/prepare`, headers: { ...f.headers, 'idempotency-key': 'prepare-request' }, payload: { model: 'chosen-model' } });
      assert.equal(saved.json().replayed, true, saved.body); assert.deepEqual(saved.json().spec, prepared.json().spec);
      assert.deepEqual((await reopened.inject({ url: `/v1/workspaces/${created.id}/files`, headers: f.headers })).json(), { files: ran.json().spec.files });
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 3);
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});

test('workspace admission atomically checks busy/concurrency, and cancellation is account-scoped and persistent', async () => {
  let entered!: () => void; let cancelled = false;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ workspaceExecutor: async request => {
    entered(); await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => { cancelled = true; resolve(); }, { once: true }));
    throw new Error('provider-token must not be returned');
  } });
  try {
    const first = await f.create();
    const next = await f.create(spec({ name: 'Next workspace' }));
    const otherWorkspace = await f.create(spec({ name: 'Other account workflow' }), f.other);
    const running = f.execute(first.id, 'run', 'active-operation');
    await started;
    assert.equal((await f.app.inject({ url: `/v1/workspaces/${first.id}`, headers: f.headers })).json().state, 'running');
    assert.equal((await f.execute(first.id, 'run', 'active-operation')).json().code, 'execution_in_progress');
    assert.equal((await f.execute(first.id, 'run', 'different-request')).json().code, 'workspace_busy');
    assert.equal((await f.execute(next.id, 'run', 'second-workspace')).json().code, 'service_busy');
    assert.equal((await f.execute(otherWorkspace.id, 'run', 'other-operation', f.other)).json().code, 'service_busy');
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${first.id}/cancel`, headers: f.other, payload: {} })).statusCode, 404);
    assert.equal(cancelled, false);
    const cancel = await f.app.inject({ method: 'POST', url: `/v1/workspaces/${first.id}/cancel`, headers: f.headers, payload: {} });
    assert.equal(cancel.statusCode, 200, cancel.body); assert.equal(cancel.json().state, 'cancelled');
    const result = await running; assert.equal(result.statusCode, 504); assert.equal(cancelled, true);
    assert.equal((await f.execute(first.id, 'run', 'active-operation')).statusCode, 504);
    const disk = await readFile(join(f.directory, 'service.json'), 'utf8');
    assert.equal(disk.includes('provider-token'), false);
    assert.equal(JSON.parse(disk).calls.length, 1); assert.equal(JSON.parse(disk).calls[0].state, 'failed');
  } finally { await f.close(); }
});

test('run requires no model credentials; preparation is explicit trusted opt-in and models apply only there', async () => {
  let count = 0;
  const f = await fixture({ workspaces: { ...workspaceOptions, apiKey: undefined, trustedPreparation: false,
    sandboxCredentials: { token: 'private-sandbox-token', teamId: 'private-sandbox-team', projectId: 'private-sandbox-project' } }, allowedModels: [],
    workspaceExecutor: async request => { count++; assert.equal(request.operation, 'run'); assert.equal(request.model, undefined); return completed(request); } });
  try {
    const capabilities = (await f.app.inject({ url: '/v1/capabilities' })).json();
    for (const secret of ['operator-secret', 'private-sandbox-token', 'private-sandbox-team', 'private-sandbox-project', f.first.token, f.second.token]) assert.equal(JSON.stringify(capabilities).includes(secret), false);
    assert.equal(capabilities.available, true); assert.equal(capabilities.serviceWorkspaces.available, true); assert.equal(capabilities.serviceWorkspaces.prepareAvailable, false);
    assert.equal(capabilities.serviceWorkspaces.execution, 'bounded-native-workflow'); assert.equal(capabilities.serviceWorkspaces.configurationOnly, true);
    const created = await f.create();
    assert.equal((await f.execute(created.id, 'prepare', 'disabled-preparation')).json().code, 'preparation_disabled');
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${created.id}/run`, headers: { ...f.headers, 'idempotency-key': 'invalid-model' }, payload: { model: 'chosen-model' } })).statusCode, 400);
    assert.equal((await f.execute(created.id, 'run', 'native-only-run')).statusCode, 200);
    assert.equal(count, 1);
  } finally { await f.close(); }
});

test('failed hosted operations have scrubbed stable replay errors and recover interrupted workspaces without reallocating', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async () => { executions++; throw new HostedExecutionError('secret-provider-detail', 'operator-secret internal logs', undefined, 502); } });
  try {
    const created = await f.create();
    const failed = await f.execute(created.id, 'run', 'failed-operation');
    assert.equal(failed.statusCode, 502); assert.equal(failed.json().code, 'workspace_execution_failed');
    assert.equal(failed.body.includes('operator-secret'), false); assert.equal(failed.body.includes('secret-provider-detail'), false);
    assert.deepEqual((await f.execute(created.id, 'run', 'failed-operation')).json(), failed.json());
    assert.equal(executions, 1);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 50_000);
    await f.app.close();
    const store = await ServiceStore.open(f.directory);
    await store.update(data => { const call = data.calls[0]; call.state = 'running'; delete call.error; const record = data.accounts[0].workspaces[created.id].record; record.state = 'running'; delete record.error; });
    await store.close();
    const recovered = await createService({ ...f.options, workspaceExecutor: async () => { executions++; throw new Error('Must not rerun'); } });
    try {
      const record = (await recovered.inject({ url: `/v1/workspaces/${created.id}`, headers: f.headers })).json();
      assert.equal(record.state, 'failed'); assert.match(record.error, /service stopped/);
      const replay = await recovered.inject({ method: 'POST', url: `/v1/workspaces/${created.id}/run`, headers: { ...f.headers, 'idempotency-key': 'failed-operation' }, payload: {} });
      assert.equal(replay.statusCode, 409); assert.equal(replay.json().code, 'execution_indeterminate'); assert.equal(executions, 1);
      assert.equal((await recovered.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 1);
      assert.equal((await recovered.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 50_000);
    } finally { await recovered.close(); }
  } finally { await f.close(); }
});

test('CORS is exact-origin opt-in for workspace routes and never enables cookies or removed endpoints', async () => {
  const origin = 'https://www.xentropy.tech';
  const f = await fixture({ browserOrigins: [origin] });
  try {
    const preflight = await f.app.inject({ method: 'OPTIONS', url: '/v1/workspaces/any-id/run', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type, idempotency-key' } });
    assert.equal(preflight.statusCode, 204); assert.equal(preflight.headers['access-control-allow-origin'], origin);
    assert.equal(preflight.headers.vary, 'Origin'); assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
    assert.equal(preflight.headers['set-cookie'], undefined);
    assert.equal((await f.app.inject({ url: '/v1/workspaces', headers: { origin } })).statusCode, 401);
    const list = await f.app.inject({ url: '/v1/workspaces', headers: { ...f.headers, origin } });
    assert.equal(list.statusCode, 200); assert.equal(list.headers['access-control-allow-origin'], origin);
    for (const path of ['/v1/capabilities', '/v1/subscription', '/v1/usage']) assert.equal((await f.app.inject({ url: path, headers: { ...f.headers, origin } })).statusCode, 200);
    for (const otherOrigin of ['https://xentropy.tech', 'https://www.xentropy.tech.evil.example', 'null', 'http://localhost:4317']) {
      const denied = await f.app.inject({ method: 'OPTIONS', url: '/v1/workspaces', headers: { origin: otherOrigin, 'access-control-request-method': 'POST' } });
      assert.equal(denied.statusCode, 403); assert.equal(denied.headers['access-control-allow-origin'], undefined);
    }
    assert.equal((await f.app.inject({ url: '/v1/components', headers: { ...f.headers, origin } })).statusCode, 403);
    assert.equal((await f.app.inject({ method: 'OPTIONS', url: '/v1/workspaces', headers: { origin, 'access-control-request-method': 'DELETE' } })).statusCode, 403);
    assert.equal((await f.app.inject({ method: 'OPTIONS', url: '/v1/workspaces', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-other' } })).statusCode, 403);
    assert.equal((await f.app.inject({ method: 'DELETE', url: '/v1/workspaces', headers: { ...f.headers, origin } })).statusCode, 403);
    assert.equal((await f.app.inject({ url: '/v1/workspaces', headers: f.headers })).statusCode, 200);
    await assert.rejects(createService({ ...f.options, browserOrigins: ['http://localhost:4317'] }), /development option/);
    await f.app.close();
    const development = await createService({ ...f.options, browserOrigins: ['http://localhost:4317'], allowLocalBrowserOrigins: true });
    try { assert.equal((await development.inject({ url: '/v1/capabilities', headers: { origin: 'http://localhost:4317' } })).statusCode, 200); }
    finally { await development.close(); }
  } finally { await f.close(); }
});

test('shutdown aborts hosted work and holds its ledger lock through cleanup and terminal persistence', async () => {
  let entered!: () => void; let abortSeen!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const aborted = new Promise<void>(resolve => { abortSeen = resolve; });
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ workspaceExecutor: async request => {
    entered(); await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
    abortSeen(); await cleanup; throw new Error('Stopped worker');
  } });
  try {
    const created = await f.create();
    const running = f.execute(created.id, 'run', 'shutdown-operation');
    await started;
    const closing = f.app.close();
    await aborted;
    await assert.rejects(ServiceStore.open(f.directory), /locked/);
    release(); assert.equal((await running).statusCode, 504); await closing;
    const store = await ServiceStore.open(f.directory);
    try { assert.equal(store.snapshot().calls[0].state, 'failed'); assert.equal(store.snapshot().accounts[0].workspaces[created.id].record.state, 'cancelled'); }
    finally { await store.close(); }
  } finally { release(); await f.close(); }
});

test('free subscription permits many operations in the same minute and day without call-count caps', async () => {
  const f = await fixture();
  try {
    const created = await f.create();
    for (let index = 0; index < 12; index++) assert.equal((await f.execute(created.id, 'run', `same-minute-${index}`)).statusCode, 200);
    const otherWorkspace = await f.create(spec({ name: 'Other account workflow' }), f.other);
    assert.equal((await f.execute(otherWorkspace.id, 'run', 'other-same-minute', f.other)).statusCode, 200);
    const subscription = (await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json();
    assert.equal(subscription.admittedCalls, 12);
    assert.deepEqual(subscription.credits, { unit: 'micro-USD', includedMicroUsd: 5_000_000, usedMicroUsd: 600_000, remainingMicroUsd: 4_400_000, resetsAt: '2026-11-01T00:00:00.000Z', rollover: false });
    for (const oldField of ['remainingCalls', 'dailyCalls', 'remainingDailyCalls']) assert.equal(oldField in subscription, false);
    for (const oldField of ['monthlyCalls', 'dailyCalls', 'callsPerMinute', 'concurrency']) assert.equal(oldField in subscription.plan, false);
    const capabilities = (await f.app.inject({ url: '/v1/capabilities' })).json();
    assert.equal('dailyCalls' in capabilities.limits, false);
    assert.equal(capabilities.pricing.runRate.amountMicroUsd, 50_000);
    assert.equal(capabilities.pricing.prepareRates[0].amountMicroUsd, 100_000);
  } finally { await f.close(); }
});

test('shutdown also tracks queued workspace admission and prevents allocation after releasing the store lock', async () => {
  let allocated = 0; let entered!: () => void; let release!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ workspaceExecutor: async request => { allocated++; return completed(request); } });
  const created = await f.create();
  const update = ServiceStore.prototype.update;
  let pause = true;
  ServiceStore.prototype.update = async function<T>(change: (data: ServiceData) => T): Promise<T> {
    if (pause) { pause = false; entered(); await gate; }
    return update.call(this, change) as Promise<T>;
  };
  try {
    const running = f.execute(created.id, 'run', 'queued-admission');
    await waiting;
    const closing = f.app.close();
    await assert.rejects(ServiceStore.open(f.directory), /locked/);
    release(); assert.equal((await running).statusCode, 409); await closing;
    assert.equal(allocated, 0);
    const recovered = await ServiceStore.open(f.directory);
    try { assert.equal(recovered.snapshot().calls.length, 0); assert.equal(recovered.snapshot().accounts[0].workspaces[created.id].record.state, 'draft'); }
    finally { await recovered.close(); }
  } finally { ServiceStore.prototype.update = update; release(); await f.close(); }
});

test('service Sandbox configuration supports OIDC project metadata and prefers complete explicit credentials', () => {
  const provider = { XENTROPY_HOSTED_SANDBOX: 'vercel' };
  const explicit = { VERCEL_TOKEN: 'explicit-token', VERCEL_TEAM_ID: 'team-1', VERCEL_PROJECT_ID: 'project-1' };
  for (const metadata of [{}, { VERCEL_TEAM_ID: 'team-1' }, { VERCEL_PROJECT_ID: 'project-1' }, { VERCEL_TEAM_ID: 'team-1', VERCEL_PROJECT_ID: 'project-1' }]) {
    assert.deepEqual(serviceSandboxAuthentication({ ...provider, VERCEL_OIDC_TOKEN: 'oidc-token', ...metadata }), { sandboxCredentials: undefined, sandboxAvailable: true });
  }
  assert.deepEqual(serviceSandboxAuthentication({ ...provider, ...explicit, VERCEL_OIDC_TOKEN: 'oidc-token' }), {
    sandboxCredentials: { token: 'explicit-token', teamId: 'team-1', projectId: 'project-1' }, sandboxAvailable: true });
  for (const fields of [{ VERCEL_TOKEN: 'explicit-token' }, { VERCEL_TOKEN: 'explicit-token', VERCEL_TEAM_ID: 'team-1' }]) {
    assert.throws(() => serviceSandboxAuthentication({ ...provider, ...fields, VERCEL_OIDC_TOKEN: 'oidc-token' }), /requires VERCEL_TOKEN/);
  }
  for (const fields of [{ VERCEL_TEAM_ID: 'team-1' }, { VERCEL_PROJECT_ID: 'project-1' }]) assert.throws(() => serviceSandboxAuthentication({ ...provider, ...fields }), /VERCEL_OIDC_TOKEN/);
  assert.equal(serviceSandboxAuthentication(provider).sandboxAvailable, false);
  assert.equal(serviceSandboxAuthentication(explicit).sandboxAvailable, false);
});

test('credits exhaust atomically, survive restart, reset monthly without rollover, and retained replay is free', async () => {
  let executions = 0;
  const f = await fixture({ runCreditMicroUsd: 2_500_000, workspaceExecutor: async request => { executions++; return completed(request); } });
  try {
    const workspace = await f.create();
    const first = await f.execute(workspace.id, 'run', 'credits-first');
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.json().charge.amountMicroUsd, 2_500_000);
    assert.match(first.json().charge.rateVersion, /^[a-f0-9]{64}$/);
    assert.equal((await f.execute(workspace.id, 'run', 'credits-second')).statusCode, 200);
    const exhausted = await f.execute(workspace.id, 'run', 'credits-third');
    assert.equal(exhausted.statusCode, 402); assert.equal(exhausted.json().code, 'credits_exhausted');
    assert.equal((await f.execute(workspace.id, 'run', 'credits-first')).json().replayed, true);
    assert.equal(executions, 2);
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.deepEqual(usage.records[1].charge, first.json().charge);
    assert.equal(usage.records[0].inferenceUsage, null);
    await f.app.close();
    const reopened = await createService({ ...f.options, runCreditMicroUsd: 1_000_000 });
    const invoke = (key: string) => reopened.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...f.headers, 'idempotency-key': key }, payload: {} });
    try {
      assert.equal((await invoke('credits-third')).statusCode, 402);
      const replay = await invoke('credits-first');
      assert.deepEqual(replay.json().charge, first.json().charge);
      assert.equal(replay.json().replayed, true);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.remainingMicroUsd, 0);
      f.advance(27 * 86_400_000);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.remainingMicroUsd, 5_000_000);
      const fresh = await invoke('credits-third');
      assert.equal(fresh.statusCode, 200, fresh.body); assert.equal(fresh.json().charge.amountMicroUsd, 1_000_000);
      assert.notEqual(fresh.json().charge.rateVersion, first.json().charge.rateVersion);
      assert.equal(fresh.json().charge.period, '2026-11');
      assert.equal((await invoke('credits-first')).json().charge.period, '2026-10');
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.remainingMicroUsd, 4_000_000);
      f.advance(31 * 86_400_000);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.remainingMicroUsd, 5_000_000);
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});

test('prepare and run require explicit operation tariffs, independent of model access and each other', async () => {
  const f = await fixture({ modelCreditRates: {}, runCreditMicroUsd: undefined });
  try {
    const workspace = await f.create();
    const capabilities = (await f.app.inject({ url: '/v1/capabilities' })).json();
    assert.equal(capabilities.available, false); assert.equal(capabilities.serviceWorkspaces.available, false); assert.equal(capabilities.serviceWorkspaces.prepareAvailable, false);
    assert.equal(capabilities.pricing.runRate, null); assert.deepEqual(capabilities.pricing.prepareRates, []);
    for (const operation of ['prepare', 'run'] as const) {
      const response = await f.execute(workspace.id, operation, `unpriced-${operation}`);
      assert.equal(response.statusCode, 503); assert.equal(response.json().code, 'credit_rate_not_configured');
    }
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 0);
    await f.app.close();
    const prepareOnly = await createService({ ...f.options, modelCreditRates: { 'chosen-model': 200_000 } });
    try {
      assert.equal((await prepareOnly.inject({ url: '/v1/capabilities' })).json().serviceWorkspaces.prepareAvailable, true);
      const prepared = await prepareOnly.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/prepare`, headers: { ...f.headers, 'idempotency-key': 'priced-prepare' }, payload: { model: 'chosen-model' } });
      assert.equal(prepared.statusCode, 200, prepared.body); assert.equal(prepared.json().charge.amountMicroUsd, 200_000);
      const plans = (await prepareOnly.inject({ url: '/v1/plans' })).json();
      assert.equal(plans.status, 'available'); assert.equal(plans.plans[0].monthlyCreditMicroUsd, 5_000_000);
      assert.equal(plans.pricing.prepareRates[0].model, 'chosen-model');
      assert.equal(plans.billingActive, false); assert.equal(plans.chargePolicy, 'charged-at-admission-including-failed-and-indeterminate');
    } finally { await prepareOnly.close(); }
    for (const value of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(createService({ ...f.options, runCreditMicroUsd: value }), /positive integer/);
      await assert.rejects(createService({ ...f.options, modelCreditRates: { 'chosen-model': value } }), /positive integer/);
    }
    await assert.rejects(createService({ ...f.options, modelCreditRates: [] as unknown as Record<string, number> }), /must map/);
  } finally { await f.close(); }
});

test('concurrent reservations cannot overspend, and same-account workers use only shared capacity', async () => {
  let count = 0; let release!: () => void; let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const bothEntered = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ maxConcurrent: 2, runCreditMicroUsd: 2_000_000, workspaceExecutor: async request => {
    count++; if (count === 2) entered();
    await gate; return completed(request);
  } });
  try {
    const workspaces = await Promise.all([f.create(), f.create(spec({ name: 'Second' })), f.create(spec({ name: 'Third' }))]);
    const first = f.execute(workspaces[0].id, 'run', 'parallel-first');
    const second = f.execute(workspaces[1].id, 'run', 'parallel-second');
    // Admission persists the ledger before entering a worker. Wait for that
    // observable boundary instead of counting event-loop turns while disk I/O
    // may still be pending. An early rejection must fail rather than hang.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bothEntered,
        first.then(response => assert.fail(`First worker ended before concurrent entry: ${response.statusCode} ${response.body}`)),
        second.then(response => assert.fail(`Second worker ended before concurrent entry: ${response.statusCode} ${response.body}`)),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Both workers did not enter within 10 seconds.')), 10_000); })
      ]);
    } finally { clearTimeout(timer); }
    assert.equal(count, 2);
    const credits = (await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().credits;
    assert.equal(credits.usedMicroUsd, 4_000_000); assert.equal(credits.remainingMicroUsd, 1_000_000);
    const rejected = await f.execute(workspaces[2].id, 'run', 'parallel-third');
    assert.equal(rejected.statusCode, 402); assert.equal(rejected.json().code, 'credits_exhausted');
    const other = await f.create(spec({ name: 'Other account' }), f.other);
    const busy = await f.execute(other.id, 'run', 'parallel-other', f.other);
    assert.equal(busy.statusCode, 503); assert.equal(busy.json().code, 'service_busy');
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.other })).json().credits.usedMicroUsd, 0);
    release();
    assert.equal((await first).statusCode, 200); assert.equal((await second).statusCode, 200);
    const next = await f.execute(other.id, 'run', 'parallel-other', f.other);
    assert.equal(next.statusCode, 200);
    const ledger = JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8'));
    assert.equal(ledger.calls.filter((call: { accountId: string }) => call.accountId === f.first.id).length, 2);
  } finally { release(); await f.close(); }
});

test('migrated unpriced terminal calls replay unchanged while new calls wait for the next monthly allocation', async () => {
  const f = await fixture();
  try {
    const workspace = await f.create();
    const original = await f.execute(workspace.id, 'run', 'legacy-terminal');
    assert.equal(original.statusCode, 200, original.body);
    await f.app.close();
    const file = join(f.directory, 'service.json');
    const legacy = JSON.parse(await readFile(file, 'utf8'));
    legacy.version = 2;
    for (const call of legacy.calls) delete call.charge;
    await writeFile(file, JSON.stringify(legacy));
    const migrated = await createService(f.options);
    const execute = (key: string) => migrated.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...f.headers, 'idempotency-key': key }, payload: {} });
    try {
      const replay = await execute('legacy-terminal');
      assert.equal(replay.statusCode, 200, replay.body); assert.equal(replay.json().replayed, true); assert.equal(replay.json().charge, null);
      assert.deepEqual(replay.json().spec, original.json().spec); assert.equal(replay.json().callId, original.json().callId);
      const balance = (await migrated.inject({ url: '/v1/subscription', headers: f.headers })).json().credits;
      assert.equal(balance.remainingMicroUsd, 0); assert.equal(balance.migration, 'legacy-unpriced-period-exhausted');
      assert.equal((await execute('new-after-migration')).statusCode, 402);
      f.advance(27 * 86_400_000);
      const fresh = await execute('new-after-migration');
      assert.equal(fresh.statusCode, 200, fresh.body); assert.equal(fresh.json().charge.amountMicroUsd, 50_000);
      assert.equal((await migrated.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 50_000);
    } finally { await migrated.close(); }
  } finally { await f.close(); }
});

test('failed execution keeps its admission charge and safe provider cleanup evidence without leaking provider errors', async () => {
  const hosting = { provider: 'vercel-sandbox' as const, sandboxName: 'failed-test-vm', isolation: 'per-workspace-microvm' as const, persistent: false as const, cleanup: 'unconfirmed' as const };
  const f = await fixture({ workspaceExecutor: async () => { throw new HostedExecutionError('private-code', 'operator-secret private logs', hosting.sandboxName, 502, hosting); } });
  try {
    const workspace = await f.create();
    const failure = await f.execute(workspace.id, 'run', 'cleanup-failed');
    assert.equal(failure.statusCode, 502); assert.equal(failure.json().code, 'workspace_execution_failed');
    assert.equal((await f.execute(workspace.id, 'run', 'cleanup-failed')).statusCode, 502);
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.equal(usage.records[0].cleanup, 'unconfirmed'); assert.equal(usage.records[0].sandboxName, 'failed-test-vm');
    assert.equal(usage.records[0].charge.amountMicroUsd, 50_000);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 50_000);
    const disk = await readFile(join(f.directory, 'service.json'), 'utf8');
    assert.deepEqual(JSON.parse(disk).calls[0].failureHosting, hosting);
    assert.equal(disk.includes('operator-secret'), false); assert.equal(disk.includes('private-code'), false);
  } finally { await f.close(); }
});

test('quoted credit prices reject stale new operations before admission while terminal replays preserve their original charge', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async request => { executions++; return completed(request); } });
  try {
    const workspace = await f.create();
    const oldPricing = (await f.app.inject({ url: '/v1/plans' })).json().pricing;
    const original = await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...f.headers, 'idempotency-key': 'quoted-original' }, payload: { creditRateVersion: oldPricing.runRate.rateVersion } });
    assert.equal(original.statusCode, 200, original.body);
    assert.equal(original.json().charge.amountMicroUsd, 50_000);
    await f.app.close();
    const changed = await createService({ ...f.options, runCreditMicroUsd: 100_000, modelCreditRates: { 'chosen-model': 200_000 } });
    const invoke = (operation: 'run' | 'prepare', key: string, creditRateVersion: unknown) => changed.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/${operation}`, headers: { ...f.headers, 'idempotency-key': key }, payload: { ...(operation === 'prepare' ? { model: 'chosen-model' } : {}), creditRateVersion } });
    try {
      const currentPricing = (await changed.inject({ url: '/v1/plans' })).json().pricing;
      for (const [operation, version] of [['run', oldPricing.runRate.rateVersion], ['prepare', oldPricing.prepareRates[0].rateVersion]] as const) {
        const stale = await invoke(operation, `quoted-new-${operation}`, version);
        assert.equal(stale.statusCode, 409, stale.body); assert.equal(stale.json().code, 'credit_price_changed');
      }
      assert.equal(executions, 1);
      const uncharged = (await changed.inject({ url: '/v1/subscription', headers: f.headers })).json();
      assert.equal(uncharged.admittedCalls, 1); assert.equal(uncharged.credits.usedMicroUsd, 50_000);
      assert.equal((await changed.inject({ url: `/v1/workspaces/${workspace.id}`, headers: f.headers })).json().state, 'passed');
      for (const malformed of ['short', 'g'.repeat(64), 1, null]) {
        const invalid = await invoke('run', 'quoted-malformed', malformed);
        assert.equal(invalid.statusCode, 400); assert.equal(invalid.json().code, 'invalid_credit_rate_version');
      }
      const accepted = await invoke('run', 'quoted-new-run', currentPricing.runRate.rateVersion);
      assert.equal(accepted.statusCode, 200, accepted.body); assert.equal(accepted.json().charge.amountMicroUsd, 100_000);
      const replay = await invoke('run', 'quoted-original', currentPricing.runRate.rateVersion);
      assert.equal(replay.statusCode, 200, replay.body); assert.equal(replay.json().replayed, true);
      assert.deepEqual(replay.json().charge, original.json().charge); assert.equal(executions, 2);
      const subscription = (await changed.inject({ url: '/v1/subscription', headers: f.headers })).json();
      assert.equal(subscription.admittedCalls, 2); assert.equal(subscription.credits.usedMicroUsd, 150_000);
    } finally { await changed.close(); }
  } finally { await f.close(); }
});

test('cancellation during provider cleanup retains returned stopped evidence and the original admission charge', async () => {
  let entered!: () => void; let abortSeen!: () => void; let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const aborted = new Promise<void>(resolve => { abortSeen = resolve; });
  const cleanup = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ workspaceExecutor: async request => {
    entered();
    await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => { abortSeen(); resolve(); }, { once: true }));
    await cleanup;
    const result = completed(request);
    result.hosting.sandboxName = 'cleanup-operator-secret-vm';
    return result;
  } });
  try {
    const workspace = await f.create();
    const running = f.execute(workspace.id, 'run', 'cancel-during-cleanup');
    await started;
    const cancel = f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/cancel`, headers: f.headers, payload: {} });
    await aborted;
    release();
    const response = await running;
    assert.equal(response.statusCode, 504); assert.equal(response.json().code, 'hosted_workspace_aborted');
    assert.equal((await cancel).json().state, 'cancelled');
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.equal(usage.records[0].state, 'failed'); assert.equal(usage.records[0].cleanup, 'stopped');
    assert.equal(usage.records[0].sandboxName, 'cleanup-[redacted]-vm');
    assert.equal(usage.records[0].charge.amountMicroUsd, 50_000);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().credits.usedMicroUsd, 50_000);
    assert.equal((await f.execute(workspace.id, 'run', 'cancel-during-cleanup')).statusCode, 504);
    const ledger = await readFile(join(f.directory, 'service.json'), 'utf8');
    assert.equal(JSON.parse(ledger).calls[0].failureHosting.cleanup, 'stopped');
    assert.equal(ledger.includes('operator-secret'), false);
  } finally { release(); await f.close(); }
});
