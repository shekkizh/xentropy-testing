import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, cp, mkdir } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { CodexWorkspaceAgent } from '../src/platform/service-agent.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { runHostedServiceWorkspace, hostedServiceNetworkPolicy, type HostedServiceSandbox, type HostedServiceSandboxFactory, type HostedServiceWorkspaceOptions } from '../src/hosting/service-workspace.js';
import { HostedExecutionError } from '../src/hosting/errors.js';
import type { ServiceWorkspaceSpec } from '../src/platform/service-workspaces.js';

const artifactDirectory = fileURLToPath(new URL('../dist-service-workspace/', import.meta.url));
const secret = 'operator-openai-key-do-not-expose';
const options: HostedServiceWorkspaceOptions = { enabled: true, trustedPreparation: true, apiKey: secret, artifactDirectory };
const spec = (extra: Partial<ServiceWorkspaceSpec> = {}): ServiceWorkspaceSpec => ({ name: 'Native remote workflow', instructions: 'Use docs and real service code with native traffic.', files: [{ path: 'spec.md', content: 'Serve and test CBOR without JSON adaptation.' }], command: ['sh', 'run.sh'], ...extra });
const evidence = (request: any) => ({ spec: request.spec, record: { id: randomUUID(), name: request.spec.name, instructions: request.spec.instructions, command: request.spec.command,
  state: request.operation === 'prepare' ? 'ready' : 'passed', output: 'Native workflow completed.', startedAt: '2026-10-05T12:00:00Z', finishedAt: '2026-10-05T12:00:01Z' } });
function transport(overrides: Partial<HostedServiceSandbox> = {}, result?: (request: any) => unknown) {
  const calls: { method: string; params: any }[] = [];
  let payload: any;
  const implementation: HostedServiceSandbox = { name: 'generic-workspace-vm',
    mkDir: async path => { calls.push({ method: 'mkdir', params: path }); },
    writeFiles: async files => { calls.push({ method: 'write', params: files }); const request = files.find(file => file.path.endsWith('/request.json')); if (request) payload = JSON.parse(Buffer.from(request.content).toString()); },
    runCommand: async params => { calls.push({ method: 'command', params }); return { exitCode: 0 }; },
    update: async params => { calls.push({ method: 'update', params }); },
    readFileToBuffer: async () => Buffer.from(JSON.stringify(result ? result(payload) : evidence(payload))),
    stop: async params => { calls.push({ method: 'stop', params }); }, ...overrides };
  const create: HostedServiceSandboxFactory = async params => { calls.push({ method: 'create', params }); return implementation; };
  return { calls, create, implementation, get payload() { return payload; } };
}

test('hosted intake validates files, runtime, model, domains and limits before allocating a sandbox', async () => {
  const stub = transport();
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'prepare', model: 'test' }, { ...options, enabled: false }, stub.create), { code: 'hosting_disabled' });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'prepare', model: 'test' }, { ...options, trustedPreparation: undefined }, stub.create), { code: 'trusted_preparation_required' });
  assert.throws(() => hostedServiceNetworkPolicy('prepare', { apiKey: secret }), { code: 'trusted_preparation_required' });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'prepare', model: 10 as unknown as string }, options, stub.create), { code: 'invalid_model' });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'prepare', model: 'test' }, { ...options, apiKey: undefined }, stub.create), { code: 'hosting_disabled' });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, { ...options, timeoutMs: 240001 }, stub.create), { code: 'invalid_workspace_timeout' });
  for (const invalid of [spec({ files: [{ path: '../outside', content: '' }] }), spec({ files: [{ path: 'a', content: '' }, { path: 'a/b', content: '' }] }), spec({ files: [{ path: '.codex/config.toml', content: '' }] })]) {
    await assert.rejects(runHostedServiceWorkspace({ spec: invalid, operation: 'run' }, options, stub.create), { code: 'invalid_service_workspace' });
  }
  for (const domain of ['127.0.0.1', 'metadata.internal', '*.example.com', 'https://api.example.com', 'localhost']) await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, { ...options, approvedDomains: [domain] }, stub.create), { code: 'invalid_workspace_domain' });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, { ...options, artifactDirectory: '/missing-workspace-artifact' }, stub.create), { code: 'missing_service_workspace_artifact' });
  assert.equal(stub.calls.length, 0);
});

