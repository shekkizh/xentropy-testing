import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { credentialHash, ServiceStore, type ServiceData } from '../src/service/store.js';
import { AGENT_SCOPES, type AgentScope } from '../src/service/agent-auth.js';
import { serviceAgentApprovalConfiguration } from '../src/service/config.js';

const origin = 'https://xentropy.tech', issuer = 'https://agents.clerk.accounts.dev';
const publishableKey = `pk_test_${Buffer.from('agents.clerk.accounts.dev$').toString('base64')}`;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwtKey = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const clerk = { publishableKey, secretKey: 'sk_test_fixture', jwtKey, authorizedParties: [origin] };
const authorization = (token: string) => ({ authorization: `Bearer ${token}` });
const newCredential = () => `xent_a_${randomBytes(32).toString('base64url')}`;
function human(userId = 'user_alice') {
  const at = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-key' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ v: 2, iss: issuer, azp: origin, sub: userId, sid: 'session-test', iat: at, nbf: at - 1, exp: at + 300 })).toString('base64url');
  const data = `${header}.${payload}`;
  return authorization(`${data}.${sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`);
}
const workspaceSpec = { name: 'Agent workspace', instructions: 'Run the native tests.', files: [], command: ['sh', 'run.sh'] };
async function fixture(extra: Partial<ServiceOptions> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-agent-auth-'));
  let current = new Date(), executions = 0;
  const options: ServiceOptions = { directory, clerk, agentApprovalOrigin: origin, browserOrigins: [origin], now: () => current,
    allowedModels: ['test-model'], modelCreditRates: { 'test-model': 100_000 }, runCreditMicroUsd: 50_000,
    workspaces: { enabled: true, trustedPreparation: true, apiKey: 'private-operator-secret', artifactDirectory: 'unused' },
    workspaceExecutor: async request => {
      executions++;
      return { record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: request.spec.command!,
        state: request.operation === 'prepare' ? 'ready' : 'passed', output: 'PASS' }, spec: request.spec,
      hosting: { provider: 'vercel-sandbox', sandboxName: 'agent-test-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
    }, ...extra };
  let app = await createService(options);
  const register = async (scopes: readonly AgentScope[] = AGENT_SCOPES, token = newCredential(), name = 'Workspace agent') => {
    const response = await app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload: { name, scopes, credentialHash: credentialHash(token) } });
    assert.equal(response.statusCode, 201, response.body); return { token, ...response.json() };
  };
  const approve = (id: string, scopes: readonly AgentScope[], headers = human(), expiresInDays = 30) => app.inject({ method: 'POST', url: `/v1/agent-authorizations/${id}/approve`, headers, payload: { scopes, expiresInDays } });
  const poll = (id: string, token: string) => app.inject({ method: 'POST', url: `/v1/agent-authorizations/${id}/poll`, headers: authorization(token), payload: {} });
  const grant = async (scopes: readonly AgentScope[] = AGENT_SCOPES, headers = human()) => {
    const enrollment = await register(scopes), approved = await approve(enrollment.id, scopes, headers);
    assert.equal(approved.statusCode, 200, approved.body); return { ...enrollment, agent: approved.json() };
  };
  const create = async (headers = human()) => {
    const response = await app.inject({ method: 'POST', url: '/v1/workspaces', headers, payload: workspaceSpec });
    assert.equal(response.statusCode, 201, response.body); return response.json();
  };
  return { get app() { return app; }, directory, options, register, approve, poll, grant, create,
    executions: () => executions, at: () => current, advance: (ms: number) => { current = new Date(current.getTime() + ms); },
    ledger: async () => JSON.parse(await readFile(join(directory, 'service.json'), 'utf8')) as ServiceData,
    async reopen() { await app.close(); app = await createService(options); },
    async close() { await app.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('agent enrollment requires explicit approved UI origin and Clerk while management remains available without enrollment', async () => {
  assert.equal(serviceAgentApprovalConfiguration({}), undefined);
  assert.throws(() => serviceAgentApprovalConfiguration({ XENTROPY_AGENT_APPROVAL_ORIGIN: ' ' }), /nonempty/);
  assert.equal(serviceAgentApprovalConfiguration({ XENTROPY_AGENT_APPROVAL_ORIGIN: origin }), origin);
  const f = await fixture({ agentApprovalOrigin: undefined });
  try {
    const caps = (await f.app.inject({ url: '/v1/capabilities' })).json();
    assert.deepEqual(caps.agentAuthorization, { supported: true, registrationAvailable: false, approvalOrigin: null, requestExpiresInSeconds: 600, maxGrantDays: 30 });
    const registration = await f.app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload: { name: 'Agent', scopes: ['workspaces:read'], credentialHash: credentialHash(newCredential()) } });
    assert.equal(registration.statusCode, 503);
    assert.deepEqual((await f.app.inject({ url: '/v1/agents', headers: human() })).json(), []);
    for (const agentApprovalOrigin of ['https://evil.example', `${origin}/path`, `${origin}/`, '']) await assert.rejects(createService({ ...f.options, agentApprovalOrigin }), /exact approved/);
    await assert.rejects(createService({ ...f.options, clerk: undefined, agentApprovalOrigin: origin }), /requires Clerk/);
    await assert.rejects(createService({ ...f.options, agentApprovalOrigin: origin, clerk: { ...clerk, authorizedParties: ['https://other.example'] } }), /exact approved/);
  } finally { await f.close(); }
  const operator = await fixture({ clerk: undefined, agentApprovalOrigin: undefined });
  try {
    await operator.app.close();
    const store = await ServiceStore.open(operator.directory), account = await store.createAccount('operator-account', 'free'); await store.close();
    await operator.reopen();
    assert.equal((await operator.app.inject({ url: '/v1/capabilities' })).json().agentAuthorization.supported, false);
    assert.equal((await operator.app.inject({ url: '/v1/agents', headers: authorization(account.token) })).statusCode, 403);
    assert.equal((await operator.app.inject({ method: 'POST', url: '/v1/agent-authorizations/unknown/approve', headers: authorization(account.token), payload: { scopes: ['workspaces:read'] } })).statusCode, 403);
  } finally { await operator.close(); }
});

