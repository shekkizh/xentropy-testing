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
    const writeHeaders = { ...session, 'x-xentropy-csrf': bootstrap.csrf };
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/start', headers: session, payload: {} })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: '/api/auth/start', headers: { ...writeHeaders, origin: 'https://attacker.example' }, payload: {} })).statusCode, 403);
    const live = await app.inject({ method: 'POST', url: '/api/runs', headers: writeHeaders, payload: { workflow: bootstrap.workflow, model: 'any' } });
    assert.equal(live.statusCode, 401); assert.match(live.json().error, /ChatGPT/);
    const realWorkflow = { name: 'Actual inventory HTTP check', steps: [bootstrap.workflow.steps[0]] };
    const start = await app.inject({ method: 'POST', url: '/api/runs', headers: writeHeaders, payload: { workflow: realWorkflow } });
    assert.equal(start.statusCode, 202);
    let run;
    for (let attempt = 0; attempt < 50; attempt++) {
      run = (await app.inject({ url: `/api/runs/${start.json().id}`, headers: session })).json();
      if (run.state !== 'running') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(run.state, 'passed');
    assert.equal(run.steps.inventory.result.trace.source, 'real');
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
