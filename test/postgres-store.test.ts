import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { databaseConnectionConfig, PostgresPersistence, type DatabaseConnection } from '../src/service/postgres-store.js';
import { credentialHash, ServiceStore, migrateFileLedger, type ServiceData } from '../src/service/store.js';
import { serviceDatabaseConfiguration } from '../src/service/config.js';

function connection(db: PGlite) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const queries: string[] = [];
  let rejectCommit = false;
  const client: DatabaseConnection = {
    async connect() { await db.waitReady; },
    async query(text, values) {
      queries.push(text);
      const result = await db.query<Record<string, unknown>>(text, values);
      if (rejectCommit && text === 'COMMIT') { rejectCommit = false; throw new Error('Ambiguous driver error with private credentials.'); }
      return result;
    },
    async end() { await db.close(); },
    on(event, listener) { listeners.set(event, [...(listeners.get(event) ?? []), listener]); },
  };
  return { client, queries, failCommit() { rejectCommit = true; }, emit(event: string) { for (const listener of listeners.get(event) ?? []) listener(); } };
}
const empty = (): ServiceData => ({ version: 3, accounts: [], calls: [] });
function evidence(): ServiceData {
  const spec = { name: 'Saved native workflow', instructions: 'Preserve the binary protocol.', command: ['sh', 'run.sh'],
    files: [{ path: 'request.cbor', content: 'AP+A', encoding: 'base64' as const }, { path: 'run.sh', content: 'echo tested', executable: true }] };
  const record = { id: 'workspace-one', name: spec.name, instructions: spec.instructions, command: spec.command, state: 'passed' as const, output: 'Historical output' };
  const result = { spec, record, hosting: { provider: 'vercel-sandbox' as const, sandboxName: 'database-test', isolation: 'per-workspace-microvm' as const, persistent: false as const, cleanup: 'stopped' as const } };
  return { version: 3, accounts: [{ id: 'account-one', name: 'first-team', credentialHash: credentialHash('private-key'), plan: 'free', createdAt: '2026-10-08T00:00:00Z',
    workspaces: { 'workspace-one': { record, spec } } }], calls: ['call-z', 'call-a'].map(id => ({ id, accountId: 'account-one', workspaceId: 'workspace-one', key: id, fingerprint: credentialHash(id),
    operation: 'run' as const, startedAt: '2026-10-08T00:00:00Z', finishedAt: '2026-10-08T00:00:01Z', durationMs: 1000, state: 'completed' as const,
    charge: { amountMicroUsd: 50_000, rateVersion: 'a'.repeat(64), period: '2026-10' }, inputSpec: structuredClone(spec), inputRevision: credentialHash(JSON.stringify(spec)), workspaceResult: structuredClone(result),
    events: [{ at: '2026-10-08T00:00:00Z', type: 'admitted', message: 'Run admitted.' }] })) };
}
type StoredAgentAuthorization = NonNullable<ServiceData['agentAuthorizations']>[number];
function agentAuthorization(id: string, status: StoredAgentAuthorization['status'] = 'pending'): StoredAgentAuthorization {
  return { id, name: `Agent ${id}`, credentialHash: credentialHash(`agent-secret-${id}`), userCodeHash: credentialHash(`user-code-${id}`),
    scopes: ['workspaces:read', 'workspaces:run'], createdAt: '2026-10-08T00:00:00Z', expiresAt: '2026-10-08T00:10:00Z', status,
    ...(status === 'approved' ? { accountId: 'account-one', agentId: `agent-${id}`, decidedAt: '2026-10-08T00:01:00Z' } : {}) };
}