test('anonymous enrollment and proof polling create no account, expose no credential hashes, and survive approval restart', async () => {
  const f = await fixture();
  try {
    const enrollment = await f.register(['workspaces:read', 'workspaces:run']);
    assert.match(enrollment.userCode, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    assert.equal(enrollment.interval, 5); assert.equal(enrollment.verificationUri, `${origin}/services?agent_code=${enrollment.userCode}`);
    assert.equal(Date.parse(enrollment.expiresAt) - f.at().getTime(), 600_000);
    assert.equal((await f.ledger()).accounts.length, 0); assert.equal((await f.ledger()).calls.length, 0);
    assert.deepEqual((await f.poll(enrollment.id, enrollment.token)).json(), { status: 'pending' });
    assert.equal((await f.poll(enrollment.id, newCredential())).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agent-authorizations/${enrollment.id}/poll`, headers: human(), payload: {} })).statusCode, 401);
    assert.equal((await f.app.inject({ url: '/v1/workspaces', headers: authorization(enrollment.token) })).statusCode, 401);
    await f.reopen();
    const lookup = await f.app.inject({ url: `/v1/agent-authorizations?userCode=${enrollment.userCode}`, headers: human() });
    assert.equal(lookup.statusCode, 200, lookup.body); assert.equal(lookup.json().status, 'pending');
    const approved = await f.approve(enrollment.id, ['workspaces:read']); assert.equal(approved.statusCode, 200, approved.body);
    const agent = approved.json(); assert.equal(agent.revokedAt, null); assert.deepEqual(agent.scopes, ['workspaces:read']);
    assert.equal(Date.parse(agent.expiresAt) - Date.parse(agent.createdAt), 30 * 86_400_000);
    await f.reopen();
    assert.deepEqual((await f.poll(enrollment.id, enrollment.token)).json(), { status: 'approved', agent });
    const identity = await f.app.inject({ url: '/v1/agent', headers: authorization(enrollment.token) });
    assert.deepEqual(identity.json(), agent);
    assert.equal((await f.app.inject({ url: '/v1/agent', headers: human() })).statusCode, 403);
    const grants = await f.app.inject({ url: '/v1/agents', headers: human() }); assert.deepEqual(grants.json(), [agent]);
    const persisted = await readFile(join(f.directory, 'service.json'), 'utf8');
    assert.equal(persisted.includes(enrollment.token), false); assert.equal(persisted.includes(enrollment.userCode), false);
    for (const response of [lookup, approved, identity, grants, await f.poll(enrollment.id, enrollment.token)]) {
      assert.equal(response.body.includes(credentialHash(enrollment.token)), false); assert.equal(response.body.includes(enrollment.token), false);
      assert.equal(response.body.includes('userCodeHash'), false); assert.equal(response.body.includes('accountId'), false);
    }
    assert.equal((await f.ledger()).calls.length, 0); assert.equal(f.executions(), 0);
  } finally { await f.close(); }
});

test('agent scopes isolate read, write, run and prepare while reserving management for humans', async () => {
  const f = await fixture();
  try {
    const workspace = await f.create(), reader = await f.grant(['workspaces:read']);
    for (const url of ['/v1/workspaces', `/v1/workspaces/${workspace.id}`, `/v1/workspaces/${workspace.id}/files`, '/v1/runs', '/v1/analytics', '/v1/usage', '/v1/subscription']) {
      assert.equal((await f.app.inject({ url, headers: authorization(reader.token) })).statusCode, 200, url);
    }
    for (const suffix of ['run', 'prepare', 'cancel']) {
      assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/${suffix}`, headers: { ...authorization(reader.token), 'idempotency-key': 'forbidden-operation' }, payload: suffix === 'prepare' ? { model: 'test-model' } : {} })).statusCode, 403);
    }
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/workspaces', headers: authorization(reader.token), payload: workspaceSpec })).statusCode, 403);
    for (const url of ['/v1/agents', `/v1/agent-authorizations?userCode=${reader.userCode}`]) assert.equal((await f.app.inject({ url, headers: authorization(reader.token) })).statusCode, 403);
    for (const url of [`/v1/agents/${reader.agent.id}/revoke`, `/v1/agent-authorizations/${reader.id}/approve`, `/v1/agent-authorizations/${reader.id}/deny`]) {
      assert.equal((await f.app.inject({ method: 'POST', url, headers: authorization(reader.token), payload: {} })).statusCode, 403);
    }
    const runner = await f.grant(['workspaces:read', 'workspaces:write', 'workspaces:run']);
    const authored = await f.create(authorization(runner.token));
    assert.deepEqual(authored.createdBy, { type: 'agent', agentId: runner.agent.id, name: runner.name });
    const executed = await f.app.inject({ method: 'POST', url: `/v1/workspaces/${authored.id}/run`, headers: { ...authorization(runner.token), 'idempotency-key': 'agent-run' }, payload: {} });
    assert.equal(executed.statusCode, 200, executed.body); assert.deepEqual(executed.json().record.createdBy, authored.createdBy);
    const history = (await f.app.inject({ url: `/v1/runs/${executed.json().callId}`, headers: authorization(reader.token) })).json();
    assert.deepEqual(history.actor, authored.createdBy);
    assert.deepEqual((await f.app.inject({ url: '/v1/usage', headers: human() })).json().records[0].actor, authored.createdBy);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${authored.id}/prepare`, headers: { ...authorization(runner.token), 'idempotency-key': 'no-prepare' }, payload: { model: 'test-model' } })).statusCode, 403);
    const preparer = await f.grant(['workspaces:read', 'workspaces:prepare']);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/prepare`, headers: { ...authorization(preparer.token), 'idempotency-key': 'agent-prepare' }, payload: { model: 'test-model' } })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/cancel`, headers: authorization(preparer.token), payload: {} })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...authorization(preparer.token), 'idempotency-key': 'no-run-scope' }, payload: {} })).statusCode, 403);
    assert.equal(f.executions(), 2);
  } finally { await f.close(); }
});

test('agent principals remain bound to the approving account and human calls retain a distinct actor', async () => {
  const f = await fixture();
  try {
    const alice = await f.grant(), bob = await f.grant(AGENT_SCOPES, human('user_bob'));
    const bobWorkspace = await f.create(human('user_bob'));
    for (const suffix of ['', '/files']) assert.equal((await f.app.inject({ url: `/v1/workspaces/${bobWorkspace.id}${suffix}`, headers: authorization(alice.token) })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/workspaces/${bobWorkspace.id}/run`, headers: { ...authorization(alice.token), 'idempotency-key': 'foreign-run' }, payload: {} })).statusCode, 404);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agents/${bob.agent.id}/revoke`, headers: human(), payload: {} })).statusCode, 404);
    const run = (await f.app.inject({ method: 'POST', url: `/v1/workspaces/${bobWorkspace.id}/run`, headers: { ...human('user_bob'), 'idempotency-key': 'human-run' }, payload: {} })).json();
    assert.equal((await f.app.inject({ url: `/v1/runs/${run.callId}`, headers: authorization(alice.token) })).statusCode, 404);
    const history = (await f.app.inject({ url: `/v1/runs/${run.callId}`, headers: authorization(bob.token) })).json();
    assert.deepEqual(history.actor, { type: 'human' }); assert.deepEqual(run.record.createdBy, { type: 'human' });
    assert.deepEqual((await f.app.inject({ url: '/v1/runs', headers: authorization(alice.token) })).json().records, []);
    assert.equal((await f.app.inject({ url: `/v1/agent-authorizations?userCode=${bob.userCode}`, headers: human() })).statusCode, 404);
    for (const id of ['__proto__', 'constructor', 'toString']) assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agents/${id}/revoke`, headers: human(), payload: {} })).statusCode, 404);
    assert.equal(Object.hasOwn(Object.prototype, 'revokedAt'), false);
    assert.equal((await f.app.inject({ url: '/v1/agent', headers: authorization(alice.token) })).statusCode, 200);
  } finally { await f.close(); }
});

