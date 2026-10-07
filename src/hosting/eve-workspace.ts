import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { workspacePreparationPrompt } from '../platform/service-agent.js';
import { prepareEveWorkspace } from '../eve/prepare.js';
import { HostedExecutionError } from './errors.js';
import type { HostedServiceSandbox, HostedServiceWorkspaceOptions, HostedServiceWorkspaceResult } from './service-workspace.js';
import type { ServiceWorkspaceSpec } from '../platform/service-workspaces.js';

export async function prepareHostedEveWorkspace(sandbox: HostedServiceSandbox, spec: ServiceWorkspaceSpec, model: string,
  options: HostedServiceWorkspaceOptions, signal: AbortSignal, deadline: number, prepare = prepareEveWorkspace): Promise<Omit<HostedServiceWorkspaceResult, 'hosting'>> {
  if (!sandbox.asUser) throw new HostedExecutionError('eve_sandbox_adapter_unavailable', 'Eve preparation requires isolated root and candidate identities.');
  const root = sandbox.asUser('root');
  const startedAt = new Date().toISOString();
  const command = async (cmd: string, args: string[]) => {
    signal.throwIfAborted();
    const result = await root.runCommand({ cmd, args, cwd: '/', signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (result.exitCode !== 0) throw new HostedExecutionError('eve_workspace_collection_failed', 'Eve workspace staging or artifact collection failed.');
  };
  await command('mkdir', ['-p', '/candidate', '/root/xentropy-eve']);
  await root.writeFiles(spec.files.map(file => ({ path: `/candidate/${file.path}`,
    content: Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'), mode: file.executable ? 0o700 : 0o600 })), { signal });
  await command('chown', ['-R', '65534:65534', '/candidate']);
  await command('chmod', ['700', '/candidate', '/root', '/root/xentropy-eve']);
  const credentials = options.sandboxCredentials;
  const env: Record<string, string> = { AI_GATEWAY_API_KEY: options.gatewayApiKey!,
    ...(credentials ? { VERCEL_TOKEN: credentials.token, VERCEL_TEAM_ID: credentials.teamId, VERCEL_PROJECT_ID: credentials.projectId } : {}) };
  if (deadline - Date.now() < 11_000) throw new HostedExecutionError('hosted_workspace_aborted', 'Insufficient time remains for Eve preparation and artifact collection.', undefined, 504);
  const result = await prepare({ prompt: workspacePreparationPrompt(`${spec.instructions}

REMOTE EXECUTION: Work in /candidate. Preparation and Run use separate disposable microVMs. Preserve the supplied launch command ${JSON.stringify(spec.command)}. Dependency directories and caches are not exported; include installation in the launch entry point if needed. Run must execute a bounded workflow and exit. No public service ports are exposed. Do not leave child processes running.`),
    model, sandboxName: sandbox.name, timeoutMs: Math.max(1, deadline - Date.now() - 10_000) },
    { env, signal, traceDirectory: options.eveTraceDirectory });
  signal.throwIfAborted();
  // Upload after the model turn; generated code never runs as root or edits this collector.
  await root.writeFiles([{ path: '/root/xentropy-eve/export.mjs', content: await readFile(new URL('./eve-workspace-export.mjs', import.meta.url)), mode: 0o600 }], { signal });
  await command('node', ['/root/xentropy-eve/export.mjs']);
  const output = await root.readFileToBuffer({ path: '/root/xentropy-eve/files.json' }, { signal });
  if (!output || output.length > 16 * 1024 * 1024) throw new HostedExecutionError('invalid_workspace_result', 'Eve returned missing or oversized workspace artifacts.');
  const files = JSON.parse(output.toString('utf8'));
  return { preparation: { provider: 'eve', model: result.model, observedModels: result.observedModels, usage: result.usage, durationMs: result.durationMs, toolCalls: result.toolCalls, ...(result.traceId ? { traceId: result.traceId } : {}) }, spec: { ...spec, files }, record: { id: randomUUID(), name: spec.name, instructions: spec.instructions, command: [...spec.command!],
    state: result.state === 'completed' ? 'ready' : 'failed', output: result.summary ?? '',
    ...(result.state === 'completed' ? {} : { error: `Eve preparation failed: ${result.errorCode ?? 'agent_failed'}.` }),
    startedAt, finishedAt: new Date().toISOString() } };
}
