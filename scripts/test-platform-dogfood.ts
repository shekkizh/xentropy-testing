/** One native workspace run through the actual credit-backed control plane.
 * The guest receives an allowlisted source package and no provider credentials. */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createService } from '../src/service/server.js';
import { ServiceStore } from '../src/service/store.js';
import { serviceSandboxAuthentication } from '../src/service/config.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
export const platformClient = `import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPlatform} from './src/platform/server.ts';
const directory=await mkdtemp(join(tmpdir(),'xentropy-own-platform-'));
const port=49183;
const app=await createPlatform({directory,port});
try {
 const origin=await app.listen({host:'127.0.0.1',port});
 const request=async(path,init={})=>fetch(origin+path,{...init,signal:AbortSignal.timeout(10000)});
 assert.equal((await request('/api/service-workspaces')).status,401);
 const page=await request('/services'); assert.equal(page.status,200);
 const cookie=page.headers.get('set-cookie').split(';')[0];
 const bootstrap=await (await request('/api/bootstrap',{headers:{cookie}})).json();
 const headers={cookie,'x-xentropy-csrf':bootstrap.csrf,'content-type':'application/json'};
 const client=join(directory,'consumer.mjs');
 await writeFile(client,"import {readFile} from 'node:fs/promises'; import assert from 'node:assert/strict'; assert.deepEqual([...await readFile('request.cbor')],[161,97,120,1]); console.log('PASS: original native binary client');");
 await writeFile(join(directory,'request.cbor'),Buffer.from([161,97,120,1]));
 const spec={name:'Own platform native client',instructions:'Run the original client against its binary fixture.',directory,paths:[client],command:[process.execPath,'consumer.mjs']};
 const denied=await request('/api/service-workspaces',{method:'POST',headers:{cookie,'content-type':'application/json'},body:JSON.stringify(spec)});
 assert.equal(denied.status,403);
 const created=await request('/api/service-workspaces',{method:'POST',headers,body:JSON.stringify(spec)});
 assert.equal(created.status,201); const workspace=await created.json();
 const route='/api/service-workspaces/'+workspace.id;
 assert.equal((await request(route+'/run',{method:'POST',headers:{...headers,origin:'https://unrelated.example'},body:'{}'})).status,403);
 const run=async()=>{
  const started=await request(route+'/run',{method:'POST',headers,body:'{}'}); assert.equal(started.status,202);
  let result=await started.json(); const deadline=Date.now()+15000;
  while(result.state==='running'&&Date.now()<deadline){await new Promise(resolve=>setTimeout(resolve,40));result=await(await request(route,{headers:{cookie}})).json();}
  return result;
 };
 const passed=await run(); assert.equal(passed.state,'passed',JSON.stringify(passed)); assert.match(passed.output,/original native binary client/);
 await writeFile(join(directory,'request.cbor'),Buffer.from([161,97,120,2]));
 const failed=await run(); assert.equal(failed.state,'failed',JSON.stringify(failed)); assert.match(failed.error,/code 1/);
 console.log('PASS: Xentropy native API authorization, existing file references, binary client, and detection of an injected command regression.');
} finally {await app.close();await rm(directory,{recursive:true,force:true});}
`;

export async function platformDogfoodSpec(): Promise<ServiceWorkspaceSpec> {
  // This list deliberately excludes .env, credentials, private data and .git.
  const paths = ['package.json', 'package-lock.json', 'src/platform/server.ts', 'src/platform/agents.ts',
    'src/platform/storage.ts', 'src/platform/service-workspaces.ts', 'src/platform/service-agent.ts',
    'src/platform/service-routes.ts', 'web/services.html'];
  return { name: 'Xentropy own-platform dogfood', instructions: 'Run the existing Xentropy platform and its native client. Preserve the client assertions and source. Detect the injected binary-fixture regression.',
    command: ['sh', 'run.sh'], files: [...await Promise.all(paths.map(async path => ({ path, content: await readFile(join(repository, path), 'utf8') }))),
      { path: 'dogfood-client.mjs', content: platformClient },
      { path: 'run.sh', content: '#!/bin/sh\nset -eu\nnpm ci --ignore-scripts --no-audit --no-fund --cache /tmp/xentropy-dogfood-npm\nexec node --import tsx dogfood-client.mjs\n', executable: true }] };
}