test('Neon configuration retains verified TLS and resolves pooled endpoints for session ownership', () => {
  const config = databaseConnectionConfig('postgresql://owner:private@ep-example-pooler.c-4.us-west-2.aws.neon.tech/neondb?channel_binding=require&sslmode=require');
  const url = new URL(config.connectionString!);
  assert.equal(url.hostname, 'ep-example.c-4.us-west-2.aws.neon.tech');
  assert.deepEqual(config.ssl, { rejectUnauthorized: true }); assert.equal(config.enableChannelBinding, true);
  assert.equal(url.searchParams.has('sslmode'), false); assert.equal(url.searchParams.get('channel_binding'), 'require');
  assert.equal(databaseConnectionConfig('postgres://localhost/test?sslmode=disable').ssl, false);
  assert.throws(() => databaseConnectionConfig('postgres://owner:private@remote.example/test?sslmode=disable'), /verified TLS/);
  assert.throws(() => databaseConnectionConfig('not-a-url-private-value'), /PostgreSQL connection URL/);
  assert.equal(serviceDatabaseConfiguration({}), undefined);
  assert.equal(serviceDatabaseConfiguration({ DATABASE_URL: ' pooled ', DATABASE_URL_UNPOOLED: ' direct ' }), 'direct');
  assert.throws(() => serviceDatabaseConfiguration({ DATABASE_URL: '' }), /nonempty/);
});

test('PostgreSQL round trip retains binary artifacts, immutable evidence, credits and insertion order across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-postgres-'));
  const first = connection(new PGlite(directory));
  let store = await PostgresPersistence.open('postgres://localhost/test', { connection: first.client });
  const original = evidence();
  try {
    await store.save(original, empty());
    assert.deepEqual(await store.load(), original);
    const table = await first.client.query('SELECT data FROM xentropy.accounts');
    assert.equal(Object.hasOwn(JSON.parse(table.rows[0].data), 'workspaces'), false, 'Account credentials are separate from workspace artifacts.');
    const changed = structuredClone(original);
    changed.accounts[0].workspaces['workspace-one'].record.output = 'New output';
    first.queries.length = 0;
    await store.save(changed, original);
    assert.equal(first.queries.filter(text => text.includes('INSERT INTO "xentropy"."runs"')).length, 0, 'Unchanged history must not be rewritten.');
    assert.equal((await store.load()).calls[0].workspaceResult?.record.output, 'Historical output');
    await store.close();
    const second = connection(new PGlite(directory));
    store = await PostgresPersistence.open('postgres://localhost/test', { connection: second.client });
    assert.deepEqual(await store.load(), changed);
    assert.deepEqual((await store.load()).calls.map(call => call.id), ['call-z', 'call-a'], 'Equal timestamps preserve admission order.');
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('import refuses existing account data and preserves the existing ledger', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    const data = evidence(); await store.importEmpty(data);
    await assert.rejects(store.importEmpty(evidence()), /empty database ledger/);
    assert.deepEqual(await store.load(), data);
  } finally { await store.close(); }
});

test('account idempotency uniqueness rolls back conflicting credits and permanently closes admissions', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    const data = evidence(); await store.save(data, empty());
    const next = structuredClone(data); next.calls.push({ ...structuredClone(next.calls[0]), id: 'duplicate-idempotency' });
    await assert.rejects(store.save(next, data), /PostgreSQL persistence failed/);
    const retained = await fixture.client.query('SELECT count(*)::int AS count FROM xentropy.runs');
    assert.equal(retained.rows[0].count, 2);
    assert.throws(() => store.assertHealthy(), /ownership was lost/);
    await assert.rejects(store.save(data, data), /ownership was lost/);
  } finally { await store.close(); }
});

test('ambiguous COMMIT preserves database evidence but prevents writes from a stale in-memory balance', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    fixture.failCommit();
    await assert.rejects(store.save(evidence(), empty()), error => error instanceof Error && /PostgreSQL persistence failed/.test(error.message) && !error.message.includes('private'));
    assert.throws(() => store.assertHealthy(), /ownership was lost/);
    const retained = await fixture.client.query('SELECT count(*)::int AS count FROM xentropy.runs');
    assert.equal(retained.rows[0].count, 2, 'Do not blindly retry an operation after its COMMIT response was lost.');
  } finally { await store.close(); }
});

test('idle database errors and session end both permanently invalidate ownership', async () => {
  for (const event of ['error', 'end']) {
    const fixture = connection(new PGlite());
    const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
    try { fixture.emit(event); assert.throws(() => store.assertHealthy(), /ownership was lost/); await assert.rejects(store.load(), /ownership was lost/); }
    finally { await store.close(); }
  }
});

