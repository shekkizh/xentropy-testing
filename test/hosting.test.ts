import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, cp, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadComponent } from '@xentropy/core';
import { runHostedWorkflow, hostedSandboxConfigured, executionNetworkPolicy, HostedExecutionError,
  type HostedSandbox, type HostedRunRecord, type SandboxFactory } from '../src/hosting/vercel.js';
import type { WorkspaceBundle } from '../src/platform/workspaces.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const coreDirectory = join(repository, 'dist-core');
const secret = 'test-platform-credential-never-log';

async function fixture(): Promise<WorkspaceBundle> {
  const component = await loadComponent(new URL('../examples/inventory/component.json', import.meta.url).pathname);
  delete component.definition.real;
  return { format: 'xentropy-workspace', version: 1,
    components: [{ definition: component.definition, documents: Object.fromEntries(component.documents.map(doc => [doc.path, doc.text])) }],
    workflow: { name: 'Hosted contract test', steps: [{ id: 'stock', component: 'inventory', mode: 'simulate',
      input: { sku: 'WIDGET-1', quantity: 2 }, expect: { status: 200, source: 'codex' } }] } };
}

function transport(record: Partial<HostedRunRecord> = {}, overrides: Partial<HostedSandbox> = {}) {
  const calls: { method: string; params: any }[] = [];
  const implementation: HostedSandbox = { name: 'test-microvm',
    mkDir: async path => { calls.push({ method: 'mkdir', params: path }); },
    writeFiles: async files => { calls.push({ method: 'write', params: files }); },
    runCommand: async params => { calls.push({ method: 'command', params }); return { exitCode: 0 }; },
    update: async params => { calls.push({ method: 'update', params }); },
    readFileToBuffer: async () => Buffer.from(JSON.stringify({ id: 'test-run', state: 'passed', provider: 'codex-cli', steps: {}, ...record })),
    stop: async params => { calls.push({ method: 'stop', params }); }, ...overrides };
  const create: SandboxFactory = async params => { calls.push({ method: 'create', params }); return implementation; };
  return { calls, implementation, create };
}

test('hosted execution is opt-in and rejects unsupported flows before allocating a sandbox', async () => {
  assert.equal(hostedSandboxConfigured({ CODEX_API_KEY: secret }), false);
  assert.equal(hostedSandboxConfigured({ XENTROPY_HOSTED_SANDBOX: 'vercel' }), false);
  assert.equal(hostedSandboxConfigured({ XENTROPY_HOSTED_SANDBOX: 'vercel', CODEX_API_KEY: secret }), true);
  const stub = transport();
  const bundle = await fixture();
  await assert.rejects(runHostedWorkflow({ bundle, model: 'test-model' }, { enabled: false, apiKey: secret, coreDirectory }, stub.create), { code: 'hosting_disabled' });
  bundle.workflow.steps = Array.from({ length: 5 }, (_, i) => ({ ...bundle.workflow.steps[0], id: `step-${i}` }));
  await assert.rejects(runHostedWorkflow({ bundle, model: 'test-model' }, { enabled: true, apiKey: secret, coreDirectory }, stub.create), { code: 'hosted_step_limit' });
  assert.equal(stub.calls.length, 0);
});

test('hosted real-service egress needs an exact approved HTTPS URL and denies private ranges', async () => {
  const bundle = await fixture();
  bundle.workflow.steps[0].mode = 'real';
  bundle.workflow.steps[0].expect.source = 'real';
  bundle.components[0].definition.real = { url: 'https://inventory.example.com/check', timeoutMs: 2000, fallbackStatuses: [503], safeToFallback: true };
  assert.throws(() => executionNetworkPolicy(bundle, ['https://inventory.example.com/other']), { code: 'unapproved_real_url' });
  const policy = executionNetworkPolicy(bundle, ['https://inventory.example.com/check']);
  assert.deepEqual(typeof policy === 'object' && policy.allow, ['api.openai.com', 'inventory.example.com']);
  assert.ok(typeof policy === 'object' && policy.subnets?.deny?.includes('169.254.0.0/16'));
  for (const url of ['http://inventory.example.com/check', 'https://127.0.0.1/check', 'https://metadata.internal/check', 'https://user:secret@inventory.example.com/check']) {
    bundle.components[0].definition.real.url = url;
    assert.throws(() => executionNetworkPolicy(bundle, [url]), { code: 'invalid_real_url' });
  }
});

