import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatform } from '../src/platform/server.js';
import { baseWorkflow, resolveCase, validateBench, type BenchWorkflow } from '../src/platform/test-bench.js';

const flow: BenchWorkflow = { name: 'Inventory bench', steps: [
  { id: 'stock', component: 'inventory', mode: 'real', input: { sku: 'WIDGET-1', quantity: 2 }, expect: { status: 200, source: 'real', body: { available: 12, fulfillable: true } } },
  { id: 'bound', component: 'inventory', mode: 'real', input: { sku: 'WIDGET-1' }, bindings: { quantity: { step: 'stock', field: 'available' } }, expect: { status: 200, body: { fulfillable: true } } }
], testCases: [
  { id: 'normal', name: 'Normal', steps: {} },
  { id: 'wrong', name: 'Wrong assertion', stopAfterStep: 'stock', steps: { stock: { expect: { status: 200, body: { available: 999 } } } } },
  { id: 'shortage', name: 'Insufficient stock', stopAfterStep: 'stock', steps: { stock: { input: { sku: 'WIDGET-1', quantity: 20 }, expect: { status: 200, body: { fulfillable: false } } } } },
  { id: 'disabled', name: 'Disabled', enabled: false, steps: {} }
] };

test('cases resolve without changing flow defaults and reject malformed or stale overrides', () => {
  const original = structuredClone(flow);
  const resolved = resolveCase(flow, flow.testCases![2]);
  assert.equal(resolved.steps.length, 1);
  assert.equal(resolved.steps[0].input.quantity, 20);
  assert.deepEqual(flow, original);
  assert.equal('testCases' in baseWorkflow(flow), false);
  for (const testCases of [
    [flow.testCases![0], flow.testCases![0]],
    [{ id: 'unknown', name: 'Unknown', steps: { missing: { input: {} } } }],
    [{ id: 'bad', name: 'Bad', steps: { stock: { scenario: 'outage' } } }],
    [{ id: 'bad', name: 'Bad', steps: { stock: { bindings: {} } } }],
    [{ id: 'bad', name: 'Bad', stopAfterStep: 'missing', steps: {} }]
  ]) assert.throws(() => validateBench({ ...flow, testCases } as BenchWorkflow));
});

test('agent suites continue after failure, bind actual outputs, roundtrip cases and retain results after restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-bench-'));
  let app = await createPlatform({ directory, port: 4897 });
  const host = { host: '127.0.0.1:4897' };
  try {
    const home = await app.inject({ url: '/builder', headers: host });
    const session = { ...host, cookie: String(home.headers['set-cookie']).split(';')[0] };
    const boot = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    const registration = (await app.inject({ method: 'POST', url: '/api/register', headers: { ...session, 'x-xentropy-csrf': boot.csrf }, payload: { name: 'bench-agent' } })).json();
    const headers = { ...host, authorization: `Bearer ${registration.token}` };
    assert.equal((await app.inject({ url: '/api/test-cases', headers: host })).statusCode, 401);
    const saved = await app.inject({ method: 'PUT', url: '/api/workflow', headers, payload: flow });
    assert.equal(saved.statusCode, 200, saved.body);
    const bundle = (await app.inject({ url: '/api/workspaces/export', headers })).json();
    assert.deepEqual(bundle.workflow.testCases, flow.testCases);
    assert.equal((await app.inject({ method: 'POST', url: '/api/workspaces/import', headers, payload: bundle })).statusCode, 200);
    const invalid = await app.inject({ method: 'PUT', url: '/api/test-cases', headers, payload: [{ id: 'invalid', name: 'Invalid', steps: { stock: { expect: { status: 418 } } } }] });
    assert.equal(invalid.statusCode, 400);
    assert.deepEqual((await app.inject({ url: '/api/test-cases', headers })).json(), flow.testCases);
    assert.equal((await app.inject({ method: 'POST', url: '/api/test-runs', headers, payload: { caseIds: ['missing'] } })).statusCode, 400);
    const start = await app.inject({ method: 'POST', url: '/api/test-runs', headers, payload: {} });
    assert.equal(start.statusCode, 202, start.body);
    const id = start.json().id;
    let suite = start.json();
    for (let attempt = 0; suite.state === 'running' && attempt < 150; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      suite = (await app.inject({ url: `/api/test-runs/${id}`, headers })).json();
    }
    assert.equal(suite.state, 'failed');
    assert.deepEqual(suite.cases.map((entry: {state: string}) => entry.state), ['passed', 'failed', 'passed']);
    assert.equal(suite.cases[0].run.steps.bound.input.quantity, 12);
    assert.equal(suite.cases[1].run.steps.stock.result.body.available, 12);
    assert.equal(suite.cases[2].run.steps.stock.input.quantity, 20);
    assert.equal(suite.cases[2].run.steps.stock.result.body.fulfillable, false);
    assert.equal((await app.inject({ url: '/api/test-runs/absent', headers })).statusCode, 404);
    // Start a selected case even when it is excluded from Run all, then cancel
    // before its following case can execute.
    const selected = await app.inject({ method: 'POST', url: '/api/test-runs', headers, payload: { caseIds: ['disabled', 'normal'] } });
    assert.equal(selected.statusCode, 202, selected.body);
    await app.inject({ method: 'POST', url: '/api/test-runs/cancel', headers });
    let cancelled = selected.json();
    for (let attempt = 0; cancelled.state === 'running' && attempt < 150; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      cancelled = (await app.inject({ url: `/api/test-runs/${cancelled.id}`, headers })).json();
    }
    assert.equal(cancelled.state, 'cancelled');
    assert.ok(cancelled.cases.some((entry: {state: string}) => entry.state === 'skipped'));
    await app.close(); app = await createPlatform({ directory, port: 4897 });
    assert.deepEqual((await app.inject({ url: '/api/test-cases', headers })).json(), flow.testCases);
    assert.equal((await app.inject({ url: `/api/test-runs/${id}`, headers })).json().state, 'failed');
  } finally { await app.close(); await rm(directory, { recursive: true, force: true }); }
});
