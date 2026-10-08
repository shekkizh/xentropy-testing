/** Opt-in real database verification. Synthetic records live in one freshly
 * named schema, which is removed afterwards; no production records are touched. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { ServiceStore } from '../src/service/store.js';
import { serviceDatabaseConfiguration } from '../src/service/config.js';
import { databaseConnectionConfig } from '../src/service/postgres-store.js';
import { createService, type ServiceOptions } from '../src/service/server.js';
import { ServiceWorkspaceManager } from '../src/platform/service-workspaces.js';

const databaseUrl = serviceDatabaseConfiguration();
if (!databaseUrl) throw new Error('Configure DATABASE_URL to run the opt-in Neon verification.');
const schema = `xentropy_verify_${randomUUID().replaceAll('-', '')}`;
const directory = await mkdtemp(join(tmpdir(), 'xentropy-neon-history-'));
let app: Awaited<ReturnType<typeof createService>> | undefined;
let executions = 0;
let ownsSchema = false;
const checks: string[] = [];
try {
  const store = await ServiceStore.open(directory, { databaseUrl, schema });
  ownsSchema = true;
  let first, other;
  try { first = await store.createAccount('neon-verification-one', 'free'); other = await store.createAccount('neon-verification-two', 'free'); }
  finally { await store.close(); }
  const options: ServiceOptions = { directory, databaseUrl, databaseSchema: schema, runCreditMicroUsd: 50_000,
    workspaces: { enabled: true, artifactDirectory: 'unused-native-test-adapter' },
    workspaceExecutor: async request => {
      executions++;
      const root = await mkdtemp(join(directory, 'native-command-'));
      const manager = new ServiceWorkspaceManager(root, { timeoutMs: 5000 });
      try {
        await manager.init(); let record = await manager.create(request.spec); await manager.start(record.id);
        do { await delay(10); record = await manager.get(record.id); } while (record.state === 'running');
        return { record, spec: await manager.export(record.id), hosting: { provider: 'vercel-sandbox', sandboxName: 'internal-native-command-fixture', isolation: 'per-workspace-microvm', persistent: false, cleanup: 'stopped' } };
      } finally { await manager.close(); await rm(root, { recursive: true, force: true }); }
    } };
  app = await createService(options);
  await assert.rejects(createService(options), /owned by another control plane/); checks.push('exclusive-control-plane-owner');
  const headers = { authorization: `Bearer ${first.token}` }, foreign = { authorization: `Bearer ${other.token}` };
  const get = (url: string, auth = headers) => app!.inject({ url, headers: auth });
  const create = async (failure: boolean) => {
    const response = await app!.inject({ method: 'POST', url: '/v1/workspaces', headers, payload: {
      name: failure ? 'Expected failing native test' : 'Passing native test', instructions: 'Verify durable native evidence.',
      files: [{ path: 'request.cbor', content: 'AP+A', encoding: 'base64' }],
      command: [process.execPath, '-e', `console.log('native check'); console.error('dependency warning'); process.exitCode=${failure ? 1 : 0}`],
    } });
    assert.equal(response.statusCode, 201); return response.json();
  };
  const pass = await create(false), fail = await create(true);
  const run = (id: string, key: string) => app!.inject({ method: 'POST', url: `/v1/workspaces/${id}/run`, headers: { ...headers, 'idempotency-key': key }, payload: {} });
  const passed = await run(pass.id, 'neon-native-pass'), failed = await run(fail.id, 'neon-native-failure');
  assert.equal(passed.statusCode, 200); assert.equal(failed.statusCode, 200);
  const callId = passed.json().callId;
  const detail = (await get(`/v1/runs/${callId}`)).json();
  assert.equal(detail.outcome, 'passed'); assert.ok(detail.logs.some((log: { stream: string }) => log.stream === 'stderr'));
  assert.equal(detail.inputSpec.files[0].content, 'AP+A'); assert.equal(detail.version.length, 64);
  assert.equal((await get(`/v1/runs/${callId}`, foreign)).statusCode, 404);
  assert.equal((await get('/v1/runs', foreign)).json().records.length, 0);
  const analytics = (await get('/v1/analytics?days=all')).json();
  assert.equal(analytics.totals.passed, 1); assert.equal(analytics.totals.failed, 1); assert.equal(analytics.totals.passRate, 50);
  const page = (await get('/v1/runs?limit=1')).json();
  assert.equal(page.records.length, 1); assert.equal((await get(`/v1/runs?before=${page.nextCursor}`)).json().records[0].id, callId);
  checks.push('account-isolation', 'actual-pass-failure-analytics', 'immutable-binary-input-and-stream-logs', 'history-pagination');
  const before = (await get('/v1/subscription')).json().credits.usedMicroUsd;
  assert.equal((await run(pass.id, 'neon-native-pass')).json().replayed, true);
  assert.equal(executions, 2); assert.equal((await get('/v1/subscription')).json().credits.usedMicroUsd, before);
  await app.close(); app = await createService(options);
  assert.deepEqual((await get(`/v1/runs/${callId}`)).json(), detail);
  assert.equal((await run(pass.id, 'neon-native-pass')).json().replayed, true); assert.equal(executions, 2);
  checks.push('restart-persistence', 'replay-without-extra-execution-or-credits');
  await app.close(); app = undefined;
  const recover = await ServiceStore.open(directory, { databaseUrl, schema });
  try {
    await recover.update(data => {
      const original = data.calls[0];
      data.calls.push({ ...original, id: randomUUID(), key: 'neon-interrupted-request', state: 'running', workspaceResult: undefined,
        finishedAt: undefined, durationMs: undefined, events: [{ at: original.startedAt, type: 'admitted', message: 'Test interrupted admission.' }] });
    });
  } finally { await recover.close(); }
  app = await createService(options);
  assert.equal((await get('/v1/runs?limit=1')).json().records[0].outcome, 'indeterminate');
  checks.push('interrupted-admission-recovery');
  console.log(JSON.stringify({ passed: true, storage: 'neon-postgres', executor: 'internal-native-command-fixture', checks }));
} catch {
  console.error(JSON.stringify({ passed: false, error: 'Neon history verification failed. No database credentials or account data are included in this report.', checks }));
  process.exitCode = 1;
} finally {
  await app?.close();
  if (ownsSchema) {
    const cleanup = new pg.Client(databaseConnectionConfig(databaseUrl));
    try { await cleanup.connect(); await cleanup.query(`DROP SCHEMA "${schema}" CASCADE`); }
    catch { console.error('Could not remove the isolated Neon verification schema.'); process.exitCode = 1; }
    finally { await cleanup.end().catch(() => {}); }
  }
  await rm(directory, { recursive: true, force: true });
}