test('denial, request expiry, grant expiry and revocation fail closed without reusing a credential', async () => {
  const f = await fixture();
  try {
    const denied = await f.register(['workspaces:read']);
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agent-authorizations/${denied.id}/deny`, headers: human(), payload: {} })).statusCode, 200);
    assert.deepEqual((await f.poll(denied.id, denied.token)).json(), { status: 'denied' });
    assert.equal((await f.approve(denied.id, ['workspaces:read'])).statusCode, 409);
    const expired = await f.register(['workspaces:read']); f.advance(600_001);
    assert.deepEqual((await f.poll(expired.id, expired.token)).json(), { status: 'expired' });
    assert.equal((await f.approve(expired.id, ['workspaces:read'])).statusCode, 410);
    const short = await f.register(['workspaces:read']);
    assert.equal((await f.approve(short.id, ['workspaces:read'], human(), 1)).statusCode, 200);
    f.advance(86_400_001);
    assert.equal((await f.app.inject({ url: '/v1/agent', headers: authorization(short.token) })).statusCode, 401);
    assert.deepEqual((await f.poll(short.id, short.token)).json(), { status: 'expired' });
    const revoked = await f.grant();
    const response = await f.app.inject({ method: 'POST', url: `/v1/agents/${revoked.agent.id}/revoke`, headers: human(), payload: {} });
    assert.equal(response.statusCode, 200); assert.equal(response.json().revokedAt, f.at().toISOString());
    await f.reopen();
    assert.equal((await f.app.inject({ url: '/v1/workspaces', headers: authorization(revoked.token) })).statusCode, 401);
    assert.deepEqual((await f.poll(revoked.id, revoked.token)).json(), { status: 'denied' });
    f.advance(2 * 86_400_000);
    const reuse = await f.app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload: { name: 'Reuse revoked', scopes: ['workspaces:read'], credentialHash: credentialHash(revoked.token) } });
    assert.equal(reuse.statusCode, 409);
    assert.equal(f.executions(), 0); assert.equal((await f.ledger()).calls.length, 0);
  } finally { await f.close(); }
});

test('approval is atomic across human races and cannot escalate requested scopes or expiry', async () => {
  const f = await fixture();
  try {
    const enrollment = await f.register(['workspaces:read', 'workspaces:run']);
    for (const scopes of [[], ['workspaces:read', 'workspaces:read'], ['workspaces:write'], ['workspaces:read', 'workspaces:write'], ['workspaces:read', 'admin']]) {
      assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agent-authorizations/${enrollment.id}/approve`, headers: human(), payload: { scopes } })).statusCode, 400);
    }
    for (const expiresInDays of [0, 31, 1.5, '30']) assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agent-authorizations/${enrollment.id}/approve`, headers: human(), payload: { scopes: ['workspaces:read'], expiresInDays } })).statusCode, 400);
    const responses = await Promise.all([f.approve(enrollment.id, ['workspaces:read'], human()), f.approve(enrollment.id, ['workspaces:read'], human('user_bob'))]);
    assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 409]);
    const ledger = await f.ledger();
    assert.equal(ledger.accounts.flatMap(account => Object.values(account.agents ?? {})).length, 1);
    assert.equal((await f.poll(enrollment.id, enrollment.token)).json().status, 'approved');
    const stored = await readFile(join(f.directory, 'service.json'), 'utf8');
    assert.equal(stored.includes(enrollment.token), false);
  } finally { await f.close(); }
});

test('revocation during queued creation or admission blocks new work and charges', async () => {
  for (const operation of ['create', 'run'] as const) {
    const f = await fixture(), original = ServiceStore.prototype.update;
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
    try {
      const grant = await f.grant(), workspace = await f.create(); let hold = true;
      ServiceStore.prototype.update = function<T>(this: ServiceStore, change: (data: ServiceData) => T): Promise<T> {
        if (this.directory === f.directory && hold) { hold = false; entered(); return waiting.then(() => original.call(this, change)) as Promise<T>; }
        return original.call(this, change) as Promise<T>;
      };
      const pending = f.app.inject({ method: 'POST', url: operation === 'create' ? '/v1/workspaces' : `/v1/workspaces/${workspace.id}/run`,
        headers: { ...authorization(grant.token), 'idempotency-key': 'revocation-race' }, payload: operation === 'create' ? workspaceSpec : {} }).then(response => response);
      await ready;
      assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agents/${grant.agent.id}/revoke`, headers: human(), payload: {} })).statusCode, 200);
      release();
      assert.equal((await pending).statusCode, 401); assert.equal(f.executions(), 0);
      const ledger = await f.ledger(); assert.equal(ledger.calls.length, 0); assert.equal(Object.keys(ledger.accounts[0].workspaces).length, 1);
    } finally { release?.(); ServiceStore.prototype.update = original; await f.close(); }
  }
});