test('prepare brokers credentials outside the VM and returns safe generic artifacts without contracts', async () => {
  const source = spec({ files: [{ path: 'fixture.cbor', content: 'oWFuGCk=', encoding: 'base64' }, { path: 'run.sh', content: '#!/bin/sh\necho native\n', executable: true }] });
  const request = { spec: source, operation: 'prepare' as const, model: ' selected-model ' };
  const stub = transport();
  const credentials = { token: 'sandbox-api-token', teamId: 'team_123', projectId: 'prj_123' };
  const result = await runHostedServiceWorkspace(request, { ...options, sandboxCredentials: credentials, approvedDomains: ['api.example.com'] }, async params => {
    request.spec.instructions = 'Concurrent mutation';
    return stub.create(params);
  });
  assert.equal(result.record.state, 'ready');
  assert.equal(result.hosting.cleanup, 'stopped');
  assert.notEqual(result.spec.instructions, 'Concurrent mutation');
  assert.equal(stub.payload.model, 'selected-model');
  assert.equal(stub.payload.spec.files[0].encoding, 'base64');
  assert.equal(stub.payload.spec.files[1].executable, true);
  const created = stub.calls.find(call => call.method === 'create')!.params;
  assert.equal(created.persistent, false); assert.equal(created.timeout, 240000); assert.deepEqual(created.resources, { vcpus: 2 });
  assert.equal(created.ports, undefined); assert.equal(created.env, undefined);
  for (const key of Object.keys(credentials) as (keyof typeof credentials)[]) assert.equal(created[key], credentials[key]);
  const policy = stub.calls.find(call => call.method === 'update')!.params.networkPolicy;
  assert.equal(policy.allow['api.openai.com'][0].transform[0].headers.authorization, `Bearer ${secret}`);
  assert.equal(policy.allow['api.openai.com'][0].transform[0].headers.host, 'api.openai.com');
  assert.deepEqual(policy.allow['api.openai.com'][0].match.method, ['POST']);
  assert.equal(policy.allow['api.openai.com'].at(-1).response.statusCode, 403);
  assert.deepEqual(policy.allow['api.example.com'], []);
  assert.ok(policy.subnets.deny.includes('169.254.0.0/16'));
  assert.ok(policy.subnets.deny.every((cidr: string) => !cidr.includes(':')), 'The provider rejects IPv6 CIDRs during sandbox creation.');
  const commands = stub.calls.filter(call => call.method === 'command').map(call => call.params);
  assert.equal(commands.length, 3);
  assert.deepEqual({ cmd: commands[0].cmd, args: commands[0].args, cwd: commands[0].cwd }, { cmd: 'mkdir', args: ['-p', '/vercel/sandbox/service-workspace'], cwd: '/vercel' });
  assert.equal(commands[1].cmd, 'npm'); assert.ok(commands[1].args.includes('--ignore-scripts'));
  assert.ok(commands.every(command => command.env === undefined));
  const uploads = stub.calls.filter(call => call.method === 'write').flatMap(call => call.params);
  assert.ok(!uploads.some(file => Buffer.from(file.content).includes(Buffer.from(secret)) || Buffer.from(file.content).includes(Buffer.from(credentials.token))));
  assert.doesNotMatch(JSON.stringify(stub.payload), /inputSchema|outputSchema|responses/);
  assert.equal(stub.calls.at(-1)?.method, 'stop');
});

test('run has no model credential injection and preserves failed command evidence plus artifacts', async () => {
  const stub = transport({}, payload => ({ ...evidence(payload), record: { ...evidence(payload).record, state: 'failed', output: 'Native assertion failed.', error: 'Service command exited with code 7.' } }));
  const result = await runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, { ...options, apiKey: undefined, trustedPreparation: false }, stub.create);
  assert.equal(result.record.state, 'failed'); assert.match(result.record.error ?? '', /code 7/);
  assert.ok(result.spec.files.length);
  const commands = stub.calls.filter(call => call.method === 'command');
  assert.equal(commands.length, 2); assert.equal(commands[1].params.cmd, 'node');
  const policy = hostedServiceNetworkPolicy('run', options);
  assert.doesNotMatch(JSON.stringify(policy), /openai|authorization|transform/);
  assert.ok(!JSON.stringify(stub.calls).includes(secret));
});

test('all provider failure paths stop the VM, scrub errors, and report uncertain cleanup', async () => {
  for (const failure of ['install', 'policy', 'worker', 'result'] as const) {
    const stub = transport({
      runCommand: async params => { if (failure === 'install' && params.cmd === 'npm') return { exitCode: 1 }; if (failure === 'worker' && params.cmd === 'node') throw new Error(secret); return { exitCode: 0 }; },
      update: async () => { if (failure === 'policy') throw new Error(secret); },
      ...(failure === 'result' ? { readFileToBuffer: async () => Buffer.from('malformed JSON') } : {})
    });
    await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'prepare', model: 'test' }, options, stub.create), error => {
      assert.ok(error instanceof HostedExecutionError); assert.ok(!error.message.includes(secret)); assert.equal(error.sandboxName, 'generic-workspace-vm');
      assert.equal(error.hosting?.cleanup, 'stopped'); assert.equal(error.hosting?.sandboxName, 'generic-workspace-vm'); return true;
    });
    assert.equal(stub.calls.at(-1)?.method, 'stop');
    assert.ok(!stub.calls.at(-1)?.params.signal.aborted);
  }
  const stub = transport({ stop: async () => { throw new Error(secret); } });
  assert.equal((await runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, options, stub.create)).hosting.cleanup, 'unconfirmed');
  const failed = transport({ update: async () => { throw new Error(secret); }, stop: async () => { throw new Error(secret); } });
  await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, options, failed.create), error => {
    assert.ok(error instanceof HostedExecutionError); assert.equal(error.hosting?.cleanup, 'unconfirmed');
    assert.equal(error.hosting?.sandboxName, 'generic-workspace-vm'); assert.ok(!JSON.stringify(error).includes(secret)); return true;
  });
});

