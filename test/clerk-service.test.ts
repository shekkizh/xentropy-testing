import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { serviceClerkConfiguration } from '../src/service/config.js';
import { clerkIssuer } from '../src/service/auth.js';
import { ServiceStore } from '../src/service/store.js';

const origin = 'https://xentropy.tech';
const issuer = 'https://test.clerk.accounts.dev';
const publishableKey = `pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}`;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
function token(userId = 'user_alice', claims: Record<string, unknown> = {}) {
  const at = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ v: 2, iss: issuer, azp: origin, sub: userId, sid: 'sess_test', iat: at, nbf: at - 1, exp: at + 300, ...claims })).toString('base64url');
  const unsigned = `${header}.${payload}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
}
const headers = (jwt: string) => ({ authorization: `Bearer ${jwt}` });
const spec = { name: 'Private native workflow', instructions: 'Preserve binary input.', files: [{ path: 'run.sh', content: '#!/bin/sh\nexit 0\n', executable: true }, { path: 'input.bin', content: 'AP8=', encoding: 'base64' }], command: ['sh', 'run.sh'] };
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'clerk-service-'));
  const store = await ServiceStore.open(directory);
  const operator = await store.createAccount('legacy-operator', 'free');
  await store.close();
  let executions = 0;
  const options: ServiceOptions = { directory, browserOrigins: [origin], clerk: { publishableKey, secretKey: 'sk_test_fixture', jwtKey, authorizedParties: [origin] },
    runCreditMicroUsd: 50_000, workspaces: { enabled: true, artifactDirectory: 'unused' },
    workspaceExecutor: async request => {
      executions++;
      return { record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: request.spec.command!, state: 'passed', output: 'PASS', startedAt: new Date().toISOString() },
        spec: request.spec, hosting: { provider: 'vercel-sandbox', sandboxName: 'test-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
    } };
  const app = await createService(options);
  return { app, directory, operator, options, executions: () => executions, close: async () => { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('Clerk configuration fails closed, requires exact parties, and derives one issuer', async () => {
  assert.equal(serviceClerkConfiguration({}), undefined);
  assert.throws(() => serviceClerkConfiguration({ CLERK_SECRET_KEY: '' }), /requires a publishable key/);
  assert.throws(() => serviceClerkConfiguration({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: '  ' }), /requires a publishable key/);
  assert.throws(() => serviceClerkConfiguration({ CLERK_SECRET_KEY: 'secret' }), /requires a publishable key/);
  assert.throws(() => serviceClerkConfiguration({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey, CLERK_SECRET_KEY: 'sk_test_fixture', CLERK_JWT_KEY: jwtKey }), /requires XENTROPY/);
  const configuration = serviceClerkConfiguration({ NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey, CLERK_SECRET_KEY: 'sk_test_fixture', CLERK_JWT_KEY: jwtKey.replaceAll('\n', '\\n'), XENTROPY_SERVICE_BROWSER_ORIGINS: origin });
  assert.equal(configuration?.jwtKey, jwtKey);
  assert.equal(clerkIssuer(publishableKey), issuer);
  for (const authorizedParties of [[], [origin + '/path'], ['https://*.xentropy.tech'], ['http://localhost:3000']]) {
    const directory = await mkdtemp(join(tmpdir(), 'clerk-invalid-'));
    try { await assert.rejects(createService({ directory, clerk: { publishableKey, secretKey: 'sk_test_fixture', jwtKey, authorizedParties }, workspaces: { enabled: false, artifactDirectory: 'unused' } }), /exact|HTTPS/); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
});

test('official Clerk verification rejects bad signatures, expired sessions, absent/wrong parties and wrong issuer without provisioning', async () => {
  const f = await fixture();
  try {
    const valid = token();
    for (const authorization of [undefined, `Bearer ${f.operator.token}`, `Bearer ${valid.slice(0, -12)}invalidbytes`,
      `Bearer ${token('user_alice', { exp: Math.floor(Date.now() / 1000) - 100 })}`, `Bearer ${token('user_alice', { azp: 'https://evil.example' })}`,
      `Bearer ${token('user_alice', { azp: undefined })}`, `Bearer ${token('user_alice', { iss: 'https://other.clerk.accounts.dev' })}`]) {
      const response = await f.app.inject({ url: '/v1/subscription', headers: authorization ? { authorization } : {} });
      assert.equal(response.statusCode, 401, response.body);
      assert.equal(response.body.includes('invalidbytes'), false);
    }
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: { cookie: `__session=${valid}` } })).statusCode, 401);
    assert.equal(JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8')).accounts.length, 1);
    assert.equal(f.executions(), 0);
    const capabilities = (await f.app.inject({ url: '/v1/capabilities' })).json();
    assert.equal(capabilities.auth, 'clerk-session');
    assert.equal((await f.app.inject({ url: '/v1/plans' })).json().assignment, 'clerk-self-service');
    assert.deepEqual(capabilities.authentication, { mode: 'clerk', publishableKey, issuer });
    assert.equal(JSON.stringify(capabilities).includes('sk_test_fixture'), false);
    assert.equal(JSON.stringify(capabilities).includes(jwtKey), false);
    assert.equal((await f.app.inject({ method: 'OPTIONS', url: '/v1/subscription', headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' } })).statusCode, 204);
  } finally { await f.close(); }
});

test('verified users receive exactly one persisted free account under concurrent requests, with no bearer credential', async () => {
  const f = await fixture();
  try {
    const jwt = token();
    const results = await Promise.all(Array.from({ length: 12 }, () => f.app.inject({ url: '/v1/subscription', headers: headers(jwt) })));
    for (const response of results) assert.equal(response.statusCode, 200, response.body);
    const accountId = results[0].json().accountId;
    assert.ok(results.every(response => response.json().accountId === accountId));
    assert.equal(results[0].json().plan.id, 'free');
    assert.equal(results[0].json().credits.remainingMicroUsd, 5_000_000);
    const ledger = JSON.parse(await readFile(join(f.directory, 'service.json'), 'utf8'));
    assert.equal(ledger.accounts.length, 2);
    const account = ledger.accounts.find((value: { id: string }) => value.id === accountId);
    assert.deepEqual(account.identity, { provider: 'clerk', issuer, userId: 'user_alice' });
    assert.equal(account.credentialHash, undefined);
    assert.equal(JSON.stringify(ledger).includes(jwt), false);
    await f.app.close();
    const reopened = await createService(f.options);
    try {
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: headers(token()) })).json().accountId, accountId);
      assert.equal((await reopened.inject({ url: '/v1/subscription', headers: headers(f.operator.token) })).statusCode, 401);
    } finally { await reopened.close(); }
  } finally { await f.close(); }
});

test('Clerk tenants isolate CRUD, file inspection, execution, usage, credits and idempotency keys', async () => {
  const f = await fixture();
  try {
    const alice = headers(token()); const bob = headers(token('user_bob'));
    const created = await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: alice, payload: spec });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().id;
    assert.deepEqual((await f.app.inject({ url: '/v1/workspaces', headers: bob })).json(), []);
    for (const suffix of ['', '/files']) assert.equal((await f.app.inject({ url: `/v1/workspaces/${id}${suffix}`, headers: bob })).statusCode, 404);
    assert.equal((await f.app.inject({ url: `/v1/workspaces/${id}/export`, headers: alice })).statusCode, 404);
    for (const operation of ['run', 'prepare', 'cancel']) assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${id}/${operation}`, headers: { ...bob, 'idempotency-key': 'same-tenant-key' }, payload: operation === 'prepare' ? { model: 'unauthorized' } : {} })).statusCode, 404);
    const request = { method: 'POST' as const, url: `/v1/workspaces/${id}/run`, headers: { ...alice, 'idempotency-key': 'same-tenant-key' }, payload: {} };
    const run = await f.app.inject(request); assert.equal(run.statusCode, 200, run.body);
    assert.equal((await f.app.inject(request)).json().replayed, true);
    assert.equal(f.executions(), 1);
    assert.equal((await f.app.inject({ url: '/v1/usage', headers: alice })).json().records.length, 1);
    assert.equal((await f.app.inject({ url: '/v1/usage', headers: bob })).json().records.length, 0);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: bob })).json().credits.remainingMicroUsd, 5_000_000);
    assert.equal((await f.app.inject({ url: '/v1/subscription', headers: alice })).json().credits.remainingMicroUsd, 4_950_000);
    const inspected = await f.app.inject({ url: `/v1/workspaces/${id}/files`, headers: alice });
    assert.equal(inspected.statusCode, 200, inspected.body);
    assert.deepEqual(inspected.json(), { files: run.json().spec.files });
    const files = inspected.json().files;
    for (const original of spec.files) {
      const stored = files.find((file: { path: string }) => file.path === original.path);
      assert.deepEqual(Buffer.from(stored.content, stored.encoding === 'base64' ? 'base64' : 'utf8'), Buffer.from(original.content, original.encoding === 'base64' ? 'base64' : 'utf8'));
      assert.equal(stored.executable, original.executable === true);
    }
  } finally { await f.close(); }
});

test('same verified user ID from a different Clerk issuer maps to a separate account and cannot receive an operator key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clerk-issuer-store-'));
  const store = await ServiceStore.open(directory);
  try {
    const alice = await store.accountForIdentity({ provider: 'clerk', issuer, userId: 'user_same' });
    const other = await store.accountForIdentity({ provider: 'clerk', issuer: 'https://other.clerk.accounts.dev', userId: 'user_same' });
    assert.notEqual(alice.id, other.id);
    await assert.rejects(store.rotateCredential(alice.id), /Clerk sessions/);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});
