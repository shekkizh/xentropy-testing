import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, cp, symlink, access } from 'node:fs/promises';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadComponentPackage, type ComponentPackage } from '@xentropy/service-core';
import { runHostedComponent, HostedExecutionError, type HostedSandbox, type SandboxFactory } from '../src/hosting/vercel.js';

const repository = fileURLToPath(new URL('../', import.meta.url));
const coreDirectory = join(repository, 'dist-core');
const componentCoreDirectory = join(repository, 'dist-service-core');
const secret = 'test-provider-key-never-in-errors';
const options = { enabled: true, apiKey: secret, coreDirectory, componentCoreDirectory };
const input = { sku: 'WIDGET-1', quantity: 2 };

async function fixture(): Promise<ComponentPackage> {
  return {
    definition: {
      id: 'inventory', version: '1.1.0', description: 'Check available stock for a requested quantity.', context: ['spec.md', 'stock.json'],
      operation: {
        name: 'check_inventory', path: '/inventory/check',
        inputSchema: { type: 'object', additionalProperties: false, required: ['sku', 'quantity'],
          properties: { sku: { type: 'string', minLength: 1 }, quantity: { type: 'integer', minimum: 1 } } },
        responses: {
          '200': { type: 'object', additionalProperties: false, required: ['sku', 'available', 'fulfillable'],
            properties: { sku: { type: 'string' }, available: { type: 'integer', minimum: 0 }, fulfillable: { type: 'boolean' } } },
          '503': { type: 'object', additionalProperties: false, required: ['error'], properties: { error: { type: 'string' } } }
        }
      },
      environment: { schema: { type: 'object', additionalProperties: false, required: ['databaseAvailable'],
        properties: { databaseAvailable: { type: 'boolean' } } }, defaults: { databaseAvailable: true } },
      scenarios: { unavailable: { description: 'Database unavailable.', observations: { databaseAvailable: false } } }
    },
    documents: { 'spec.md': 'Return the requested sku, available stock, and whether the requested quantity can be fulfilled. Return 503 when the database is unavailable.',
      'stock.json': JSON.stringify({ 'WIDGET-1': 12 }) }
  };
}

function transport(overrides: Partial<HostedSandbox> = {}, output?: (payload: any) => unknown) {
  const calls: { method: string; params: any }[] = [];
  let payload: any;
  const implementation: HostedSandbox = { name: 'component-microvm',
    mkDir: async path => { calls.push({ method: 'mkdir', params: path }); },
    writeFiles: async files => {
      calls.push({ method: 'write', params: files });
      const request = files.find(file => file.path === '/vercel/sandbox/request.json');
      if (request) payload = JSON.parse(Buffer.from(request.content).toString('utf8'));
    },
    runCommand: async params => { calls.push({ method: 'command', params }); return { exitCode: 0 }; },
    update: async params => { calls.push({ method: 'update', params }); },
    readFileToBuffer: async () => Buffer.from(JSON.stringify(output ? output(payload) : evidence(payload))),
    stop: async params => { calls.push({ method: 'stop', params }); }, ...overrides };
  const create: SandboxFactory = async params => { calls.push({ method: 'create', params }); return implementation; };
  return { calls, create, implementation, get payload() { return payload; } };
}

function evidence(payload: any, body: unknown = { sku: 'WIDGET-1', available: 12, fulfillable: true }) {
  return { id: 'component-invocation', componentId: payload.component.definition.id, revision: payload.revision, model: payload.model,
    startedAt: '2026-10-05T10:00:00.000Z', finishedAt: '2026-10-05T10:00:01.000Z',
    result: { status: 200, body, trace: { source: 'codex', component: payload.component.definition.id,
      version: payload.component.definition.version, revision: payload.revision, durationMs: 1000, requestId: 'runtime-request' } } };
}