test('database startup refuses an existing owner before creating or changing tables', async () => {
  const queries: string[] = [];
  const client: DatabaseConnection = { async connect() {}, async end() {}, on() {}, async query(text) { queries.push(text); return { rows: [{ locked: false }] }; } };
  await assert.rejects(PostgresPersistence.open('postgres://localhost/test', { connection: client }), /owned by another/);
  assert.equal(queries.some(text => text.includes('CREATE')), false);
});

test('file migration cannot race an active file-store owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-import-lock-'));
  const store = await ServiceStore.open(directory);
  try { await assert.rejects(migrateFileLedger(directory, 'postgres://localhost/test'), /Stop the file-store/); }
  finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});


test('PostgreSQL retains NUL and surrogate text losslessly without disabling persistence', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    const data = evidence();
    data.accounts[0].workspaces['workspace-one'].spec.instructions = 'instruction\u0000with\ud800surrogate';
    data.accounts[0].workspaces['workspace-one'].record.output = 'native\u0000output\udfff';
    data.calls[0].inputSpec!.instructions = 'original\u0000instruction\ud800';
    data.calls[0].workspaceResult!.record.output = 'returned\u0000output\udfff';
    data.calls[0].workspaceResult!.record.logs = [{at:'2026-10-08T00:00:00Z',stream:'stdout',text:'logged\u0000text\ud800'}];
    await store.save(data, empty());
    assert.deepEqual(await store.load(), data); store.assertHealthy();
    const next = structuredClone(data); next.calls[1].workspaceResult!.record.output = 'next operation';
    await store.save(next, data); assert.deepEqual(await store.load(), next);
  } finally { await store.close(); }
});

test('agent approvals retain hashed credentials, scopes, decisions and insertion order across database restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-postgres-agent-'));
  const first = connection(new PGlite(directory));
  let store = await PostgresPersistence.open('postgres://localhost/test', { connection: first.client });
  try {
    const data = evidence();
    delete data.accounts[0].credentialHash;
    data.accounts[0].identity = { provider: 'clerk', issuer: 'https://clerk.example.test', userId: 'user-one' };
    data.agentAuthorizations = [agentAuthorization('request-z'), agentAuthorization('request-a', 'denied')];
    await store.save(data, empty());
    assert.deepEqual(await store.load(), data);
    const updated = structuredClone(data);
    updated.agentAuthorizations![0] = agentAuthorization('request-z', 'approved');
    const approved = updated.agentAuthorizations![0];
    updated.accounts[0].agents = { [approved.agentId!]: { id: approved.agentId!, name: approved.name,
      credentialHash: approved.credentialHash, scopes: [...approved.scopes], createdAt: approved.decidedAt!, expiresAt: '2026-10-09T00:00:00Z' } };
    first.queries.length = 0;
    await store.save(updated, data);
    assert.equal(first.queries.filter(text => text.includes('INSERT INTO "xentropy"."agent_authorizations"')).length, 1);
    assert.equal(first.queries.filter(text => text.includes('INSERT INTO "xentropy"."accounts"')).length, 1, 'Approval and the account grant persist in one transaction.');
    assert.equal(first.queries.some(text => text.includes('INSERT INTO "xentropy"."runs"')), false);
    const rows = await first.client.query('SELECT credential_hash,code_hash,status,data FROM xentropy.agent_authorizations ORDER BY position');
    assert.equal(rows.rows[0].credential_hash, credentialHash('agent-secret-request-z'));
    assert.equal(rows.rows[0].code_hash, credentialHash('user-code-request-z'));
    assert.equal(rows.rows[0].status, 'approved');
    for (const row of rows.rows) {
      assert.equal(row.data.includes('agent-secret-'), false); assert.equal(row.data.includes('user-code-'), false);
    }
    await store.close();
    const second = connection(new PGlite(directory));
    store = await PostgresPersistence.open('postgres://localhost/test', { connection: second.client });
    assert.deepEqual(await store.load(), updated);
    second.queries.length = 0;
    await store.save(updated, updated);
    assert.equal(second.queries.some(text => text.startsWith('INSERT INTO') || text.startsWith('DELETE FROM')), false);
    const revoked = structuredClone(updated);
    revoked.accounts[0].agents![approved.agentId!].revokedAt = '2026-10-08T00:05:00Z';
    await store.save(revoked, updated);
    const pruned = structuredClone(revoked); delete pruned.agentAuthorizations;
    await store.save(pruned, revoked);
    assert.deepEqual(await store.load(), pruned, 'Pruning approval requests retains the revoked grant and its credential hash.');
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('pruning removes only expired approval requests and preserves existing account and run evidence', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    const data = evidence();
    data.agentAuthorizations = [agentAuthorization('expired'), agentAuthorization('retained-z', 'approved'), agentAuthorization('retained-a')];
    await store.save(data, empty());
    const next = structuredClone(data);
    next.agentAuthorizations!.shift();
    const newRequest = agentAuthorization('new-request');
    newRequest.userCodeHash = data.agentAuthorizations[0].userCodeHash;
    next.agentAuthorizations!.push(newRequest);
    fixture.queries.length = 0;
    await store.save(next, data);
    assert.deepEqual(await store.load(), next);
    assert.deepEqual(fixture.queries.filter(text => text.startsWith('DELETE FROM')), ['DELETE FROM "xentropy"."agent_authorizations" WHERE id = $1']);
    const cleared = structuredClone(next); delete cleared.agentAuthorizations;
    await store.save(cleared, next);
    assert.deepEqual(await store.load(), evidence());
    assert.equal((await fixture.client.query('SELECT count(*)::int AS count FROM xentropy.agent_authorizations')).rows[0].count, 0);
    store.assertHealthy();
  } finally { await store.close(); }
});