test('cancellation and deadline use an independent cleanup signal', async () => {
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const stub = transport({ runCommand: async params => {
      if (cancel) controller.abort();
      await new Promise((_resolve, reject) => { params.signal!.addEventListener('abort', () => reject(new Error(secret)), { once: true }); if (params.signal!.aborted) reject(new Error(secret)); });
      return { exitCode: 0 };
    } });
    const keepAlive = setTimeout(() => {}, 1000);
    try {
      await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run', signal: controller.signal }, { ...options, timeoutMs: 40 }, stub.create), { code: 'hosted_workspace_aborted', status: 504 });
      assert.equal(stub.calls.at(-1)?.method, 'stop'); assert.equal(stub.calls.at(-1)?.params.signal.aborted, false);
    } finally { clearTimeout(keepAlive); }
  }
});

test('invalid worker records and unsafe exported artifacts are rejected', async () => {
  for (const mutate of [
    (data: any) => { data.record.state = 'running'; },
    (data: any) => { data.record.command = ['other']; },
    (data: any) => { data.record.output = 'x'.repeat(65537); },
    (data: any) => { data.spec.files.push({ path: '../outside', content: '' }); }
  ]) {
    const stub = transport({}, request => { const data = evidence(request); mutate(data); return data; });
    await assert.rejects(runHostedServiceWorkspace({ spec: spec(), operation: 'run' }, options, stub.create), { code: 'invalid_workspace_result' });
    assert.equal(stub.calls.at(-1)?.method, 'stop');
  }
});