test('component preflight rejects invalid packages, input and scenarios before allocation', async () => {
  const stub = transport();
  const component = await fixture();
  await assert.rejects(runHostedComponent({ component, model: 'test-model', input }, { ...options, componentCoreDirectory: undefined }, stub.create), { code: 'missing_service_core_artifact' });
  await assert.rejects(runHostedComponent({ component, model: 'test-model', input }, { ...options, enabled: false }, stub.create), { code: 'hosting_disabled' });
  await assert.rejects(runHostedComponent({ component, model: '\ninvalid', input }, options, stub.create), { code: 'invalid_model', status: 400 });
  const invalidPackage = structuredClone(component); invalidPackage.documents['../private.md'] = 'Private';
  await assert.rejects(runHostedComponent({ component: invalidPackage, model: 'test-model', input }, options, stub.create), { code: 'invalid_component', status: 400 });
  await assert.rejects(runHostedComponent({ component, model: 'test-model', input: { sku: 'WIDGET-1', quantity: 0 } }, options, stub.create), { code: 'invalid_input', status: 400 });
  for (const scenario of ['missing', '__proto__']) {
    await assert.rejects(runHostedComponent({ component, model: 'test-model', input, scenario }, options, stub.create), { code: 'unknown_scenario', status: 400 });
  }
  const legacy = structuredClone(component); legacy.definition.scenarios = { old: { description: 'Old prose control' } };
  await assert.rejects(runHostedComponent({ component: legacy, model: 'test-model', input, scenario: 'old' }, options, stub.create), { code: 'legacy_scenario', status: 400 });
  component.definition.operation.inputSchema = {};
  const cyclic: any = {}; cyclic.self = cyclic;
  for (const invalidInput of [undefined, BigInt(1), cyclic, NaN, Infinity, { missing: undefined }, new Date(), new Map(), Array(1)]) {
    await assert.rejects(runHostedComponent({ component, model: 'test-model', input: invalidInput }, options, stub.create), { code: 'invalid_input' });
  }
  const oldArtifact = await mkdtemp(join(tmpdir(), 'xentropy-old-core-'));
  try {
    await writeFile(join(oldArtifact, 'package.json'), JSON.stringify({ name: '@xentropy/core', version: '0.1.0' }));
    await assert.rejects(runHostedComponent({ component: await fixture(), model: 'test-model', input }, { ...options, componentCoreDirectory: oldArtifact }, stub.create), { code: 'invalid_service_core_artifact' });
  } finally { await rm(oldArtifact, { recursive: true, force: true }); }
  assert.equal(stub.calls.length, 0);
});

test('component runner pins its snapshot and exposes only provider egress during simulation', async () => {
  const component = await fixture();
  component.definition.real = { url: 'https://private-routing.example.com/operation', timeoutMs: 1000, fallbackStatuses: [503], safeToFallback: true };
  component.documents['private-grading.md'] = 'Unselected rubric and expected answer';
  const revision = loadComponentPackage(component).revision;
  const request = { component, model: ' test-model ', input: { ...input }, scenario: 'unavailable' };
  const stub = transport();
  const result = await runHostedComponent(request, { ...options, coreDirectory: 'unused-workflow-artifact', approvedRealUrls: [component.definition.real.url] }, async params => {
    request.component.documents['spec.md'] = 'Concurrent catalog edit';
    request.input.quantity = 100;
    request.model = 'changed-model';
    return stub.create(params);
  });
  assert.equal(result.revision, revision);
  assert.equal(result.result.trace.revision, revision);
  assert.equal(result.model, 'test-model');
  assert.equal(result.hosting?.cleanup, 'stopped');
  assert.equal(stub.payload.kind, 'component');
  assert.equal(stub.payload.component.definition.real, undefined);
  assert.equal(stub.payload.component.documents['private-grading.md'], undefined);
  assert.notEqual(stub.payload.component.documents['spec.md'], 'Concurrent catalog edit');
  assert.deepEqual(stub.payload.input, input);
  assert.equal(stub.payload.scenario, 'unavailable');
  assert.deepEqual(Object.keys(stub.payload).sort(), ['component', 'deadline', 'input', 'kind', 'model', 'revision', 'scenario']);
  assert.doesNotMatch(JSON.stringify(stub.payload), /private-routing|Unselected rubric|workflow|testCases|expect/);
  const creation = stub.calls.find(call => call.method === 'create')!.params;
  assert.equal(creation.persistent, false);
  assert.ok(creation.timeout > 0 && creation.timeout <= 240000);
  assert.equal(creation.env, undefined);
  assert.deepEqual(creation.networkPolicy.allow, ['registry.npmjs.org']);
  const update = stub.calls.find(call => call.method === 'update')!.params;
  assert.deepEqual(update.networkPolicy.allow, ['api.openai.com']);
  assert.ok(update.networkPolicy.subnets.deny.includes('169.254.0.0/16'));
  const commands = stub.calls.filter(call => call.method === 'command').map(call => call.params);
  assert.deepEqual(commands.map(command => command.cmd), ['mkdir', 'npm', 'node']);
  assert.deepEqual(commands[0].args, ['-p', '/vercel/sandbox/core']);
  assert.equal(commands[0].env, undefined);
  assert.equal(commands[1].env, undefined);
  assert.ok(commands[1].args.includes('--ignore-scripts'));
  assert.equal(commands[2].env.CODEX_API_KEY, secret);
  assert.ok(commands.every(command => command.timeoutMs > 0 && command.timeoutMs <= 240000));
  assert.ok(stub.calls.findIndex(call => call.method === 'update') < stub.calls.findIndex(call => call.method === 'command' && call.params.cmd === 'node'));
  const uploads = stub.calls.filter(call => call.method === 'write').flatMap(call => call.params);
  const manifest = JSON.parse(uploads.find(file => file.path === '/vercel/sandbox/core/package.json').content.toString());
  const componentArtifact = JSON.parse(await readFile(join(componentCoreDirectory, 'package.json'), 'utf8'));
  assert.equal(manifest.version, componentArtifact.version, 'Component runs must stage the separate service core artifact.');
  assert.ok(!uploads.some(file => file.content.toString().includes(secret)));
  assert.equal(stub.calls.at(-1)?.method, 'stop');
});

