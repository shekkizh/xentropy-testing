/** Bounded, operator-authorized smoke: one native run, optionally one preparation
 * and one run of its result. Requires sandbox credentials; never prints them. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHostedServiceWorkspace, type HostedServiceWorkspaceResult } from '../src/hosting/service-workspace.js';
import { servicePreparationConfiguration } from '../src/service/config.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const client = `import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
// Existing native client: preparation must leave this file byte-for-byte unchanged.
const child = spawn(process.execPath, ['server.mjs'], {stdio:['ignore','pipe','inherit']});
let output = '';
const origin = await new Promise((resolve,reject) => {
  const timer = setTimeout(() => reject(new Error('Service startup timed out')), 5000);
  child.on('error', reject); child.on('exit', () => reject(new Error('Service exited during startup')));
  child.stdout.on('data', data => { output += data.toString(); const port = /PORT=(\\d+)/.exec(output); if (port) { clearTimeout(timer); resolve('http://127.0.0.1:' + port[1]); } });
});
try {
 const rest = await fetch(origin + '/resource/item-1?version=2', {method:'PUT',headers:{'content-type':'text/plain','x-native-request':'preserved'},body:'<xml>hello</xml>',signal:AbortSignal.timeout(5000)});
 assert.equal(rest.status,201); assert.equal(rest.headers.get('x-native-response'),'preserved');
 assert.equal(await rest.text(),'PUT /resource/item-1?version=2 <xml>hello</xml>');
 const rpc = await fetch(origin + '/rpc', {method:'POST',headers:{'content-type':'application/cbor'},body:Buffer.from([0xa1,0x61,0x6e,0x18,41]),signal:AbortSignal.timeout(5000)});
 assert.equal(rpc.status,200); assert.equal(rpc.headers.get('content-type'),'application/cbor');
 assert.deepEqual(Buffer.from(await rpc.arrayBuffer()),Buffer.from([0xa1,0x61,0x6e,0x18,42]));
 console.log('PASS: native PUT method, query, headers and XML text; unchanged RPC CBOR client bytes.');
} finally { child.kill('SIGTERM'); await new Promise(resolve => child.once('close',resolve)); }
`;
const server = `import {createServer} from 'node:http';
const server=createServer(async(req,res)=>{
 const parts=[];for await(const part of req)parts.push(part);const body=Buffer.concat(parts);
 if(req.method==='POST'&&req.url==='/rpc'){
  if(req.headers['content-type']!=='application/cbor'||!body.equals(Buffer.from([0xa1,0x61,0x6e,0x18,41]))){res.writeHead(400);res.end();return;}
  res.writeHead(200,{'content-type':'application/cbor'});res.end(Buffer.from([0xa1,0x61,0x6e,0x18,42]));return;
 }
 res.writeHead(201,{'content-type':'text/plain','x-native-response':req.headers['x-native-request']??''});res.end(req.method+' '+req.url+' '+body.toString());
});
server.listen(0,'127.0.0.1',()=>console.log('PORT='+server.address().port));
`;
const specification = `Implement a tiny Node.js service using only Node standard libraries. The existing client.mjs must stay byte-for-byte unchanged. It spawns node server.mjs; create that file. Listen on 127.0.0.1 port 0 and print PORT=<actual port>. For PUT /resource/item-1?version=2, reply status 201, text/plain, x-native-response copied from x-native-request, and body exactly METHOD + space + original URL including query + space + request text. For POST /rpc with application/cbor, the CBOR request bytes a1 61 6e 18 29 encode {n:41}; return application/cbor bytes a1 61 6e 18 2a encoding {n:42}. Preserve the CBOR bytes/protocol; no JSON wrapper. Create run.sh that runs node client.mjs and exits with its actual status. Run it to verify. Do not install dependencies or change client.mjs.`;
const base = (): ServiceWorkspaceSpec => ({ name: 'Hosted native service smoke', instructions: specification, command: ['sh', 'run.sh'], files: [
  { path: 'SPEC.md', content: specification }, { path: 'client.mjs', content: client }
] });

function publicResult(operation: string, result: HostedServiceWorkspaceResult, durationMs: number) {
  return { operation, state: result.record.state, output: result.record.output, error: result.record.error ?? null,
    durationMs, cleanup: result.hosting.cleanup, isolation: result.hosting.isolation };
}
export async function runHostedServiceLive(environment: NodeJS.ProcessEnv = process.env) {
  const records: ReturnType<typeof publicResult>[] = [];
  const report: { startedAt: string; finishedAt?: string; model?: string; records: typeof records; passed: boolean; errorCode?: string } = { startedAt: new Date().toISOString(), records, passed: false };
  const path = environment.XENTROPY_HOSTED_LIVE_OUTPUT ?? join(repository, 'artifacts', 'service-hosted-live.json');
  const prepare = environment.XENTROPY_HOSTED_LIVE_PREPARE === '1';
  const required = ['VERCEL_TOKEN', 'VERCEL_TEAM_ID', 'VERCEL_PROJECT_ID'] as const;
  let stage = 'configuration';
  try {
    if (required.some(key => !environment[key]?.trim())) throw new Error('missing_sandbox_credentials');
    const configuration = servicePreparationConfiguration(environment);
    const model = configuration.allowedModels[0];
    const key = configuration.preparationProvider === 'eve' ? configuration.gatewayApiKey : environment.CODEX_API_KEY?.trim() || environment.OPENAI_API_KEY?.trim();
    if (prepare && (!model || !key || environment.XENTROPY_SERVICE_TRUSTED_PREPARATION !== '1')) throw new Error('missing_trusted_preparation_configuration');
    if (prepare) report.model = model;
    const options = { enabled: true, ...configuration, apiKey: configuration.preparationProvider === 'codex' ? key : undefined, eveTraceDirectory: environment.XENTROPY_EVE_TRACE_DIRECTORY, trustedPreparation: prepare, artifactDirectory: join(repository, 'dist-service-workspace'), timeoutMs: 240000,
      sandboxCredentials: { token: environment.VERCEL_TOKEN!, teamId: environment.VERCEL_TEAM_ID!, projectId: environment.VERCEL_PROJECT_ID! } };
    const execute = async (label: string, operation: 'prepare' | 'run', spec: ServiceWorkspaceSpec) => {
      stage = label;
      const started = Date.now();
      const result = await runHostedServiceWorkspace({ operation, spec, ...(operation === 'prepare' ? { model } : {}) }, options);
      const evidence = publicResult(label, result, Date.now() - started);
      records.push(evidence);
      console.log(JSON.stringify(evidence));
      if (result.record.state !== (operation === 'prepare' ? 'ready' : 'passed')) throw new Error('workspace_operation_failed');
      if (result.hosting.cleanup !== 'stopped') throw new Error('sandbox_cleanup_unconfirmed');
      return result;
    };
    const supplied = base();
    supplied.files.push({ path: 'server.mjs', content: server }, { path: 'run.sh', content: '#!/bin/sh\nset -eu\nexec node client.mjs\n', executable: true });
    // A bounded corrective retry may reuse already-recorded native-run evidence.
    if (!prepare || environment.XENTROPY_HOSTED_LIVE_SKIP_SUPPLIED !== '1') await execute('supplied-native-workflow', 'run', supplied);
    if (prepare) {
      const prepared = await execute('prepare-from-markdown', 'prepare', base());
      const exportedClient = prepared.spec.files.find(file => file.path === 'client.mjs');
      if (!exportedClient || !Buffer.from(exportedClient.content, exportedClient.encoding === 'base64' ? 'base64' : 'utf8').equals(Buffer.from(client))) throw new Error('native_client_was_changed');
      await execute('generated-native-workflow', 'run', prepared.spec);
    }
    report.passed = true;
  } catch (error) {
    // Provider SDK errors may carry sensitive request details. Publish only a
    // known adapter code or one of this script's fixed local failure labels.
    const local = error instanceof Error ? error.message : '';
    const known = ['missing_sandbox_credentials', 'missing_trusted_preparation_configuration', 'workspace_operation_failed', 'sandbox_cleanup_unconfirmed', 'native_client_was_changed'];
    report.errorCode = known.includes(local) ? local : typeof (error as { code?: unknown })?.code === 'string' && /^[a-z_]{1,80}$/.test((error as { code: string }).code) ? (error as { code: string }).code : `${stage}_failed`;
    console.error(JSON.stringify({ stage, errorCode: report.errorCode, passed: false }));
  } finally {
    report.finishedAt = new Date().toISOString();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(report, null, 2), { mode: 0o600 });
  }
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runHostedServiceLive().then(report => { if (!report.passed) process.exitCode = 1; }, () => { console.error('Hosted smoke could not write its sanitized evidence.'); process.exitCode = 1; });
}