test('enrollment validates requests, limits anonymous abuse, and prunes only old request records', async () => {
  const f = await fixture();
  try {
    const valid = { name: 'Agent', scopes: ['workspaces:read'], credentialHash: credentialHash(newCredential()) };
    for (const payload of [{ ...valid, token: newCredential() }, { ...valid, name: '' }, { ...valid, name: 'x'.repeat(121) }, { ...valid, scopes: ['admin'] }, { ...valid, credentialHash: 'not-a-hash' }]) {
      assert.equal((await f.app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload })).statusCode, 400);
    }
    f.advance(60_001);
    const registrations = [];
    for (let index = 0; index < 10; index++) registrations.push(await f.register(['workspaces:read']));
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload: valid })).statusCode, 429);
    assert.equal((await f.ledger()).accounts.length, 0);
    f.advance(2 * 86_400_000);
    const fresh = await f.register(['workspaces:read']);
    assert.deepEqual((await f.ledger()).agentAuthorizations?.map(entry => entry.id), [fresh.id]);
    await f.app.close();
    const data = await f.ledger(), request = data.agentAuthorizations![0];
    data.agentAuthorizations = Array.from({ length: 1000 }, (_, index) => ({ ...request, id: randomUUID(), credentialHash: credentialHash(`request-${index}`), userCodeHash: credentialHash(`code-${index}`) }));
    await writeFile(join(f.directory, 'service.json'), JSON.stringify(data)); await f.reopen();
    assert.equal((await f.app.inject({ method: 'POST', url: '/v1/agent-authorizations', payload: valid })).statusCode, 429);
  } finally { await f.close(); }
});