test('component responses retain scalar contracts and report uncertain cleanup', async () => {
  const component = await fixture();
  component.definition.operation.responses = { '200': { type: 'string' } };
  const stub = transport({ stop: async () => { throw new Error('Provider unavailable'); } }, payload => evidence(payload, 'ready'));
  const result = await runHostedComponent({ component, model: 'test-model', input }, options, stub.create);
  assert.equal(result.result.body as unknown, 'ready');
  assert.equal(result.hosting?.cleanup, 'unconfirmed');
  assert.equal(Object.hasOwn(result, 'workflow'), false);
  assert.equal(Object.hasOwn(result, 'state'), false);
});

test('runtime failures remain structured errors and cleanup precedes rejection', async () => {
  for (const [code, status] of [['simulation_failed', 502], ['simulation_failed', 504], ['invalid_output', 502]] as const) {
    const stub = transport({}, () => ({ error: { code, status, message: `Provider diagnostics ${secret}` } }));
    await assert.rejects(runHostedComponent({ component: await fixture(), model: 'test-model', input }, options, stub.create), error => {
      assert.ok(error instanceof HostedExecutionError);
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.sandboxName, 'component-microvm');
      assert.ok(!error.message.includes(secret));
      assert.equal(stub.calls.at(-1)?.method, 'stop');
      return true;
    });
  }
});

test('provisioning, provider and invalid evidence failures always stop allocated sandboxes', async () => {
  const cases = [
    { stub: transport({ runCommand: async () => ({ exitCode: 1 }) }), code: 'provisioning_failed' },
    { stub: transport({ update: async () => { throw new Error(secret); } }), code: 'network_policy_failed' },
    { stub: transport({ runCommand: async params => ({ exitCode: params.cmd === 'node' ? 1 : 0 }) }), code: 'worker_failed' },
    { stub: transport({ readFileToBuffer: async () => null }), code: 'invalid_worker_result' },
    { stub: transport({ readFileToBuffer: async () => Buffer.from('{') }), code: 'invalid_worker_result' },
    { stub: transport({}, payload => ({ ...evidence(payload), revision: 'wrong-revision' })), code: 'invalid_worker_result' },
    { stub: transport({}, payload => ({ ...evidence(payload), result: { ...evidence(payload).result, body: { undeclared: true } } })), code: 'invalid_worker_result' },
    { stub: transport({}, payload => ({ ...evidence(payload), result: { ...evidence(payload).result, trace: { ...evidence(payload).result.trace, source: 'real' } } })), code: 'invalid_worker_result' }
  ];
  for (const { stub, code } of cases) {
    await assert.rejects(runHostedComponent({ component: await fixture(), model: 'test-model', input }, options, stub.create), error => {
      assert.ok(error instanceof HostedExecutionError);
      assert.equal(error.code, code);
      assert.ok(!error.message.includes(secret));
      return true;
    });
    assert.equal(stub.calls.at(-1)?.method, 'stop');
  }
});

test('component cancellation uses a separate cleanup signal', async () => {
  const controller = new AbortController();
  let executionSignal: AbortSignal | undefined;
  const stub = transport({ runCommand: async params => {
    executionSignal = params.signal;
    controller.abort(); params.signal!.throwIfAborted(); return { exitCode: 0 };
  } });
  await assert.rejects(runHostedComponent({ component: await fixture(), model: 'test-model', input, signal: controller.signal }, options, stub.create), { code: 'hosted_run_aborted' });
  const cleanupSignal = stub.calls.at(-1)?.params.signal as AbortSignal;
  assert.equal(stub.calls.at(-1)?.method, 'stop');
  assert.notEqual(cleanupSignal, executionSignal);
  assert.equal(cleanupSignal.aborted, false);
  const allocatingController = new AbortController();
  const allocated = transport();
  await assert.rejects(runHostedComponent({ component: await fixture(), model: 'test-model', input, signal: allocatingController.signal }, options, async params => {
    const sandbox = await allocated.create(params);
    allocatingController.abort();
    return sandbox;
  }), { code: 'hosted_run_aborted', status: 504 });
  assert.deepEqual(allocated.calls.map(call => call.method), ['create', 'stop']);
});

