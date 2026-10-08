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
export const PLATFORM_DOGFOOD_SUCCESS = 'PASS: hosted API authentication, tenancy, file bytes, retired routes, native binary regression detection, and replay credit accounting.';
export const platformClient = String.raw`import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {createService} from './src/service/server.ts';
import {ServiceStore} from './src/service/store.ts';
import {ServiceWorkspaceManager} from './src/platform/service-workspaces.ts';

// This client runs INSIDE the real outer Vercel sandbox. Its nested executor is
// an internal materialized-runtime test adapter, not a second hosted VM or a
// customer-facing local API. Only the outer control plane has provider access.
for (const key of ['VERCEL_TOKEN','VERCEL_OIDC_TOKEN','OPENAI_API_KEY','CODEX_API_KEY','AI_GATEWAY_API_KEY','CLERK_SECRET_KEY','XENTROPY_SERVICE_TOKEN']) {
 assert.equal(process.env[key],undefined,'Provider credentials must not reach the guest: '+key);
}
const directory=await mkdtemp(join(tmpdir(),'xentropy-hosted-api-dogfood-'));
let app;
let executions=0;
try {
 const store=await ServiceStore.open(join(directory,'ledger'));
 let alice,bob;
 try {alice=await store.createAccount('dogfood-alice','free');bob=await store.createAccount('dogfood-bob','free');}
 finally {await store.close();}
 app=await createService({directory:join(directory,'ledger'),allowedModels:[],runCreditMicroUsd:50000,
  workspaces:{enabled:true,trustedPreparation:false,artifactDirectory:'unused-internal-adapter'},
  workspaceExecutor:async(request,options)=>{
   assert.equal(request.operation,'run');
   assert.equal(options.sandboxCredentials,undefined);
   assert.equal(options.apiKey,undefined);
   assert.equal(options.gatewayApiKey,undefined);
   request.signal.throwIfAborted();
   executions++;
   const root=await mkdtemp(join(directory,'materialized-runtime-'));
   const manager=new ServiceWorkspaceManager(root,{timeoutMs:5000});
   let record;
   const abort=()=>{if(record)void manager.cancel(record.id).catch(()=>{});};
   try {
    await manager.init();record=await manager.create(request.spec);
    request.signal.addEventListener('abort',abort,{once:true});
    request.signal.throwIfAborted();
    await manager.start(record.id);
    do {await delay(10);record=await manager.get(record.id);} while(record.state==='running');
    request.signal.throwIfAborted();
    const spec=await manager.export(record.id);
    // This envelope satisfies the injected executor contract. The name makes
    // clear that its cleanup evidence describes this internal adapter only.
    return {record,spec,hosting:{provider:'vercel-sandbox',sandboxName:'internal-materialized-runtime-adapter',
     isolation:'per-workspace-microvm',persistent:false,cleanup:'stopped'}};
   } finally {request.signal.removeEventListener('abort',abort);await manager.close();await rm(root,{recursive:true,force:true});}
  }
 });
 const request=(url,{body,key,token=alice.token,method=body===undefined?'GET':'POST'}={})=>app.inject({
  method,url,headers:{...(token?{authorization:'Bearer '+token}:{}),...(key?{'idempotency-key':key}:{})},
  ...(body===undefined?{}:{payload:body})
 });
 const checked=async(response,status)=>{assert.equal(response.statusCode,status,response.body);return response.json();};
 const bytes=Buffer.from([161,97,120,1]);
 const consumer="import {readFile} from 'node:fs/promises'; import assert from 'node:assert/strict'; assert.deepEqual([...await readFile('request.cbor')],[161,97,120,1]); console.log('PASS: original native binary client');";
 const spec={name:'Hosted own-platform native client',instructions:'Run the original client against its binary fixture.',command:['sh','run.sh'],files:[
  {path:'consumer.mjs',content:consumer},
  {path:'request.cbor',content:bytes.toString('base64'),encoding:'base64'},
  {path:'run.sh',content:'#!/bin/sh\nset -eu\nexec node consumer.mjs\n',executable:true}
 ]};
 assert.equal((await request('/v1/workspaces',{token:null})).statusCode,401);
 assert.equal((await request('/v1/workspaces',{body:spec,token:null})).statusCode,401);
 const created=await checked(await request('/v1/workspaces',{body:spec}),201);
 const route='/v1/workspaces/'+created.id;
 for(const suffix of ['','/files']) {
  assert.equal((await request(route+suffix,{token:null})).statusCode,401);
  assert.equal((await request(route+suffix,{token:bob.token})).statusCode,404);
 }
 assert.equal((await request(route+'/run',{body:{},key:'unauthorized-run',token:null})).statusCode,401);
 assert.equal((await request(route+'/run',{body:{},key:'other-tenant-run',token:bob.token})).statusCode,404);
 assert.deepEqual(await checked(await request('/v1/workspaces',{token:bob.token}),200),[]);
 const before=await checked(await request('/v1/subscription'),200);
 assert.equal(before.admittedCalls,0);assert.equal(before.credits.usedMicroUsd,0);
 const inspect=async(path,expected)=>{
  const view=await checked(await request(path+'/files'),200);
  assert.deepEqual(Object.keys(view),['files']);assert.equal(view.files.length,expected.length);
  for(const original of expected) {
   const stored=view.files.find(file=>file.path===original.path);assert.ok(stored);
   assert.deepEqual(Buffer.from(stored.content,stored.encoding==='base64'?'base64':'utf8'),Buffer.from(original.content,original.encoding==='base64'?'base64':'utf8'));
   assert.equal(stored.executable,original.executable===true);
  }
  return view;
 };
 await inspect(route,spec.files);
 for(const path of ['/api/bootstrap','/api/agents','/api/register','/api/agents/register','/api/service-workspaces',route+'/export']) {
  assert.equal((await request(path)).statusCode,404,path);
  assert.equal((await request(path,{body:{},key:'retired-endpoint'})).statusCode,404,path);
 }
 assert.equal(executions,0);
 const run=async(path,key)=>checked(await request(path+'/run',{body:{},key}),200);
 const passed=await run(route,'native-binary-pass');
 assert.equal(passed.record.state,'passed',JSON.stringify(passed.record));
 assert.match(passed.record.output,/original native binary client/);
 assert.equal(passed.replayed,false);assert.equal(passed.charge.amountMicroUsd,50000);
 assert.equal(passed.hosting.sandboxName,'internal-materialized-runtime-adapter');
 await inspect(route,spec.files);
 const broken={...spec,name:'Deliberate binary fixture regression',files:spec.files.map(file=>file.path==='request.cbor'?{...file,content:Buffer.from([161,97,120,2]).toString('base64')}:file)};
 const regression=await checked(await request('/v1/workspaces',{body:broken}),201);
 const brokenRoute='/v1/workspaces/'+regression.id;
 const failed=await run(brokenRoute,'native-binary-failure');
 assert.equal(failed.record.state,'failed',JSON.stringify(failed.record));
 assert.match(failed.record.error,/code 1/);assert.match(failed.record.output,/AssertionError/);
 assert.equal(failed.charge.amountMicroUsd,50000);
 await inspect(brokenRoute,broken.files);
 for(const [path,key,original] of [[route,'native-binary-pass',passed],[brokenRoute,'native-binary-failure',failed]]) {
  const replay=await run(path,key);assert.equal(replay.replayed,true);assert.equal(replay.callId,original.callId);
  assert.deepEqual(replay.charge,original.charge);assert.deepEqual(replay.record,original.record);assert.deepEqual(replay.spec,original.spec);
 }
 assert.equal(executions,2);
 const subscription=await checked(await request('/v1/subscription'),200);
 assert.equal(subscription.admittedCalls,2);assert.equal(subscription.credits.usedMicroUsd,100000);
 const other=await checked(await request('/v1/subscription',{token:bob.token}),200);
 assert.equal(other.admittedCalls,0);assert.equal(other.credits.usedMicroUsd,0);
 const usage=await checked(await request('/v1/usage'),200);assert.equal(usage.records.length,2);
 assert.deepEqual((await checked(await request('/v1/usage',{token:bob.token}),200)).records,[]);
 for(const record of usage.records) {assert.equal(record.cleanup,'stopped');assert.equal(record.charge.amountMicroUsd,50000);}
 console.log(JSON.stringify({executionAdapter:'internal-materialized-runtime',executions,usedCreditMicroUsd:subscription.credits.usedMicroUsd}));
 console.log('${PLATFORM_DOGFOOD_SUCCESS}');
} finally {await app?.close();await rm(directory,{recursive:true,force:true});}
`;