async function runWorker(workspace: ServiceWorkspaceSpec, operation: 'prepare' | 'run' = 'run', prepareModule?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-hosted-worker-test-'));
  try {
    await cp(artifactDirectory, directory, { recursive: true });
    if (prepareModule) await writeFile(join(directory, 'service-agent.js'), prepareModule);
    await writeFile(join(directory, 'request.json'), JSON.stringify({ spec: workspace, operation, model: 'test-model', deadline: Date.now() + 10000 }));
    const child = spawn(process.execPath, [join(directory, 'service-workspace-worker.mjs')], { cwd: directory, env: { PATH: process.env.PATH!, LANG: 'en_US.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); child.stdout.resume();
    const code = await new Promise<number | null>((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0, stderr);
    return JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('actual remote worker executes native PUT REST and CBOR RPC clients with binary and executable artifacts', async () => {
  const program = `
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
const server = createServer(async (request, response) => {
  const chunks = []; for await (const part of request) chunks.push(part); const input = Buffer.concat(chunks);
  if (request.url === '/rpc') { assert.equal(request.headers['content-type'], 'application/cbor'); assert.deepEqual(input, Buffer.from([0xa1,0x61,0x6e,0x18,41])); response.writeHead(200, {'content-type':'application/cbor'}); response.end(Buffer.from([0xa1,0x61,0x6e,0x18,42])); }
  else { response.writeHead(201, {'content-type':'text/plain'}); response.end(request.method + ' ' + request.url + ' ' + input.toString()); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
 const origin = 'http://127.0.0.1:' + server.address().port;
 const rest = await fetch(origin + '/resource/1?version=2', {method:'PUT', body:'<xml>native</xml>'});
 assert.equal(rest.status,201); assert.equal(await rest.text(),'PUT /resource/1?version=2 <xml>native</xml>');
 const rpc = await fetch(origin + '/rpc', {method:'POST', headers:{'content-type':'application/cbor'}, body:await readFile('request.cbor')});
 assert.equal(rpc.headers.get('content-type'),'application/cbor');
 const result = Buffer.from(await rpc.arrayBuffer()); assert.deepEqual(result,Buffer.from([0xa1,0x61,0x6e,0x18,42]));
 await writeFile('response.cbor',result); console.log('Native REST and RPC CBOR passed.');
} finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
`;
  const result = await runWorker(spec({ command: ['./run.sh'], files: [
    { path: 'run.sh', content: '#!/bin/sh\nexec node native.mjs\n', executable: true },
    { path: 'native.mjs', content: program }, { path: 'request.cbor', content: Buffer.from([0xa1, 0x61, 0x6e, 0x18, 41]).toString('base64'), encoding: 'base64' }
  ] }));
  assert.equal(result.record.state, 'passed', result.record.output);
  assert.match(result.record.output, /Native REST and RPC CBOR passed/);
  assert.equal(result.spec.files.find((file: any) => file.path === 'run.sh').executable, true);
  assert.deepEqual(Buffer.from(result.spec.files.find((file: any) => file.path === 'response.cbor').content, 'base64'), Buffer.from([0xa1, 0x61, 0x6e, 0x18, 42]));
});

test('actual worker returns failed-run artifacts and prepares with a credential-free agent configuration', async () => {
  const failed = await runWorker(spec({ command: ['node', '-e', "require('node:fs').writeFileSync('failure.bin',Buffer.from([0,255])); console.log('assertion evidence'); process.exit(7)"], files: [] }));
  assert.equal(failed.record.state, 'failed'); assert.match(failed.record.error, /code 7/);
  assert.deepEqual(Buffer.from(failed.spec.files.find((file: any) => file.path === 'failure.bin').content, 'base64'), Buffer.from([0, 255]));
  const prepared = await runWorker(spec({ files: [{ path: 'instructions.md', content: 'Native RPC spec.' }] }), 'prepare', `
import assert from 'node:assert/strict'; import {readFile,writeFile} from 'node:fs/promises'; import {join} from 'node:path';
export class CodexWorkspaceAgent {
 constructor(options) { assert.equal(options.useCliAuth,false); assert.equal(options.sandboxMode,'danger-full-access'); assert.equal(options.apiKey,'xentropy-egress-placeholder'); assert.equal(options.config.model_provider,'xentropy_hosted'); assert.equal(options.config.model_providers.xentropy_hosted.supports_websockets,false); assert.ok(!JSON.stringify(options).includes('${secret}')); }
 async prepare(directory,instructions,signal) { assert.match(instructions,/separate VMs/); assert.equal(await readFile(join(directory,'instructions.md'),'utf8'),'Native RPC spec.'); await writeFile(join(directory,'run.sh'),'echo ready'); return 'Prepared from files with real tools.'; }
}
`);
  assert.equal(prepared.record.state, 'ready');
  assert.ok(prepared.spec.files.some((file: any) => file.path === 'run.sh'));
  assert.ok(!prepared.spec.files.some((file: any) => /auth.json|codex-home|request.json|result.json/.test(file.path)));
});

test('pinned Codex accepts the worker custom provider and uses HTTP Responses without WebSocket upgrades', async () => {
  const prepared = await runWorker(spec({ files: [] }), 'prepare', `
import {writeFile} from 'node:fs/promises'; import {join} from 'node:path';
export class CodexWorkspaceAgent { constructor(options) { this.options=options; } async prepare(directory) { await writeFile(join(directory,'provider-options.json'),JSON.stringify(this.options)); await writeFile(join(directory,'run.sh'),'echo ready'); return 'Configured.'; } }
`);
  const optionsFile = prepared.spec.files.find((file: any) => file.path === 'provider-options.json');
  const captured = JSON.parse(Buffer.from(optionsFile.content, 'base64').toString());
  const calls: { method?: string; path?: string; body: string }[] = [];
  let upgraded = false;
  const server = createServer(async (request, response) => {
    const parts = []; for await (const part of request) parts.push(part);
    calls.push({ method: request.method, path: request.url, body: Buffer.concat(parts).toString() });
    response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'Local transport fixture; no inference was requested.' } }));
  });
  server.on('upgrade', (_request, socket) => { upgraded = true; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-provider-http-test-'));
  try {
    const address = server.address() as { port: number };
    captured.config.model_providers.xentropy_hosted.base_url = `http://127.0.0.1:${address.port}/v1`;
    captured.config.model_providers.xentropy_hosted.request_max_retries = 0;
    captured.config.model_providers.xentropy_hosted.stream_max_retries = 0;
    const agent = new CodexWorkspaceAgent(captured);
    await assert.rejects(agent.prepare(directory, 'Inspect this empty workspace.', AbortSignal.timeout(15000)));
    assert.ok(calls.length >= 1, 'The actual pinned CLI must accept the custom provider configuration and call HTTP.');
    assert.ok(calls.every(call => call.method === 'POST' && call.path === '/v1/responses'));
    assert.equal(JSON.parse(calls[0].body).model, 'test-model');
    assert.equal(upgraded, false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(directory, { recursive: true, force: true }); }
});