test('human authorization-code lookup rate limits guesses per account and IP', async () => {
  const f = await fixture();
  try {
    const enrollment = await f.register(['workspaces:read']);
    const lookup = (userCode: string, headers = human()) => f.app.inject({ url: `/v1/agent-authorizations?userCode=${userCode}`, headers });
    assert.equal((await lookup(enrollment.userCode)).statusCode, 200);
    const wrongCode = enrollment.userCode === '0000-0000' ? '1111-1111' : '0000-0000';
    for (let index = 0; index < 9; index++) assert.equal((await lookup(wrongCode)).statusCode, 404);
    const limited = await lookup(wrongCode); assert.equal(limited.statusCode, 429); assert.equal(limited.headers['retry-after'], '60');
    assert.equal((await lookup(enrollment.userCode)).statusCode, 429);
    assert.equal((await lookup(enrollment.userCode, human('user_bob'))).statusCode, 200);
    f.advance(60_001);
    assert.equal((await lookup(enrollment.userCode)).statusCode, 200);
    assert.equal((await f.ledger()).calls.length, 0);
  } finally { await f.close(); }
});

test('revocation preserves admitted execution, actor and charge while blocking agent replay', async () => {
  let release!: () => void, entered!: () => void, executions = 0;
  const ready = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ workspaceExecutor: async request => {
    executions++; entered(); await waiting;
    return { record: { id: 'worker-id', name: request.spec.name, instructions: request.spec.instructions, command: request.spec.command!, state: 'passed', output: 'PASS' }, spec: request.spec,
      hosting: { provider: 'vercel-sandbox', sandboxName: 'test-vm', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
  } });
  try {
    const grant = await f.grant(), workspace = await f.create(authorization(grant.token));
    const actor = { type: 'agent', agentId: grant.agent.id, name: grant.name };
    const run = (headers: Record<string, string>, key = 'admitted-before-revoke') => f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...headers, 'idempotency-key': key }, payload: {} });
    const pending = run(authorization(grant.token)).then(response => response);
    await ready;
    assert.equal((await f.app.inject({ method: 'POST', url: `/v1/agents/${grant.agent.id}/revoke`, headers: human(), payload: {} })).statusCode, 200);
    release();
    const completed = await pending; assert.equal(completed.statusCode, 200, completed.body);
    const snapshot = (await f.app.inject({ url: `/v1/runs/${completed.json().callId}`, headers: human() })).json();
    assert.equal(snapshot.outcome, 'passed'); assert.deepEqual(snapshot.actor, actor); assert.equal(snapshot.charge.amountMicroUsd, 50_000);
    assert.equal((await run(authorization(grant.token))).statusCode, 401);
    const replay = await run(human()); assert.equal(replay.statusCode, 200); assert.equal(replay.json().callId, completed.json().callId); assert.equal(executions, 1);
    assert.equal((await run(human(), 'later-human-run')).statusCode, 200); assert.equal(executions, 2);
    assert.deepEqual((await f.app.inject({ url: `/v1/runs/${completed.json().callId}`, headers: human() })).json(), snapshot);
    assert.deepEqual((await f.app.inject({ url: `/v1/workspaces/${workspace.id}`, headers: human() })).json().createdBy, actor);
    assert.equal((await f.ledger()).calls.length, 2);
  } finally { release(); await f.close(); }
});

