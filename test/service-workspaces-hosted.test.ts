import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadComponentPackage, type ComponentPackage } from '@xentropy/service-core';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { ServiceStore, type ServiceData } from '../src/service/store.js';
import { serviceSandboxAuthentication } from '../src/service/config.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';
import type { HostedServiceWorkspaceResult } from '../src/hosting/service-workspace.js';
import { HostedExecutionError } from '../src/hosting/vercel.js';

const component: ComponentPackage = { definition: { id: 'echo', version: '1.0.0', description: 'Test', context: ['spec.md'],
  operation: { name: 'echo', path: '/echo', inputSchema: {}, responses: { '200': {} } } }, documents: { 'spec.md': 'Return input.' } };
const hostOptions = { enabled: true, apiKey: 'operator-secret', coreDirectory: 'unused-test-artifact' };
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
  const options: ServiceOptions = { directory, hosted: hostOptions, workspaces: workspaceOptions, allowedModels: ['chosen-model'], now: () => date,
    workspaceExecutor: async request => completed(request), executor: async request => {
      const revision = loadComponentPackage(request.component).revision;
      return { id: randomUUID(), componentId: 'echo', revision, model: request.model, startedAt: date.toISOString(), finishedAt: date.toISOString(),
        result: { status: 200, body: request.input, trace: { source: 'codex', revision, requestId: randomUUID(), component: 'echo', version: '1.0.0', durationMs: 1 } } };
    }, ...overrides };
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

test('hosted workspace CRUD preserves native bytes and executable flags with account isolation and separate payload caps', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject({ url: '/v1/workspaces' })).statusCode, 401);
    const binary = Buffer.alloc(1024 * 1024 + 1, 0xff);
    const expected = new Map([['docs/service.md', Buffer.from('# Original\nNative interfaces.\n')], ['fixtures/request.cbor', binary], ['tests/run.sh', Buffer.from('#!/bin/sh\nexit 0\n')]]);
    const created = await f.create(spec({ files: [...expected].map(([path, bytes]) => ({ path, content: bytes.toString('base64'), encoding: 'base64', ...(path.endsWith('.sh') ? { executable: true } : {}) })) }));
    assert.equal(created.state, 'draft');
    assert.equal(created.command[0], 'sh');
    const route = `/v1/workspaces/${created.id}`;
    const exported = (await f.app.inject({ url: `${route}/export`, headers: f.headers })).json();
    for (const file of exported.files) assert.deepEqual(Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'), expected.get(file.path));
    assert.equal(exported.files.find((file: { path: string }) => file.path === 'tests/run.sh').executable, true);
    assert.deepEqual((await f.app.inject({ url: '/v1/workspaces', headers: f.other })).json(), []);
    for (const suffix of ['', '/export']) assert.equal((await f.app.inject({ url: route + suffix, headers: f.other })).statusCode, 404);
    assert.equal((await f.execute(created.id, 'run', 'not-your-workspace', f.other)).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: `${route}/cancel`, headers: f.other, payload: {} })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: f.headers, payload: spec({ files: [{ path: '../outside', content: 'no' }] }) })).statusCode, 400);
    const largeComponent = structuredClone(component); largeComponent.documents['spec.md'] = 'x'.repeat(17 * 1024);
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: largeComponent })).statusCode, 413);
    const oversized = await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: f.headers, payload: { ...spec(), instructions: 'x'.repeat(16 * 1024 * 1024) } });
    assert.equal(oversized.statusCode, 413); assert.match(oversized.json().error, /16 MiB/);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 0);
  } finally { await f.close(); }
});

