import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { ServiceStore, type ServiceAccount, type ServiceCall, type ServiceData } from '../src/service/store.js';
import { runOutcome } from '../src/service/history.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';
import type { HostedServiceWorkspaceResult } from '../src/hosting/service-workspace.js';
import { HostedExecutionError } from '../src/hosting/errors.js';

const origin = 'https://history.example.test';
const spec = (name = 'Saved workflow'): ServiceWorkspaceSpec => ({ name, instructions: 'Run the native tests.', command: ['sh', 'run.sh'], files: [] });
type WorkspaceRequest = Parameters<NonNullable<ServiceOptions['workspaceExecutor']>>[0];
function completed(request: WorkspaceRequest): HostedServiceWorkspaceResult {
  return { record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: [...request.spec.command!],
    state: request.operation === 'prepare' ? 'ready' : 'passed', output: 'Native tests passed.' },
  spec: structuredClone(request.spec), hosting: { provider: 'vercel-sandbox', sandboxName: 'history-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
}
async function fixture(overrides: Partial<ServiceOptions> = {}, seed?: (data: ServiceData, first: ServiceAccount, second: ServiceAccount) => void) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-history-'));
  const store = await ServiceStore.open(directory);
  const first = await store.createAccount('first-team', 'free');
  const second = await store.createAccount('second-team', 'free');
  if (seed) await store.update(data => seed(data, data.accounts[0], data.accounts[1]));
  await store.close();
  const options: ServiceOptions = { directory, workspaces: { enabled: true, trustedPreparation: true, apiKey: 'private-operator-key', artifactDirectory: 'unused-test-artifact' },
    browserOrigins: [origin], allowedModels: ['test-model'], modelCreditRates: { 'test-model': 100_000 }, runCreditMicroUsd: 50_000,
    now: () => new Date('2026-10-09T00:00:00Z'), workspaceExecutor: async request => completed(request), ...overrides };
  const app = await createService(options);
  const headers = { authorization: `Bearer ${first.token}` }, other = { authorization: `Bearer ${second.token}` };
  const get = (url: string, auth = headers) => app.inject({ url, headers: auth });
  const create = async (name = 'Saved workflow', auth = headers) => {
    const response = await app.inject({ method: 'POST', url: '/v1/workspaces', headers: auth, payload: spec(name) });
    assert.equal(response.statusCode, 201, response.body); return response.json();
  };
  const execute = (id: string, operation: 'prepare' | 'run', key: string, auth = headers) => app.inject({ method: 'POST', url: `/v1/workspaces/${id}/${operation}`,
    headers: { ...auth, 'idempotency-key': key }, payload: operation === 'prepare' ? { model: 'test-model' } : {} });
  return { app, directory, options, first, second, headers, other, get, create, execute,
    async close() { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('run history is account-scoped, paginated and filterable without exposing control-plane secrets', async () => {
  const f = await fixture();
  try {
    const workspace = await f.create(), foreign = await f.create('Other account workflow', f.other);
    const prepared = (await f.execute(workspace.id, 'prepare', 'prepare-first')).json();
    const ran = (await f.execute(workspace.id, 'run', 'run-first')).json();
    const otherRun = (await f.execute(foreign.id, 'run', 'run-other-account', f.other)).json();
    for (const path of ['/v1/runs', `/v1/runs/${ran.callId}`, '/v1/analytics']) assert.equal((await f.app.inject({ url: path })).statusCode, 401);
    const firstPage = (await f.get('/v1/runs?limit=1')).json();
    assert.equal(firstPage.records[0].id, ran.callId); assert.equal(firstPage.nextCursor, ran.callId);
    const secondPage = (await f.get(`/v1/runs?limit=1&before=${firstPage.nextCursor}`)).json();
    assert.equal(secondPage.records[0].id, prepared.callId); assert.equal(secondPage.nextCursor, null);
    const filtered = (await f.get(`/v1/runs?workspaceId=${workspace.id}&operation=prepare&outcome=ready`)).json();
    assert.equal(filtered.records.length, 1); assert.equal(filtered.records[0].model, 'test-model');
    assert.equal(filtered.records[0].outcome, 'ready'); assert.equal(filtered.records[0].state, 'completed');
    const detailResponse = await f.get(`/v1/runs/${ran.callId}`), detail = detailResponse.json();
    assert.equal(detailResponse.statusCode, 200); assert.equal(detail.outcome, 'passed'); assert.equal(detail.workspaceName, workspace.name);
    assert.equal(detail.output, 'Native tests passed.'); assert.equal(detail.hosting.cleanup, 'stopped');
    for (const key of ['accountId', 'key', 'fingerprint', 'credentialHash', 'identity', 'token']) assert.equal(Object.hasOwn(detail, key), false);
    for (const secret of [f.first.token, f.second.token, 'private-operator-key', 'run-first', 'run-other-account']) assert.equal(detailResponse.body.includes(secret), false);
    assert.equal((await f.get(`/v1/runs/${ran.callId}`, f.other)).statusCode, 404);
    assert.equal((await f.get(`/v1/runs/${otherRun.callId}`)).statusCode, 404);
    assert.equal((await f.get(`/v1/runs?before=${otherRun.callId}`)).statusCode, 400);
    assert.equal((await f.get(`/v1/runs?workspaceId=${foreign.id}`)).statusCode, 404);
    assert.equal((await f.get(`/v1/analytics?workspaceId=${foreign.id}`)).statusCode, 404);
    assert.deepEqual((await f.get('/v1/runs', f.other)).json().records.map((record: { id: string }) => record.id), [otherRun.callId]);
  } finally { await f.close(); }
});

test('history query validation and approved browser access apply to list, detail and analytics', async () => {
  const f = await fixture();
  try {
    const workspace = await f.create();
    const run = (await f.execute(workspace.id, 'run', 'query-check')).json();
    for (const query of ['limit=0', 'limit=101', 'limit=1.5', 'limit=1e1', 'limit=1&limit=2', 'limit=', 'outcome=completed', 'operation=delete', 'before=missing', 'workspaceId=%2Fbad', 'unknown=yes']) {
      assert.equal((await f.get(`/v1/runs?${query}`)).statusCode, 400, query);
    }
    for (const query of ['days=0', 'days=366', 'days=1.5', 'days=1e1', 'days=', 'days=all&days=1', 'extra=yes']) {
      assert.equal((await f.get(`/v1/analytics?${query}`)).statusCode, 400, query);
    }
    assert.equal((await f.get(`/v1/runs/${run.callId}?unknown=yes`)).statusCode, 400);
    for (const path of ['/v1/runs', `/v1/runs/${run.callId}`, '/v1/analytics']) {
      const response = await f.app.inject({ url: path, headers: { ...f.headers, origin } });
      assert.equal(response.statusCode, 200, response.body); assert.equal(response.headers['access-control-allow-origin'], origin);
      assert.equal(response.headers['cache-control'], 'no-store');
      const preflight = await f.app.inject({ method: 'OPTIONS', url: path, headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } });
      assert.equal(preflight.statusCode, 204);
      assert.equal((await f.app.inject({ url: path, headers: { ...f.headers, origin: 'https://unapproved.example.test' } })).statusCode, 403);
    }
  } finally { await f.close(); }
});

test('reruns preserve input versions, result artifacts and lifecycle evidence; replay creates no duplicate history', async () => {
  let executions = 0;
  const f = await fixture({ workspaceExecutor: async request => {
    executions++;
    const result = completed(request); result.record.output = `Operation ${executions}`;
    result.record.logs = [{ at: `2026-10-09T00:00:0${executions}.000Z`, stream: 'stdout', text: `Operation ${executions}` }];
    result.record.outputTruncated = executions > 1;
    result.spec.files.push({ path: `result-${executions}.txt`, content: `Evidence ${executions}` });
    return result;
  } });
  try {
    const workspace = await f.create();
    const first = (await f.execute(workspace.id, 'run', 'first-immutable')).json();
    const original = (await f.get(`/v1/runs/${first.callId}`)).json();
    assert.equal(original.inputSpec.files.length, 0); assert.equal(original.resultSpec.files.length, 1);
    assert.match(original.version, /^[a-f0-9]{64}$/); assert.deepEqual(original.command, ['sh', 'run.sh']);
    assert.deepEqual(original.events.map((event: { type: string }) => event.type), ['admitted', 'passed']);
    assert.equal(original.events[0].at, original.startedAt); assert.equal(original.events[1].at, original.finishedAt);
    assert.deepEqual(original.logs, [{ at: '2026-10-09T00:00:01.000Z', stream: 'stdout', text: 'Operation 1' }]);
    assert.equal(original.outputTruncated, false);
    const second = (await f.execute(workspace.id, 'run', 'second-immutable')).json();
    const latest = (await f.get(`/v1/runs/${second.callId}`)).json();
    assert.equal(latest.inputSpec.files.length, 1); assert.equal(latest.resultSpec.files.length, 2);
    assert.notEqual(latest.version, original.version);
    assert.equal(latest.logs[0].text, 'Operation 2'); assert.equal(latest.outputTruncated, true);
    assert.deepEqual((await f.get(`/v1/runs/${first.callId}`)).json(), original);
    const replay = (await f.execute(workspace.id, 'run', 'first-immutable')).json();
    assert.equal(replay.replayed, true); assert.equal(replay.callId, first.callId); assert.equal(executions, 2);
    assert.equal((await f.get('/v1/runs')).json().records.length, 2);
    await f.app.close();
    const reopened = await createService(f.options);
    try {
      const saved = (await reopened.inject({ url: `/v1/runs/${first.callId}`, headers: f.headers })).json();
      assert.deepEqual(saved, original);
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});

function seedWorkspace(account: ServiceAccount, id: string, name: string) {
  const specification = spec(name);
  account.workspaces[id] = { spec: specification, record: { id, name, instructions: specification.instructions, command: specification.command!, state: 'draft', output: '' } };
}
function savedCall(accountId: string, id: string, overrides: Partial<ServiceCall> = {}): ServiceCall {
  return { id, accountId, workspaceId: 'workflow-one', key: `private-${id}`, fingerprint: `private-fingerprint-${id}`, operation: 'run',
    state: 'completed', startedAt: '2026-10-08T12:00:00Z', finishedAt: '2026-10-08T12:00:01Z',
    charge: { amountMicroUsd: 50_000, rateVersion: 'a'.repeat(64), period: '2026-10' }, ...overrides };
}
function savedResult(outcome: 'passed' | 'failed' | 'cancelled' | 'ready') {
  const result = completed({ spec: spec(), operation: 'run' }); result.record.state = outcome;
  if (outcome === 'failed') result.record.error = 'Test assertion failed.';
  return result;
}

test('analytics counts actual run outcomes, excludes preparations from pass rate and duration, and scopes periods and accounts', async () => {
  const f = await fixture({}, (data, first, second) => {
    seedWorkspace(first, 'workflow-one', 'Workflow one'); seedWorkspace(first, 'prepare-only', 'Preparation only');
    seedWorkspace(second, 'workflow-one', 'Other tenant'); first.legacyCreditPeriods = ['2026-10'];
    data.calls.push(
      savedCall(first.id, 'old-run', { startedAt: '2025-01-01T00:00:00Z', finishedAt: '2025-01-01T00:00:01Z', durationMs: 10, workspaceResult: savedResult('passed'), charge: { amountMicroUsd: 50_000, rateVersion: 'a'.repeat(64), period: '2025-01' } }),
      savedCall(first.id, 'passed-run', { startedAt: '2026-10-05T00:00:00Z', durationMs: 100, workspaceResult: savedResult('passed') }),
      savedCall(first.id, 'failed-run', { startedAt: '2026-10-06T00:00:00Z', durationMs: 300, workspaceResult: savedResult('failed') }),
      savedCall(first.id, 'cancelled-run', { startedAt: '2026-10-07T00:00:00Z', durationMs: 500, workspaceResult: savedResult('cancelled') }),
      savedCall(first.id, 'transport-failure', { state: 'failed', durationMs: 900, error: { status: 502, code: 'workspace_execution_failed', message: 'No completed evidence.' } }),
      savedCall(first.id, 'unknown-run', { durationMs: 700, charge: null }),
      savedCall(first.id, 'indeterminate-run', { state: 'indeterminate' }),
      savedCall(first.id, 'prepared-operation', { workspaceId: 'prepare-only', operation: 'prepare', durationMs: 2000, workspaceResult: savedResult('ready'), charge: { amountMicroUsd: 100_000, rateVersion: 'a'.repeat(64), period: '2026-10' } }),
      savedCall(second.id, 'foreign-run', { workspaceResult: savedResult('passed') }),
    );
  });
  try {
    const analytics = (await f.get('/v1/analytics')).json();
    assert.equal(analytics.days, 30); assert.equal(analytics.from, '2026-09-09T00:00:00.000Z');
    assert.deepEqual(analytics.totals, { operations: 7, runs: 6, preparations: 1, passed: 1, failed: 2, cancelled: 1, running: 0, indeterminate: 1, unknown: 1,
      passRate: 1 / 3 * 100, averageDurationMs: 500, creditsMicroUsd: 350_000, unpricedOperations: 1 });
    const preparation = analytics.workspaces.find((workspace: { workspaceId: string }) => workspace.workspaceId === 'prepare-only');
    assert.equal(preparation.runs, 0); assert.equal(preparation.preparations, 1); assert.equal(preparation.lastRunAt, null);
    assert.equal(preparation.averageDurationMs, null); assert.equal(preparation.passRate, null);
    assert.deepEqual(analytics.daily.map((day: { date: string }) => day.date), ['2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']);
    assert.deepEqual(analytics.daily.at(-1), { date: '2026-10-08', runs: 3, passed: 0, failed: 1, cancelled: 0 });
    const all = (await f.get('/v1/analytics?days=all')).json();
    assert.equal(all.days, null); assert.equal(all.from, null); assert.equal(all.totals.operations, 8); assert.equal(all.totals.passRate, 50);
    const narrowed = (await f.get('/v1/analytics?days=1&workspaceId=workflow-one')).json();
    assert.equal(narrowed.totals.operations, 3); assert.equal(narrowed.workspaces.length, 1); assert.equal(narrowed.daily.length, 1);
    assert.equal((await f.get('/v1/analytics', f.other)).json().totals.operations, 1);
    const failed = (await f.get('/v1/runs?outcome=failed')).json().records;
    assert.equal(failed.length, 2); assert.equal(failed.find((run: { id: string }) => run.id === 'failed-run').state, 'completed');
  } finally { await f.close(); }
});

test('legacy history never invents an input version, lifecycle timestamps or a successful outcome', async () => {
  const f = await fixture({}, (data, first) => {
    seedWorkspace(first, 'workflow-one', 'Latest mutable name');
    data.calls.push(savedCall(first.id, 'legacy-no-evidence'), savedCall(first.id, 'legacy-result', { workspaceResult: savedResult('failed') }));
  });
  try {
    const unknown = (await f.get('/v1/runs/legacy-no-evidence')).json();
    assert.equal(unknown.outcome, 'unknown'); assert.equal(unknown.state, 'completed');
    assert.equal(unknown.version, null); assert.equal(unknown.inputSpec, null); assert.equal(unknown.resultSpec, null);
    assert.deepEqual(unknown.events, []); assert.deepEqual(unknown.command, []); assert.equal(unknown.output, null);
    assert.equal(unknown.logs, null); assert.equal(unknown.outputTruncated, null);
    const oldResult = (await f.get('/v1/runs/legacy-result')).json();
    assert.equal(oldResult.outcome, 'failed'); assert.equal(oldResult.inputSpec, null); assert.equal(oldResult.version, null);
    assert.deepEqual(oldResult.events, []); assert.equal(oldResult.resultSpec.name, 'Saved workflow');
    assert.equal(oldResult.logs, null); assert.equal(oldResult.outputTruncated, null); assert.equal(oldResult.output, 'Native tests passed.');
    assert.equal(oldResult.error, 'Test assertion failed.');
    assert.equal(runOutcome(savedCall('account', 'legacy-invalid', { workspaceResult: savedResult('ready') })), 'unknown');
    assert.equal(runOutcome(savedCall('account', 'aborted', { state: 'failed', error: { code: 'hosted_workspace_aborted', message: 'Cancelled or timed out.', status: 504 } })), 'cancelled');
  } finally { await f.close(); }
});

test('history exposes only approved usage fields and redacts every configured provider credential from failure hosting', async () => {
  const preparation = { provider: 'eve' as const, model: 'test-model', observedModels: ['test-model'],
    usage: { inputTokens: 11, outputTokens: 7, privateField: 'hidden-provider-value' }, durationMs: 5, toolCalls: 2 };
  const hosting = { ...savedResult('passed').hosting, sandboxName: 'private-operator-key-private-gateway-key-private-sandbox-token' };
  const f = await fixture({
    workspaces: { enabled: true, trustedPreparation: true, apiKey: 'private-operator-key', gatewayApiKey: 'private-gateway-key', artifactDirectory: 'unused-test-artifact',
      sandboxCredentials: { token: 'private-sandbox-token', teamId: 'test-team', projectId: 'test-project' } },
    workspaceExecutor: async () => { throw new HostedExecutionError('private-code', 'private-operator-key diagnostics', hosting.sandboxName, 502, hosting); },
  }, (data, first) => {
    seedWorkspace(first, 'workflow-one', 'Private workspace');
    data.calls.push(savedCall(first.id, 'prepared-history', { operation: 'prepare', workspaceResult: { ...savedResult('ready'), preparation } }));
  });
  try {
    const prepared = await f.get('/v1/runs/prepared-history');
    assert.deepEqual(prepared.json().inferenceUsage, { inputTokens: 11, outputTokens: 7 });
    assert.equal(prepared.body.includes('hidden-provider-value'), false);
    assert.equal((await f.execute('workflow-one', 'run', 'scrub-failed-run')).statusCode, 502);
    const id = (await f.get('/v1/runs')).json().records[0].id;
    const response = await f.get(`/v1/runs/${id}`);
    assert.equal(response.json().hosting.sandboxName, '[redacted]-[redacted]-[redacted]');
    for (const secret of ['private-operator-key', 'private-gateway-key', 'private-sandbox-token']) assert.equal(response.body.includes(secret), false);
  } finally { await f.close(); }
});

test('structured console logs retain their recorded timestamps and streams while scrubbing credentials and extra fields', async () => {
  const emitted = [
    { at: '2026-10-09T00:00:01.000Z', stream: 'stdout' as const, text: 'output private-operator-key', privateField: 'must-not-be-returned' },
    { at: '2026-10-09T00:00:02.000Z', stream: 'stderr' as const, text: 'error private-gateway-key' },
    { at: '2026-10-09T00:00:03.000Z', stream: 'agent' as const, text: 'summary private-sandbox-token' },
  ];
  const f = await fixture({
    workspaces: { enabled: true, trustedPreparation: true, apiKey: 'private-operator-key', gatewayApiKey: 'private-gateway-key', artifactDirectory: 'unused-test-artifact',
      sandboxCredentials: { token: 'private-sandbox-token', teamId: 'test-team', projectId: 'test-project' } },
    workspaceExecutor: async request => {
      const result = completed(request); result.record.logs = emitted; result.record.outputTruncated = true;
      return result;
    },
  });
  try {
    const workspace = await f.create();
    const execution = await f.execute(workspace.id, 'run', 'structured-logs');
    assert.equal(execution.statusCode, 200, execution.body);
    const response = await f.get(`/v1/runs/${execution.json().callId}`), detail = response.json();
    assert.deepEqual(detail.logs, emitted.map(log => ({ at: log.at, stream: log.stream, text: '[redacted]' })));
    assert.equal(detail.outputTruncated, true);
    for (const secret of ['private-operator-key', 'private-gateway-key', 'private-sandbox-token', 'must-not-be-returned']) {
      assert.equal(response.body.includes(secret), false); assert.equal(execution.body.includes(secret), false);
    }
    const live = (await f.get(`/v1/workspaces/${workspace.id}`)).json();
    assert.deepEqual(live.logs, detail.logs); assert.equal(live.outputTruncated, true);
  } finally { await f.close(); }
});

test('credentials split across log entries and interleaved streams are redacted before persistence', async () => {
  const emitted = [
    { at: '2026-10-09T00:00:01.000Z', stream: 'stdout' as const, text: 'prefix private-operator-' },
    { at: '2026-10-09T00:00:02.000Z', stream: 'stdout' as const, text: 'key suffix' },
    { at: '2026-10-09T00:00:03.000Z', stream: 'stdout' as const, text: 'gateway private-gateway-' },
    { at: '2026-10-09T00:00:04.000Z', stream: 'stderr' as const, text: 'ordinary progress\n' },
    { at: '2026-10-09T00:00:05.000Z', stream: 'stdout' as const, text: 'key complete\n' },
    { at: '2026-10-09T00:00:06.000Z', stream: 'agent' as const, text: 'private-sandbox-' },
    { at: '2026-10-09T00:00:07.000Z', stream: 'stderr' as const, text: 'token' },
    { at: '2026-10-09T00:00:08.000Z', stream: 'stdout' as const, text: 'ordinary\0output' },
    { at: '2026-10-09T00:00:09.000Z', stream: 'stderr' as const, text: '[redacted]' },
  ];
  const f = await fixture({
    workspaces: { enabled: true, trustedPreparation: true, apiKey: 'private-operator-key', gatewayApiKey: 'private-gateway-key', artifactDirectory: 'unused-test-artifact',
      sandboxCredentials: { token: 'private-sandbox-token', teamId: 'test-team', projectId: 'test-project' } },
    workspaceExecutor: async request => {
      const result = completed(request); result.record.logs = emitted; result.record.output = emitted.map(log => log.text).join(''); result.record.outputTruncated = false;
      return result;
    },
  });
  try {
    const workspace = await f.create();
    const execution = await f.execute(workspace.id, 'run', 'split-secrets');
    assert.equal(execution.statusCode, 200, execution.body);
    const expected = emitted.map((log, index) => ({ ...log, text: index === 3 || index === 7 ? log.text : '[redacted]' }));
    const history = (await f.get(`/v1/runs/${execution.json().callId}`)).json();
    const live = (await f.get(`/v1/workspaces/${workspace.id}`)).json();
    const ledger = JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8')) as ServiceData;
    const saved = ledger.calls.at(-1)!.workspaceResult!.record;
    for (const record of [execution.json().record, history, live, saved]) {
      assert.deepEqual(record.logs, expected); assert.equal(record.output, '[redacted]ordinary progress\n[redacted]ordinary\0output[redacted]');
      for (const index of [0, 1, 2, 4, 5, 6]) assert.equal(record.output.includes(emitted[index].text), false);
      for (const secret of ['private-operator-key', 'private-gateway-key', 'private-sandbox-token']) {
        assert.equal(record.logs.map((log: { text: string }) => log.text).join('').includes(secret), false);
        for (const stream of ['stdout', 'stderr', 'agent']) {
          assert.equal(record.logs.filter((log: { stream: string }) => log.stream === stream).map((log: { text: string }) => log.text).join('').includes(secret), false);
        }
      }
    }
  } finally { await f.close(); }
});

test('one-character credential chunks yield bounded persisted output without corrupting existing redaction markers', async () => {
  const secret = 'read-credentials';
  const f = await fixture({
    workspaces: { enabled: true, trustedPreparation: true, apiKey: secret, artifactDirectory: 'unused-test-artifact' },
    workspaceExecutor: async request => {
      const result = completed(request);
      result.record.output = `[redacted]:${secret}`;
      result.record.logs = [...secret].map(text => ({ at: '2026-10-09T00:00:01.000Z', stream: 'stdout', text }));
      return result;
    },
  });
  try {
    const workspace = await f.create();
    const execution = await f.execute(workspace.id, 'run', 'single-char-logs');
    assert.equal(execution.statusCode, 200, execution.body);
    const detail = (await f.get(`/v1/runs/${execution.json().callId}`)).json();
    const ledger = JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8')) as ServiceData;
    for (const record of [execution.json().record, detail, ledger.calls.at(-1)!.workspaceResult!.record]) {
      assert.equal(record.output, '[redacted]:[redacted]'); assert.ok(Buffer.byteLength(record.output) <= 64 * 1024);
      assert.equal(record.logs.length, secret.length); assert.ok(record.logs.every((log: { text: string }) => log.text === '[redacted]'));
    }
  } finally { await f.close(); }
});

test('invalid structured logs from a provider cannot enter run history', async () => {
  const valid = { at: '2026-10-09T00:00:01.000Z', stream: 'stdout', text: 'output' };
  const invalid: unknown[] = [null, {}, [null], [{ ...valid, at: 'invalid-date' }], [{ ...valid, stream: 'private-channel' }],
    [{ ...valid, text: 7 }], Array.from({ length: 257 }, () => valid), [{ ...valid, text: 'x'.repeat(64 * 1024 + 1) }],
    [{ ...valid, text: 'é'.repeat(32 * 1024) }, valid]];
  let attempt = 0;
  const f = await fixture({ workspaceExecutor: async request => {
    const result = completed(request);
    if (attempt < invalid.length) result.record.logs = invalid[attempt] as typeof result.record.logs;
    else result.record.outputTruncated = 'yes' as unknown as boolean;
    attempt++;
    return result;
  } });
  try {
    const workspace = await f.create();
    for (let index = 0; index <= invalid.length; index++) {
      const execution = await f.execute(workspace.id, 'run', `invalid-logs-${index}`);
      assert.equal(execution.statusCode, 502, `case ${index}: ${execution.body}`);
      const id = (await f.get('/v1/runs')).json().records[0].id;
      const detail = (await f.get(`/v1/runs/${id}`)).json();
      assert.equal(detail.outcome, 'failed'); assert.equal(detail.logs, null); assert.equal(detail.output, null);
    }
  } finally { await f.close(); }
});

test('active and cancelled operations remain visible with honest lifecycle events and private worker failures', async () => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const f = await fixture({ workspaceExecutor: async request => {
    entered();
    await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => resolve(), { once: true }));
    throw new Error('private worker credentials and diagnostics');
  } });
  try {
    const workspace = await f.create();
    const request = f.execute(workspace.id, 'run', 'pending-cancel').then(result => result);
    await started;
    const history = (await f.get('/v1/runs')).json();
    assert.equal(history.records[0].outcome, 'running'); assert.equal(history.records[0].finishedAt, null);
    const id = history.records[0].id;
    const pending = (await f.get(`/v1/runs/${id}`)).json();
    assert.deepEqual(pending.events.map((event: { type: string }) => event.type), ['admitted']); assert.equal(pending.output, null);
    const analytics = (await f.get('/v1/analytics')).json();
    assert.equal(analytics.totals.running, 1); assert.equal(analytics.totals.passRate, null);
    assert.equal(analytics.totals.averageDurationMs, null);
    await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/cancel`, headers: f.headers, payload: {} });
    assert.equal((await request).statusCode, 504);
    const response = await f.get(`/v1/runs/${id}`), cancelled = response.json();
    assert.equal(cancelled.outcome, 'cancelled'); assert.equal(cancelled.output, null);
    assert.equal(cancelled.logs, null); assert.equal(cancelled.outputTruncated, null);
    assert.deepEqual(cancelled.events.map((event: { type: string }) => event.type), ['admitted', 'cancelled']);
    assert.equal(response.body.includes('private worker'), false);
    const other = (await f.get('/v1/analytics', f.other)).json();
    assert.equal(other.totals.operations, 0); assert.equal(other.totals.passRate, null); assert.equal(other.totals.averageDurationMs, null);
    assert.deepEqual(other.workspaces, []); assert.deepEqual(other.daily, []);
  } finally { await f.close(); }
});