export async function platformDogfoodSpec(): Promise<ServiceWorkspaceSpec> {
  // This list deliberately excludes .env, credentials, private data and .git.
  const paths = ['package.json', 'package-lock.json',
    'src/service/server.ts', 'src/service/store.ts', 'src/service/auth.ts', 'src/service/agent-auth.ts', 'src/service/plans.ts', 'src/service/history.ts', 'src/service/postgres-store.ts',
    'src/hosting/service-workspace.ts', 'src/hosting/eve-workspace.ts', 'src/hosting/errors.ts', 'src/eve/prepare.ts',
    'src/platform/storage.ts', 'src/platform/service-workspaces.ts', 'src/platform/service-agent.ts'];
  return { name: 'Xentropy own-platform dogfood', instructions: 'Run the hosted control-plane API with the internal materialized-runtime test adapter inside this sandbox. Preserve the native client assertions and source. Detect the injected binary-fixture regression and verify account isolation, file inspection, and replay credit accounting.',
    command: ['sh', 'run.sh'], files: [...await Promise.all(paths.map(async path => ({ path, content: await readFile(join(repository, path), 'utf8') }))),
      { path: 'dogfood-client.mjs', content: platformClient },
      { path: 'run.sh', content: '#!/bin/sh\nset -eu\nnpm ci --ignore-scripts --no-audit --no-fund --cache /tmp/xentropy-dogfood-npm\nexec node --import tsx dogfood-client.mjs\n', executable: true }] };
}

export async function runPlatformDogfood(environment: NodeJS.ProcessEnv = process.env) {
  const started = Date.now();
  const report: Record<string, unknown> = { startedAt: new Date().toISOString(), passed: false, workload: 'own-platform-native-client', modelInference: false, nestedExecutor: 'internal-materialized-runtime-adapter' };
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
    report.clientAssertionsVerified = typeof result.record.output === 'string' && result.record.output.includes(PLATFORM_DOGFOOD_SUCCESS);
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