test('prepare and run use the shared component ledger, replay saved artifacts, and keep control-plane workspace IDs', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async (request, options) => {
    executions++; assert.equal(options.timeoutMs, 240_000);
    const result = completed(request);
    result.spec.files.push({ path: `${request.operation}.txt`, content: request.operation });
    return result;
  } });
  try {
    const created = await f.create();
    const published = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.headers, payload: component })).json();
    const invoke = (key: string) => f.app.inject({ method: 'POST', url: published.invoke, headers: { ...f.headers, 'idempotency-key': key }, payload: { input: {}, model: 'chosen-model' } });
    const prepared = await f.execute(created.id, 'prepare', 'prepare-request');
    assert.equal(prepared.statusCode, 200, prepared.body);
    assert.equal(prepared.json().record.id, created.id);
    assert.equal(prepared.json().record.state, 'ready');
    assert.equal((await invoke('prepare-request')).json().code, 'idempotency_conflict');
    assert.equal((await invoke('component-call')).json().code, 'rate_limit');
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
    f.advance();
    assert.equal((await invoke('component-call')).json().code, 'daily_limit');
    assert.equal(executions, 2);
    const usage = (await f.app.inject({ url: '/v1/usage', headers: f.headers })).json();
    assert.equal(usage.records.length, 2); assert.equal(usage.records[0].workspaceId, created.id); assert.equal(usage.records[0].operation, 'run');
    assert.equal(usage.records[0].cleanup, 'stopped'); assert.equal(JSON.stringify(usage).includes('Native tests passed'), false);
    await f.app.close();
    const reopened = await createService({ ...f.options, workspaces: { ...workspaceOptions, enabled: false }, allowedModels: [], workspaceExecutor: async () => { throw new Error('Replay must never allocate'); } });
    try {
      const saved = await reopened.inject({ method: 'POST', url: `/v1/workspaces/${created.id}/prepare`, headers: { ...f.headers, 'idempotency-key': 'prepare-request' }, payload: { model: 'chosen-model' } });
      assert.equal(saved.json().replayed, true, saved.body); assert.deepEqual(saved.json().spec, prepared.json().spec);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: f.headers })).json().admittedCalls, 2);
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
    const published = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.other, payload: component })).json();
    const running = f.execute(first.id, 'run', 'active-operation');
    await started;
    assert.equal((await f.app.inject({ url: `/v1/workspaces/${first.id}`, headers: f.headers })).json().state, 'running');
    assert.equal((await f.execute(first.id, 'run', 'active-operation')).json().code, 'execution_in_progress');
    assert.equal((await f.execute(first.id, 'run', 'different-request')).json().code, 'workspace_busy');
    assert.equal((await f.execute(next.id, 'run', 'second-workspace')).json().code, 'concurrency_limit');
    assert.equal((await f.app.inject({ method: 'POST', url: published.invoke, headers: { ...f.other, 'idempotency-key': 'other-component' }, payload: { input: {}, model: 'chosen-model' } })).json().code, 'concurrency_limit');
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
  const f = await fixture({ hosted: { ...hostOptions, enabled: false, apiKey: undefined }, workspaces: { ...workspaceOptions, apiKey: undefined, trustedPreparation: false,
    sandboxCredentials: { token: 'private-sandbox-token', teamId: 'private-sandbox-team', projectId: 'private-sandbox-project' } }, allowedModels: [],
    workspaceExecutor: async request => { count++; assert.equal(request.operation, 'run'); assert.equal(request.model, undefined); return completed(request); } });
  try {
    const capabilities = (await f.app.inject({ url: '/v1/capabilities' })).json();
    for (const secret of ['operator-secret', 'private-sandbox-token', 'private-sandbox-team', 'private-sandbox-project', f.first.token, f.second.token]) assert.equal(JSON.stringify(capabilities).includes(secret), false);
    assert.equal(capabilities.available, false); assert.equal(capabilities.serviceWorkspaces.available, true); assert.equal(capabilities.serviceWorkspaces.prepareAvailable, false);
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
    } finally { await recovered.close(); }
  } finally { await f.close(); }
});

test('CORS is exact-origin opt-in for workspace routes and never enables cookie or component access', async () => {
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

test('workspace admissions consume the shared service-wide component budget', async () => {
  const f = await fixture({ maxDailyCalls: 1 });
  try {
    const created = await f.create();
    assert.equal((await f.execute(created.id, 'run', 'shared-budget-run')).statusCode, 200);
    const published = (await f.app.inject({ method: 'POST', url: '/v1/components', headers: f.other, payload: component })).json();
    const blocked = await f.app.inject({ method: 'POST', url: published.invoke, headers: { ...f.other, 'idempotency-key': 'shared-budget-component' }, payload: { input: {}, model: 'chosen-model' } });
    assert.equal(blocked.statusCode, 429); assert.equal(blocked.json().code, 'service_daily_limit');
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: f.other })).json().admittedCalls, 0);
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