test('duplicate approval credential or user-code hashes roll back the complete ledger mutation', async () => {
  for (const field of ['credentialHash', 'userCodeHash'] as const) {
    const fixture = connection(new PGlite());
    const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
    try {
      const data = evidence(); data.agentAuthorizations = [agentAuthorization('original')];
      await store.save(data, empty());
      const next = structuredClone(data), duplicate = agentAuthorization('conflict');
      duplicate[field] = next.agentAuthorizations![0][field];
      next.agentAuthorizations!.push(duplicate);
      next.accounts[0].name = 'must-roll-back';
      await assert.rejects(store.save(next, data), /PostgreSQL persistence failed/);
      const account = await fixture.client.query('SELECT name FROM xentropy.accounts');
      const authorizations = await fixture.client.query('SELECT data FROM xentropy.agent_authorizations');
      assert.equal(account.rows[0].name, 'first-team');
      assert.deepEqual(authorizations.rows.map(row => JSON.parse(row.data)), data.agentAuthorizations);
      assert.throws(() => store.assertHealthy(), /ownership was lost/);
    } finally { await store.close(); }
  }
});

test('adding approval persistence preserves existing ledgers without inventing an optional collection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-postgres-upgrade-'));
  const first = connection(new PGlite(directory));
  let store = await PostgresPersistence.open('postgres://localhost/test', { connection: first.client });
  try {
    const original = evidence(); await store.save(original, empty());
    await first.client.query('DROP TABLE xentropy.agent_authorizations');
    await store.close();
    const second = connection(new PGlite(directory));
    store = await PostgresPersistence.open('postgres://localhost/test', { connection: second.client });
    assert.deepEqual(await store.load(), original);
    assert.equal(Object.hasOwn(await store.load(), 'agentAuthorizations'), false);
    await store.save({ ...original, agentAuthorizations: [] }, original);
    assert.deepEqual(await store.load(), original);
  } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('file import refuses an otherwise empty database with an existing approval request', async () => {
  const fixture = connection(new PGlite());
  const store = await PostgresPersistence.open('postgres://localhost/test', { connection: fixture.client });
  try {
    const retained: ServiceData = { ...empty(), agentAuthorizations: [agentAuthorization('pending')] };
    await store.save(retained, empty());
    await assert.rejects(store.importEmpty(evidence()), /empty database ledger/);
    assert.deepEqual(await store.load(), retained); store.assertHealthy();
  } finally { await store.close(); }
});