test('adapter provisions the built core, narrows networking before execution and always stops', async () => {
  const stub = transport();
  const sandboxCredentials = { token: 'test-vercel-token', teamId: 'test-team', projectId: 'test-project' };
  const result = await runHostedWorkflow({ bundle: await fixture(), model: 'test-model' }, { enabled: true, apiKey: secret, coreDirectory, sandboxCredentials }, stub.create);
  assert.equal(result.state, 'passed');
  assert.equal(result.hosting?.cleanup, 'stopped');
  const creation = stub.calls.find(call => call.method === 'create')!.params;
  assert.equal(creation.persistent, false);
  assert.equal(creation.token, sandboxCredentials.token);
  assert.equal(creation.teamId, sandboxCredentials.teamId);
  assert.equal(creation.projectId, sandboxCredentials.projectId);
  assert.ok(creation.timeout <= 240000);
  assert.equal(creation.env, undefined, 'Provisioning must never receive the OpenAI key');
  assert.deepEqual(creation.networkPolicy.allow, ['registry.npmjs.org']);
  const uploads = stub.calls.filter(call => call.method === 'write').flatMap(call => call.params);
  assert.ok(uploads.some(file => file.path === '/vercel/sandbox/core/index.js'));
  assert.ok(uploads.some(file => file.path === '/vercel/sandbox/core/codex-exec.mjs' && file.mode === 0o755));
  assert.ok(!uploads.some(file => file.content.toString().includes(secret)));
  assert.ok(!uploads.some(file => file.content.toString().includes(sandboxCredentials.token)));
  const manifest = JSON.parse(uploads.find(file => file.path === '/vercel/sandbox/core/package.json').content.toString());
  assert.ok(Object.values(manifest.dependencies).every(version => /^\d+\.\d+\.\d+$/.test(String(version))));
  const commands = stub.calls.filter(call => call.method === 'command').map(call => call.params);
  assert.deepEqual({ cmd: commands[0].cmd, args: commands[0].args, cwd: commands[0].cwd }, { cmd: 'mkdir', args: ['-p', '/vercel/sandbox/core'], cwd: '/vercel' });
  assert.equal(commands[0].env, undefined);
  assert.equal(commands[1].cmd, 'npm');
  assert.ok(commands[1].args.includes('--ignore-scripts'));
  assert.equal(commands[1].env, undefined);
  assert.equal(commands[2].cmd, 'node');
  assert.deepEqual(commands[2].args, ['/vercel/sandbox/worker.mjs']);
  assert.equal(commands[2].env.CODEX_API_KEY, secret);
  assert.ok(commands[2].timeoutMs <= 240000);
  const network = stub.calls.findIndex(call => call.method === 'update');
  const worker = stub.calls.findIndex(call => call.method === 'command' && call.params.cmd === 'node');
  assert.ok(network < worker);
  assert.deepEqual(stub.calls[network].params.networkPolicy.allow, ['api.openai.com']);
  assert.equal(stub.calls.at(-1)?.method, 'stop');
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('provisioning and SDK failures never produce passing evidence or expose provider credentials', async () => {
  const failedInstall = transport({}, { runCommand: async params => ({ exitCode: params.cmd === 'npm' ? 1 : 0 }) });
  await assert.rejects(runHostedWorkflow({ bundle: await fixture(), model: 'test-model' }, { enabled: true, apiKey: secret, coreDirectory }, failedInstall.create), { code: 'provisioning_failed' });
  assert.equal(failedInstall.calls.at(-1)?.method, 'stop');
  const failedProvider = transport({}, { update: async () => { throw new Error(`Provider detail contains ${secret}`); } });
  await assert.rejects(runHostedWorkflow({ bundle: await fixture(), model: 'test-model' }, { enabled: true, apiKey: secret, coreDirectory }, failedProvider.create), error => {
    assert.ok(error instanceof HostedExecutionError);
    assert.equal(error.code, 'network_policy_failed');
    assert.ok(!error.message.includes(secret));
    return true;
  });
  assert.equal(failedProvider.calls.at(-1)?.method, 'stop');
});

test('cancellation still stops the sandbox and uncertain cleanup remains explicit', async () => {
  const controller = new AbortController();
  const cancelled = transport({}, { runCommand: async params => {
    controller.abort(); params.signal!.throwIfAborted(); return { exitCode: 0 };
  } });
  await assert.rejects(runHostedWorkflow({ bundle: await fixture(), model: 'test-model', signal: controller.signal }, { enabled: true, apiKey: secret, coreDirectory }, cancelled.create), { code: 'hosted_run_aborted' });
  assert.equal(cancelled.calls.at(-1)?.method, 'stop');
  const uncertain = transport({ state: 'failed' }, { stop: async () => { throw new Error('Connection lost'); } });
  const result = await runHostedWorkflow({ bundle: await fixture(), model: 'test-model' }, { enabled: true, apiKey: secret, coreDirectory }, uncertain.create);
  assert.equal(result.state, 'failed');
  assert.equal(result.hosting?.cleanup, 'unconfirmed');
});

test('worker runs the compiled public core against a real service and records failed downstream assertions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-worker-test-'));
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ sku: 'WIDGET-1', available: 12, fulfillable: true }));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address === 'object');
    await cp(coreDirectory, join(directory, 'core'), { recursive: true });
    await symlink(join(repository, 'node_modules'), join(directory, 'core/node_modules'), 'dir');
    await cp(join(repository, 'src/hosting/worker.mjs'), join(directory, 'worker.mjs'));
    const bundle = await fixture();
    bundle.components[0].definition.real = { url: `http://127.0.0.1:${address.port}/inventory/check`, timeoutMs: 2000, fallbackStatuses: [], safeToFallback: false };
    bundle.workflow.steps[0].mode = 'real'; bundle.workflow.steps[0].expect.source = 'real';
    bundle.workflow.steps.push({ ...structuredClone(bundle.workflow.steps[0]), id: 'second' });
    bundle.workflow.steps[0].expect.body = { fulfillable: false };
    await writeFile(join(directory, 'request.json'), JSON.stringify({ bundle, model: 'unused-real-only', deadline: Date.now() + 10000 }));
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [join(directory, 'worker.mjs')], {
        cwd: directory, env: { PATH: process.env.PATH, CODEX_HOME: join(directory, 'codex-home') }, stdio: ['ignore', 'ignore', 'pipe']
      });
      let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); child.on('error', reject);
      child.on('exit', code => resolve({ code, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    const evidence = JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
    assert.equal(evidence.state, 'failed');
    assert.equal(evidence.failedStep, 'stock');
    assert.equal(evidence.steps.stock.result.trace.source, 'real');
    assert.equal(evidence.steps.stock.result.body.fulfillable, true);
    assert.equal(evidence.steps.second.state, 'skipped');
    assert.deepEqual(evidence.steps.stock.input, { sku: 'WIDGET-1', quantity: 2 });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});


test('provider network policies use supported IPv4 CIDRs and retain metadata denial', () => {
  const policy = executionNetworkPolicy({ workflow: { name: 'Empty preflight', steps: [] }, components: [], format: 'xentropy-workspace', version: 1 }, []);
  assert.ok(typeof policy === 'object');
  assert.ok(policy.subnets?.deny?.includes('169.254.0.0/16'));
  assert.ok(policy.subnets?.deny?.every(cidr => !cidr.includes(':')));
});
