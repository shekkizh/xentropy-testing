import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthManager, validateIdentity, requirePlan } from '../src/platform/auth.js';
import { safeDocument } from '../src/platform/storage.js';
import { validateWorkflow } from '../src/workflow.js';
import { createPlatform } from '../src/platform/server.js';

test('OAuth registration persists host identity and keeps credentials outside the public status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xentropy-auth-test-'));
  try {
    const auth = new AuthManager(dir); await auth.init();
    const url = new URL(await auth.begin('http://127.0.0.1:4317/auth/callback'));
    assert.equal(url.origin, 'https://auth.openai.com');
    assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('scope')?.includes('chatgpt.tokens.use.direct'));
    const again = new AuthManager(dir); await again.init();
    const next = new URL(await again.begin('http://127.0.0.1:4317/auth/callback'));
    assert.equal(url.searchParams.get('ext_agent_host_id'), next.searchParams.get('ext_agent_host_id'));
    assert.notEqual(url.searchParams.get('state'), next.searchParams.get('state'));
    assert.equal((await stat(join(dir, 'auth.json'))).mode & 0o777, 0o600);
    assert.deepEqual(auth.status(), { active: null, accounts: [] });
    await assert.rejects(auth.callback({ state: 'wrong', code: 'unused' }), /state did not match/);
    await assert.rejects(auth.begin('http://localhost:4317/auth/callback'), /127.0.0.1/);
    await assert.rejects(auth.callback({ state: url.searchParams.get('state')!, error: 'access_denied' }), /declined/);
    await assert.rejects(auth.callback({ state: url.searchParams.get('state')!, code: 'unused' }), /state did not match/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('identity, consent, context paths and workflow dependencies are validated', () => {
  assert.throws(() => validateIdentity({ sub: 'user', nonce: 'bad' }, 'expected'), /verification/);
  assert.throws(() => requirePlan(['openid']), /not authorized/);
  requirePlan(['resource.invoke', 'chatgpt.tokens.use.direct']);
  for (const path of ['../secret', '/root/file', 'folder/../../key', 'component.json']) assert.throws(() => safeDocument(path));
  const step = { id: 'first', component: 'inventory', mode: 'real', input: {}, bindings: { sku: { step: 'later', field: 'sku' } }, expect: { status: 200, source: 'real' } };
  assert.throws(() => validateWorkflow({ name: 'invalid order', steps: [step] }), /earlier step/);
});

test('platform enforces local session boundaries and runs real HTTP software without any fake model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xentropy-platform-test-'));
  const app = await createPlatform({ directory: dir, port: 4899 });
  const host = { host: '127.0.0.1:4899' };
  try {
    assert.equal((await app.inject({ url: '/api/bootstrap', headers: host })).statusCode, 401);
    assert.equal((await app.inject({ url: '/', headers: { host: 'attacker.example' } })).statusCode, 403);
    const home = await app.inject({ url: '/', headers: host });
    assert.equal(home.statusCode, 200);
    const cookie = String(home.headers['set-cookie']).split(';')[0];
    const session = { ...host, cookie };
    const bootstrap = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    assert.deepEqual(bootstrap.runtime, { provider: 'chatgpt-plan', requiresConnection: true, model: null });
    assert.deepEqual(bootstrap.components.map((c: { definition: { id: string } }) => c.definition.id).sort(), ['checkout', 'inventory', 'pricing', 'shipping']);
    assert.deepEqual(bootstrap.experiments.map((e: { id: string }) => e.id), ['normal', 'carrier-outage', 'stock-shortage', 'inventory-fallback', 'all-simulated']);
    for (const experiment of bootstrap.experiments) validateWorkflow(experiment.workflow);
    assert.equal((await app.inject({ url: '/api/models', headers: session })).statusCode, 401);
    const writeHeaders = { ...session, 'x-xentropy-csrf': bootstrap.csrf };
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/start', headers: session, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/start', headers: { ...writeHeaders, origin: 'https://attacker.example' }, payload: {} })).statusCode, 403);
    const live = await app.inject({ method: 'POST', url: '/api/runs', headers: writeHeaders, payload: { workflow: bootstrap.workflow, model: 'any' } });
    assert.equal(live.statusCode, 401); assert.match(live.json().error, /ChatGPT/);
    const realWorkflow = { name: 'Actual inventory HTTP checks with dependency binding', steps: [bootstrap.workflow.steps[0], {
      id: 'followup', component: 'inventory', mode: 'real', input: { quantity: 1 },
      bindings: { sku: { step: 'inventory', field: 'sku' } }, expect: { status: 200, source: 'real' },
    }] };
    const start = await app.inject({ method: 'POST', url: '/api/runs', headers: writeHeaders, payload: { workflow: realWorkflow } });
    assert.equal(start.statusCode, 202);
    let run;
    // CI runners can take more than a second to finish real HTTP and disk I/O.
    const deadline = Date.now() + 10_000;
    do {
      run = (await app.inject({ url: `/api/runs/${start.json().id}`, headers: session })).json();
      if (run.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.equal(run.state, 'passed');
    assert.equal(run.steps.inventory.result.trace.source, 'real');
    assert.deepEqual(run.steps.inventory.input, { sku: 'WIDGET-1', quantity: 2 });
    assert.deepEqual(run.steps.followup.input, { sku: 'WIDGET-1', quantity: 1 });
    assert.deepEqual(run.steps.inventory.result.body, { sku: 'WIDGET-1', available: 12, fulfillable: true });
    const saved = JSON.parse(await readFile(join(dir, 'runs.json'), 'utf8'));
    assert.equal(saved[0].state, 'passed');
    const stop = await app.inject({ method: 'POST', url: '/api/demo', headers: writeHeaders, payload: { running: false } });
    assert.equal(stop.statusCode, 200, stop.body);
    assert.equal(stop.json().running, false);
    const unavailable = await app.inject({ method: 'POST', url: '/api/components/inventory/invoke', headers: writeHeaders, payload: { mode: 'real', input: { sku: 'WIDGET-1', quantity: 2 } } });
    assert.equal(unavailable.statusCode, 502);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('explicit CLI provider keeps local sessions and records failures without claiming model execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xentropy-cli-platform-test-'));
  const app = await createPlatform({ directory: dir, port: 4900, codexAuth: 'cli' });
  const host = { host: '127.0.0.1:4900' };
  try {
    assert.equal((await app.inject({ url: '/api/models', headers: host })).statusCode, 401);
    const home = await app.inject({ url: '/', headers: host });
    const cookie = String(home.headers['set-cookie']).split(';')[0];
    const session = { ...host, cookie };
    const bootstrap = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    assert.deepEqual(bootstrap.runtime, { provider: 'codex-cli', requiresConnection: false, model: null });
    assert.deepEqual(bootstrap.auth, { active: null, accounts: [] });
    assert.deepEqual((await app.inject({ url: '/api/models', headers: session })).json(), [{ id: 'codex-default', name: 'Codex default (or set CODEX_MODEL)' }]);
    const writeHeaders = { ...session, 'x-xentropy-csrf': bootstrap.csrf };
    const input = { sku: 'WIDGET-1', quantity: 0 };
    // Invalid inputs stop before the SDK is called; this is not a simulated response fixture.
    const invalid = await app.inject({ method: 'POST', url: '/api/components/inventory/invoke', headers: writeHeaders, payload: { input, mode: 'simulate' } });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.json().error, /Input does not match/);
    const native = await app.inject({ method: 'POST', url: '/api/native/inventory/inventory/check', headers: writeHeaders, payload: input });
    assert.equal(native.statusCode, 400);
    const workflow = { name: 'Reject invalid input before inference', steps: [
      { id: 'invalid', component: 'inventory', mode: 'simulate', input, expect: { status: 200, source: 'codex' } },
      { id: 'unreached', component: 'inventory', mode: 'real', input: { sku: 'WIDGET-1', quantity: 1 }, expect: { status: 200, source: 'real' } },
    ] };
    const start = await app.inject({ method: 'POST', url: '/api/runs', headers: writeHeaders, payload: { workflow, model: 'codex-default' } });
    assert.equal(start.statusCode, 202);
    let run;
    // CI runners can take more than a second to finish real HTTP and disk I/O.
    const deadline = Date.now() + 10_000;
    do {
      run = (await app.inject({ url: `/api/runs/${start.json().id}`, headers: session })).json();
      if (run.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    assert.equal(run.state, 'failed');
    assert.equal(run.provider, 'codex-cli');
    assert.equal(run.account, undefined);
    assert.equal(run.failedStep, 'invalid');
    assert.deepEqual(run.steps.invalid.input, input);
    assert.equal(run.steps.invalid.result, undefined);
    assert.equal(run.steps.unreached.state, 'skipped');
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});

test('CLI provider exposes its configured model without accessing ChatGPT registrations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'xentropy-cli-model-test-'));
  const app = await createPlatform({ directory: dir, port: 4901, codexAuth: 'cli', codexModel: 'local-selected-model' });
  const host = { host: '127.0.0.1:4901' };
  try {
    const home = await app.inject({ url: '/', headers: host });
    const session = { ...host, cookie: String(home.headers['set-cookie']).split(';')[0] };
    const bootstrap = (await app.inject({ url: '/api/bootstrap', headers: session })).json();
    assert.equal(bootstrap.runtime.model, 'local-selected-model');
    assert.deepEqual((await app.inject({ url: '/api/models', headers: session })).json(), [{ id: 'local-selected-model', name: 'local-selected-model' }]);
  } finally { await app.close(); await rm(dir, { recursive: true, force: true }); }
});