test('existing calls without actor or creator evidence remain unknown after restart', async () => {
  const f = await fixture();
  try {
    const workspace = await f.create();
    const result = await f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/run`, headers: { ...human(), 'idempotency-key': 'legacy-actor-evidence' }, payload: {} });
    assert.equal(result.statusCode, 200);
    await f.app.close();
    const ledger = await f.ledger();
    delete ledger.calls[0].actor; delete ledger.calls[0].workspaceResult!.record.createdBy;
    delete ledger.accounts[0].workspaces[workspace.id].record.createdBy;
    await writeFile(join(f.directory, 'service.json'), JSON.stringify(ledger)); await f.reopen();
    assert.equal((await f.app.inject({ url: `/v1/runs/${result.json().callId}`, headers: human() })).json().actor, null);
    assert.equal((await f.app.inject({ url: '/v1/usage', headers: human() })).json().records[0].actor, null);
    assert.equal(Object.hasOwn((await f.app.inject({ url: `/v1/workspaces/${workspace.id}`, headers: human() })).json(), 'createdBy'), false);
  } finally { await f.close(); }
});

test('agent cancellation requires the scope of the active operation', async () => {
  for (const operation of ['run', 'prepare'] as const) {
    let entered!: () => void, aborted = false;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const f = await fixture({ workspaceExecutor: async request => {
      entered(); await new Promise<void>(resolve => request.signal!.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
      throw new Error('Cancelled provider operation.');
    } });
    try {
      const matching = await f.grant(['workspaces:read', `workspaces:${operation}`]);
      const mismatched = await f.grant(['workspaces:read', operation === 'run' ? 'workspaces:prepare' : 'workspaces:run']);
      const workspace = await f.create();
      const pending = f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/${operation}`, headers: { ...human(), 'idempotency-key': 'operation-scope-cancel' }, payload: operation === 'prepare' ? { model: 'test-model' } : {} }).then(response => response);
      await ready;
      const cancel = (token: string) => f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/cancel`, headers: authorization(token), payload: {} });
      assert.equal((await cancel(mismatched.token)).statusCode, 403); assert.equal(aborted, false);
      const cancelled = await cancel(matching.token); assert.equal(cancelled.statusCode, 200); assert.equal(cancelled.json().state, 'cancelled');
      assert.equal((await pending).statusCode, 504); assert.equal(aborted, true);
    } finally { await f.close(); }
  }
});


test('cancel scopes remain enforced before an admission is published by persistence', async () => {
  for (const operation of ['run', 'prepare'] as const) {
    const f = await fixture(), original = ServiceStore.prototype.update;
    let release!: () => void, entered!: () => void, timeout: NodeJS.Timeout | undefined;
    const ready = new Promise<void>(resolve => { entered = resolve; }), waiting = new Promise<void>(resolve => { release = resolve; });
    try {
      const wrongScope = await f.grant(['workspaces:read', operation === 'run' ? 'workspaces:prepare' : 'workspaces:run']);
      const workspace = await f.create(); let hold = true;
      ServiceStore.prototype.update = function<T>(this: ServiceStore, change: (data: ServiceData) => T): Promise<T> {
        if (this.directory === f.directory && hold) {
          hold = false;
          // Execute reservation against a private snapshot, then delay publication
          // as a slow file/database commit does. The controller already exists.
          const reserved = this.snapshot(), result = change(reserved); entered();
          return waiting.then(() => original.call(this, data => { Object.assign(data, reserved); return result; })) as Promise<T>;
        }
        return original.call(this, change) as Promise<T>;
      };
      const pending = f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/${operation}`, headers: { ...human(), 'idempotency-key': 'unpublished-cancel-scope' }, payload: operation === 'prepare' ? { model: 'test-model' } : {} }).then(response => response);
      await ready;
      assert.equal((await f.app.inject({ url: `/v1/workspaces/${workspace.id}`, headers: human() })).json().state, 'draft');
      const cancellation = f.app.inject({ method: 'POST', url: `/v1/workspaces/${workspace.id}/cancel`, headers: authorization(wrongScope.token), payload: {} }).then(response => response);
      const response = await Promise.race([cancellation, new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), 1000); })]);
      assert.notEqual(response, null, 'A forbidden cancellation must finish without waiting for admission to commit.');
      assert.equal(response!.statusCode, 403);
      clearTimeout(timeout); release();
      assert.equal((await pending).statusCode, 200); assert.equal(f.executions(), 1);
    } finally { clearTimeout(timeout); release?.(); ServiceStore.prototype.update = original; await f.close(); }
  }
});