export async function runPlatformDogfood(environment: NodeJS.ProcessEnv = process.env) {
  const started = Date.now();
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), passed: false, workload: 'own-platform-native-client', modelInference: false };
  const output = environment.XENTROPY_PLATFORM_DOGFOOD_OUTPUT ?? join(repository, 'artifacts/platform-dogfood.json');
  let app: Awaited<ReturnType<typeof createService>> | undefined;
  let directory: string | undefined;
  let request: ((path: string, body?: unknown, key?: string, timeoutMs?: number) => Promise<Response>) | undefined;
  const fail = (code: string) => { report.passed = false; report.errorCode ??= code; };
  const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const chargeEvidence = (value: unknown) => {
    const charge = object(value);
    return Number.isSafeInteger(charge.amountMicroUsd) && (charge.amountMicroUsd as number) > 0
      && typeof charge.rateVersion === 'string' && /^[a-f0-9]{64}$/.test(charge.rateVersion)
      && typeof charge.period === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(charge.period)
      ? { amountMicroUsd: charge.amountMicroUsd, rateVersion: charge.rateVersion, period: charge.period } : null;
  };
  const operationEvidence = (value: unknown) => {
    const record = object(value);
    // Never copy provider errors, response headers, output or uploaded source into CI artifacts.
    const evidence: Record<string, unknown> = { charge: chargeEvidence(record.charge) };
    if (['running', 'completed', 'failed', 'indeterminate'].includes(String(record.state))) evidence.state = record.state;
    evidence.cleanup = ['stopped', 'unconfirmed'].includes(String(record.cleanup)) ? record.cleanup : null;
    if (typeof record.sandboxName === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(record.sandboxName)) evidence.sandboxName = record.sandboxName;
    if (typeof record.errorCode === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(record.errorCode)) evidence.errorCode = record.errorCode;
    if (Number.isSafeInteger(record.durationMs) && (record.durationMs as number) >= 0) evidence.durationMs = record.durationMs;
    return evidence;
  };
  try {
    let authentication: ReturnType<typeof serviceSandboxAuthentication>;
    try { authentication = serviceSandboxAuthentication(environment); } catch { throw new Error('missing_sandbox_credentials'); }
    const { sandboxCredentials, sandboxAvailable } = authentication;
    if (!sandboxAvailable) throw new Error('missing_sandbox_credentials');
    directory = await mkdtemp(join(tmpdir(), 'xentropy-dogfood-control-'));
    const store = await ServiceStore.open(directory);
    const account = await store.createAccount('own-platform-dogfood', 'free'); await store.close();
    app = await createService({ directory, allowedModels: [], runCreditMicroUsd: 100000,
      workspaces: { enabled: true, trustedPreparation: false, artifactDirectory: join(repository, 'dist-service-workspace'), sandboxCredentials } });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = { authorization: 'Bearer ' + account.token, 'content-type': 'application/json' };
    request = (path: string, body?: unknown, key?: string, timeoutMs = 285000) => fetch(origin + path, {
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { ...headers, ...(key ? { 'idempotency-key': key } : {}) }, signal: AbortSignal.timeout(timeoutMs) });
    const created = await request('/v1/workspaces', await platformDogfoodSpec());
    assert.equal(created.status, 201); const workspace = await created.json() as { id: string };
    const path = '/v1/workspaces/' + workspace.id + '/run';
    const first = await request(path, {}, 'own-platform-run-001');
    assert.equal(first.status, 200); const result = await first.json() as any;
    report.state = ['passed', 'failed', 'cancelled'].includes(result.record.state) ? result.record.state : null;
    report.clientAssertionsVerified = typeof result.record.output === 'string' && result.record.output.includes('PASS: Xentropy native API authorization, existing file references, binary client, and detection of an injected command regression.');
    report.cleanup = ['stopped', 'unconfirmed'].includes(result.hosting.cleanup) ? result.hosting.cleanup : null;
    report.charge = chargeEvidence(result.charge);
    assert.equal(result.record.state, 'passed'); assert.equal(result.hosting.cleanup, 'stopped');
    assert.equal(report.clientAssertionsVerified, true);
    assert.ok(report.charge);
    const replay = await request(path, {}, 'own-platform-run-001'); assert.equal(replay.status, 200);
    const replayed = await replay.json() as any;
    assert.equal(replayed.replayed, true); assert.equal(replayed.callId, result.callId);
    const subscription = await (await request('/v1/subscription')).json() as any;
    assert.equal(subscription.credits.usedMicroUsd, 100000);
    report.replayVerified = true; report.usedCreditMicroUsd = subscription.credits.usedMicroUsd;
    report.creditTariffNote = '$0.10 internal test tariff; not a supplier invoice or public production rate.';
    report.passed = true;
  } catch (error) {
    const known = ['missing_sandbox_credentials'];
    report.errorCode = error instanceof Error && known.includes(error.message) ? error.message : 'platform_dogfood_failed';
  } finally {
    // Read the durable admission/cleanup evidence while the temporary service is still alive,
    // including when the operation returned a failure without a workspace envelope.
    if (request) {
      try {
        const usage = await request('/v1/usage', undefined, undefined, 10000); assert.equal(usage.status, 200);
        const records = object(await usage.json()).records;
        assert.ok(Array.isArray(records));
        if (records.length) report.operationEvidence = operationEvidence(records[0]);
        if (report.passed) {
          assert.equal(records.length, 1);
          const evidence = object(report.operationEvidence);
          assert.equal(evidence.state, 'completed'); assert.equal(evidence.cleanup, 'stopped');
          assert.equal(object(evidence.charge).amountMicroUsd, 100000);
        }
      } catch { fail('usage_evidence_unavailable'); }
    }
    try { await app?.close(); } catch { fail('control_plane_cleanup_failed'); }
    if (directory) {
      try { await rm(directory, { recursive: true, force: true }); } catch { fail('temporary_directory_cleanup_failed'); }
    }
    report.finishedAt = new Date().toISOString();
    report.durationMs = Date.now() - started;
    try {
      await mkdir(dirname(output), { recursive: true });
      await writeFile(output, JSON.stringify(report, null, 2), { mode: 0o600 });
    } catch { fail('evidence_write_failed'); }
  }
  console.log(JSON.stringify(report));
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runPlatformDogfood().then(report => { if (!report.passed) process.exitCode = 1; }, () => { console.error('Could not retain dogfood evidence.'); process.exitCode = 1; });
}
