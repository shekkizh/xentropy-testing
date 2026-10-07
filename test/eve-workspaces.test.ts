import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareHostedEveWorkspace } from '../src/hosting/eve-workspace.js';
import { servicePreparationConfiguration } from '../src/service/config.js';
import { runHostedServiceWorkspace } from '../src/hosting/service-workspace.js';
import type { HostedServiceSandbox, HostedServiceWorkspaceOptions } from '../src/hosting/service-workspace.js';

const model = 'zai/glm-5.3-flash';
const options: HostedServiceWorkspaceOptions = { enabled: true, trustedPreparation: true, preparationProvider: 'eve', gatewayApiKey: 'gateway-secret-never-in-guest',
  artifactDirectory: 'dist-service-workspace', sandboxCredentials: { token: 'vercel-secret-never-in-guest', teamId: 'team_x', projectId: 'prj_x' } };
const spec = { name: 'Native Eve', instructions: 'Implement a native binary client.', command: ['sh', 'run.sh'], files: [{ path: 'fixture.bin', content: 'AP8=', encoding: 'base64' as const }] };

test('remote service defaults to Eve GLM through Gateway with explicit Codex fallback', () => {
  assert.deepEqual(servicePreparationConfiguration({}).allowedModels, [model]);
  assert.equal(servicePreparationConfiguration({}).preparationProvider, 'eve');
  assert.deepEqual(servicePreparationConfiguration({ XENTROPY_SERVICE_AGENT: 'codex', CODEX_MODEL: 'chosen' }).allowedModels, ['chosen']);
  assert.throws(() => servicePreparationConfiguration({ XENTROPY_SERVICE_AGENT: 'invalid' }));
});
test('Eve rejects missing Gateway key before allocating a sandbox', async () => {
  let allocated = false;
  await assert.rejects(runHostedServiceWorkspace({ spec, operation: 'prepare', model }, { ...options, gatewayApiKey: undefined }, async () => { allocated = true; throw Error(); }), { code: 'hosting_disabled' });
  assert.equal(allocated, false);
});
test('host-controlled Eve keeps credentials outside the guest, collects binary files after preparation, and preserves failures', async () => {
  for (const state of ['completed', 'failed'] as const) {
    const calls: { method: string; params: any }[] = [];
    const sandbox = { name: 'sandbox-name', asUser: (name: string) => {
      assert.equal(name, 'root');
      return {
        runCommand: async (params: any) => { calls.push({ method: 'command', params }); return { exitCode: 0 }; },
        writeFiles: async (params: any) => { calls.push({ method: 'write', params: params.map((f: any) => ({ ...f, content: Buffer.from(f.content).toString() })) }); },
        readFileToBuffer: async () => Buffer.from(JSON.stringify(spec.files)),
      };
    } } as unknown as HostedServiceSandbox;
    const result = await prepareHostedEveWorkspace(sandbox, spec, model, options, AbortSignal.timeout(30000), Date.now() + 30000, async (request, supplied) => {
      calls.push({ method: 'prepare', params: { model: request.model } });
      assert.equal(request.sandboxName, sandbox.name); assert.equal(request.model, model);
      assert.match(request.prompt, /separate disposable microVMs/);
      assert.equal(supplied.env?.AI_GATEWAY_API_KEY, options.gatewayApiKey);
      assert.equal(supplied.env?.VERCEL_TOKEN, options.sandboxCredentials?.token);
      return { state, model, observedModels: [model], usage: null, durationMs: 1, toolCalls: 1, summary: 'Observed summary', errorCode: state === 'failed' ? 'timeout' : null };
    });
    assert.equal(result.record.state, state === 'completed' ? 'ready' : 'failed');
    assert.deepEqual(result.spec.files, spec.files);
    assert.ok(calls.find(c => c.method === 'command' && c.params.cmd === 'chown')?.params.args.includes('65534:65534'));
    assert.ok(calls.findIndex(c => c.method === 'prepare') < calls.findIndex(c => c.method === 'write' && c.params.some((f: any) => f.path.endsWith('export.mjs'))));
    assert.doesNotMatch(JSON.stringify(calls), /gateway-secret|vercel-secret/);
  }
});
test('Eve collection fails closed if candidate processes cannot be frozen/exported', async () => {
  const sandbox = { name: 'sandbox-name', asUser: () => ({ runCommand: async () => ({ exitCode: 1 }) }) } as unknown as HostedServiceSandbox;
  await assert.rejects(prepareHostedEveWorkspace(sandbox, spec, model, options, AbortSignal.timeout(1000), Date.now() + 1000), { code: 'eve_workspace_collection_failed' });
});