async function workerFixture(component: ComponentPackage, response: unknown, fail = false) {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-component-worker-'));
  await cp(componentCoreDirectory, join(directory, 'core'), { recursive: true });
  await symlink(join(repository, 'node_modules'), join(directory, 'core/node_modules'), 'dir');
  await cp(join(repository, 'src/hosting/worker.mjs'), join(directory, 'worker.mjs'));
  // Keep the public runtime/schema validation and substitute only its provider transport.
  const index = await readFile(join(directory, 'core/index.js'), 'utf8');
  await writeFile(join(directory, 'core/index.js'), index.replace('export { CodexSimulator, SimulationError, simulationPrompt }', 'export { SimulationError, simulationPrompt }')
    + "\nexport { CodexSimulator } from './test-simulator.mjs';\n");
  await writeFile(join(directory, 'core/test-simulator.mjs'), `import { writeFile } from 'node:fs/promises';
export class CodexSimulator {
  async simulate(component, input, signal, observations) {
    signal.throwIfAborted();
    await writeFile(new URL('../invocation.json', import.meta.url), JSON.stringify({ definition: component.definition, revision: component.revision, input, observations }));
    ${fail ? `throw new Error(${JSON.stringify(secret)});` : `return ${JSON.stringify(response)};`}
  }
}`);
  const revision = loadComponentPackage(component).revision;
  await writeFile(join(directory, 'request.json'), JSON.stringify({ kind: 'component', component, revision,
    model: 'deterministic-model', input, scenario: 'unavailable', deadline: Date.now() + 10000 }));
  return { directory, revision };
}

async function executeWorker(directory: string) {
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [join(directory, 'worker.mjs')], {
      cwd: directory, env: { PATH: process.env.PATH, CODEX_HOME: join(directory, 'codex-home') }, stdio: ['ignore', 'ignore', 'pipe']
    });
    let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); child.on('error', reject);
    child.on('exit', code => resolve({ code, stderr }));
  });
  assert.equal(result.code, 0, result.stderr);
  await assert.rejects(access(join(directory, 'contexts')), { code: 'ENOENT' });
  return JSON.parse(await readFile(join(directory, 'result.json'), 'utf8'));
}

test('component worker invokes the public runtime directly, preserves generic output and cannot contact real routing', async () => {
  let requests = 0;
  const server = createServer((_request, response) => { requests++; response.end('{}'); });
  let directory: string | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); assert.ok(address && typeof address === 'object');
    const component = await fixture();
    component.definition.real = { url: `http://127.0.0.1:${address.port}/real`, timeoutMs: 1000, fallbackStatuses: [], safeToFallback: false };
    component.definition.operation.responses = { '200': { type: 'array', items: { type: 'string' } } };
    const fixtureData = await workerFixture(component, { status: 200, body: ['generic', 'response'] });
    directory = fixtureData.directory;
    const result = await executeWorker(directory);
    assert.equal(requests, 0);
    assert.equal(result.componentId, 'inventory');
    assert.equal(result.revision, fixtureData.revision);
    assert.equal(result.result.trace.revision, fixtureData.revision);
    assert.equal(result.result.trace.source, 'codex');
    assert.deepEqual(result.result.body, ['generic', 'response']);
    assert.equal(Object.hasOwn(result, 'workflow'), false);
    const invocation = JSON.parse(await readFile(join(directory, 'invocation.json'), 'utf8'));
    assert.equal(invocation.definition.real, undefined);
    assert.deepEqual(invocation.input, input);
    assert.deepEqual(invocation.observations, { databaseAvailable: false });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('component worker writes structured runtime errors without fabricated contract responses', async () => {
  for (const [response, fail, code] of [[{ status: 200, body: {} }, false, 'invalid_output'], [{}, true, 'simulation_failed']] as const) {
    const { directory } = await workerFixture(await fixture(), response, fail);
    try {
      const result = await executeWorker(directory);
      assert.equal(result.error.code, code);
      assert.equal(result.error.status, 502);
      assert.equal(Object.hasOwn(result, 'result'), false);
      assert.ok(!JSON.stringify(result).includes(secret));
    } finally { await rm(directory, { recursive: true, force: true }); }
  }
});
