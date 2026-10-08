import { Sandbox, type NetworkPolicy, type NetworkPolicyRule } from '@vercel/sandbox';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { ServiceWorkspaceManager, normalizeWorkspaceLogs, scrubWorkspaceOutput, type ServiceWorkspaceSpec, type ServiceRecord, type WorkspaceLog } from '../platform/service-workspaces.js';
import { HostedExecutionError } from './errors.js';
import type { EvePreparationResult } from '../eve/prepare.js';
import { prepareHostedEveWorkspace } from './eve-workspace.js';

const ROOT = '/vercel/sandbox/service-workspace';
const MAX_TIMEOUT = 240000;
const CLEANUP_TIMEOUT = 30000;
const MAX_RESULT_BYTES = 16 * 1024 * 1024;
// The provider currently rejects IPv6 CIDRs. Keep its supported IPv4 private
// ranges denied; exact-domain allowlists still deny other egress by default.
const PRIVATE_NETWORKS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4'];
const PACKAGE_DOMAINS = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
const ARTIFACT_FILES = ['service-workspaces.js', 'service-agent.js', 'service-workspace-worker.mjs', 'package.json'];
export interface HostedServiceWorkspaceOptions {
  enabled: boolean; apiKey?: string; artifactDirectory: string;
  preparationProvider?: 'codex' | 'eve'; gatewayApiKey?: string; eveTraceDirectory?: string;
  // Invite-only operator opt-in. The legacy Codex guest broker permits direct
  // guest inference; Eve calls the Gateway only from the trusted control plane.
  trustedPreparation?: boolean; timeoutMs?: number; approvedDomains?: readonly string[];
  sandboxCredentials?: { token: string; teamId: string; projectId: string };
}
export interface HostedServiceWorkspaceResult {
  record: ServiceRecord; spec: ServiceWorkspaceSpec;
  preparation?: Pick<EvePreparationResult, 'model' | 'observedModels' | 'usage' | 'durationMs' | 'toolCalls' | 'traceId'> & { provider: 'eve' };
  hosting: { provider: 'vercel-sandbox'; sandboxName: string; isolation: 'per-workspace-microvm'; persistent: false; cleanup: 'stopped' | 'unconfirmed' };
}
export interface HostedServiceSandbox {
  name: string;
  asUser?(username: string): Pick<HostedServiceSandbox, 'runCommand' | 'writeFiles' | 'readFileToBuffer'>;
  mkDir(path: string, options?: { signal?: AbortSignal }): Promise<void>;
  writeFiles(files: { path: string; content: Uint8Array; mode?: number }[], options?: { signal?: AbortSignal }): Promise<void>;
  runCommand(params: { cmd: string; args: string[]; cwd: string; signal?: AbortSignal; timeoutMs?: number }): Promise<{ exitCode: number }>;
  update(params: { networkPolicy: NetworkPolicy }, options?: { signal?: AbortSignal }): Promise<void>;
  readFileToBuffer(file: { path: string }, options?: { signal?: AbortSignal }): Promise<Buffer | null>;
  stop(options?: { signal?: AbortSignal }): Promise<unknown>;
}
export type HostedServiceSandboxFactory = (options: NonNullable<Parameters<typeof Sandbox.create>[0]>) => Promise<HostedServiceSandbox>;

/** Validate and canonicalize materialized workspace files before admission allocates a VM. */
export async function validateHostedServiceSpec(value: ServiceWorkspaceSpec): Promise<ServiceWorkspaceSpec> {
  const directory = await mkdtemp(join(tmpdir(), 'xentropy-hosted-workspace-validation-'));
  const manager = new ServiceWorkspaceManager(directory);
  try { await manager.init(); const record = await manager.create(value); return await manager.export(record.id); }
  catch { throw new HostedExecutionError('invalid_service_workspace', 'Provide valid workspace instructions, command, and files within the workspace limits.', undefined, 400); }
  finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
}

function approvedDomain(domain: string) {
  if (typeof domain !== 'string' || domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/i.test(domain)
      || isIP(domain) || /\.(?:localhost|local|internal|invalid|test)$/i.test(domain)) throw new HostedExecutionError('invalid_workspace_domain', 'Hosted workspace domains must be exact public hostnames configured by the operator.', undefined, 400);
  return domain.toLowerCase();
}
/** Provider secrets stay outside the guest. The broker nevertheless grants all
 * preparation code Responses access under operator funding until the VM stops.
 * Untrusted/public preparation requires a separate authenticated relay enforcing
 * model, request concurrency, and inference budgets before enabling this path. */
export function hostedServiceNetworkPolicy(operation: 'prepare' | 'run', options: Pick<HostedServiceWorkspaceOptions, 'apiKey' | 'approvedDomains' | 'trustedPreparation'>): NetworkPolicy {
  const allow: Record<string, NetworkPolicyRule[]> = Object.fromEntries([...new Set([...PACKAGE_DOMAINS, ...(options.approvedDomains ?? []).map(approvedDomain)])].map(domain => [domain, []]));
  if (operation === 'prepare') {
    if (options.trustedPreparation !== true) throw new HostedExecutionError('trusted_preparation_required', 'Hosted preparation is limited to operator-approved trusted workspaces.', undefined, 503);
    if (!options.apiKey?.trim() || /[\r\n]/.test(options.apiKey)) throw new HostedExecutionError('hosting_disabled', 'Hosted workspace model access is not configured.', undefined, 503);
    allow['api.openai.com'] = [
      { match: { method: ['POST'], path: { regex: '^/v1/responses(?:/compact)?$' } }, transform: [{ headers: { authorization: `Bearer ${options.apiKey}`, host: 'api.openai.com' } }] },
      { response: { statusCode: 403, body: 'This provider route is unavailable.', contentType: 'text/plain' } }
    ];
  }
  return { allow, subnets: { deny: [...PRIVATE_NETWORKS] } };
}

async function runtimeFiles(directory: string) {
  let manifest;
  try { manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')); }
  catch { throw new HostedExecutionError('missing_service_workspace_artifact', 'Build the generic service workspace artifact before enabling hosted execution.', undefined, 503); }
  if (manifest.name !== 'xentropy-service-workspace-worker' || manifest.version !== '1.0.0' || manifest.type !== 'module'
      || JSON.stringify(Object.keys(manifest.dependencies ?? {}).sort()) !== JSON.stringify(['@openai/codex', '@openai/codex-sdk'])
      || Object.values(manifest.dependencies).some(value => typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value))) {
    throw new HostedExecutionError('invalid_service_workspace_artifact', 'The hosted workspace runtime must use its pinned build artifact.', undefined, 503);
  }
  try { return await Promise.all(ARTIFACT_FILES.map(async name => ({ path: `${ROOT}/${name}`, content: await readFile(join(directory, name)), mode: 0o600 }))); }
  catch { throw new HostedExecutionError('missing_service_workspace_artifact', 'Build the complete generic service workspace artifact before enabling hosted execution.', undefined, 503); }
}

async function parseResult(value: unknown, original: ServiceWorkspaceSpec, operation: 'prepare' | 'run', apiKey?: string): Promise<Omit<HostedServiceWorkspaceResult, 'hosting'>> {
  const data = value as Partial<HostedServiceWorkspaceResult> | null;
  const record = data?.record;
  const expectedStates = operation === 'prepare' ? ['ready', 'failed', 'cancelled'] : ['passed', 'failed', 'cancelled'];
  if (!record || !expectedStates.includes(record.state) || !/^[a-f0-9-]{36}$/.test(record.id)
      || record.name !== original.name || record.instructions !== original.instructions || JSON.stringify(record.command) !== JSON.stringify(original.command)
      || typeof record.output !== 'string' || Buffer.byteLength(record.output) > 64 * 1024
      || (record.error !== undefined && (typeof record.error !== 'string' || record.error.length > 4096))
      || typeof record.startedAt !== 'string' || typeof record.finishedAt !== 'string'
      || !Number.isFinite(Date.parse(record.startedAt)) || !Number.isFinite(Date.parse(record.finishedAt)) || Date.parse(record.finishedAt) < Date.parse(record.startedAt)
      || !data?.spec || data.spec.name !== original.name || data.spec.instructions !== original.instructions || JSON.stringify(data.spec.command) !== JSON.stringify(original.command)) {
    throw new HostedExecutionError('invalid_workspace_result', 'The hosted worker returned invalid workspace evidence.');
  }
  let spec: ServiceWorkspaceSpec;
  try { spec = await validateHostedServiceSpec(data.spec); }
  catch { throw new HostedExecutionError('invalid_workspace_result', 'The hosted worker returned invalid workspace artifacts.'); }
  const scrub = (text: string) => apiKey ? text.replaceAll(apiKey, '[redacted]') : text;
  let logs: WorkspaceLog[] | undefined;
  try {
    if (record.logs !== undefined) logs = normalizeWorkspaceLogs(record.logs, scrub, apiKey ? [apiKey] : []);
    if (record.outputTruncated !== undefined && typeof record.outputTruncated !== 'boolean') throw new Error('Invalid truncation evidence.');
  } catch { throw new HostedExecutionError('invalid_workspace_result', 'The hosted worker returned invalid workspace logs.'); }
  return { record: { id: record.id, name: record.name, instructions: record.instructions, command: [...record.command], state: record.state,
    output: scrubWorkspaceOutput(record.output, record.logs, logs, scrub), ...(logs ? { logs } : {}), ...(record.outputTruncated !== undefined ? { outputTruncated: record.outputTruncated } : {}),
    ...(record.error ? { error: scrub(record.error) } : {}), startedAt: record.startedAt, finishedAt: record.finishedAt }, spec };
}

/** Auth, durable credit reservations, idempotency, and storage belong to the service caller. */
export async function runHostedServiceWorkspace(
  request: { spec: ServiceWorkspaceSpec; operation: 'prepare' | 'run'; model?: string; signal?: AbortSignal },
  options: HostedServiceWorkspaceOptions,
  createSandbox: HostedServiceSandboxFactory = params => Sandbox.create(params)
): Promise<HostedServiceWorkspaceResult> {
  if (!options.enabled) throw new HostedExecutionError('hosting_disabled', 'Hosted service workspaces are not configured.', undefined, 503);
  if (!['prepare', 'run'].includes(request.operation)) throw new HostedExecutionError('invalid_workspace_operation', 'Choose prepare or run.', undefined, 400);
  const operation = request.operation;
  if (operation === 'prepare' && options.trustedPreparation !== true) throw new HostedExecutionError('trusted_preparation_required', 'Hosted preparation is limited to operator-approved trusted workspaces.', undefined, 503);
  const model = typeof request.model === 'string' ? request.model.trim() : undefined;
  if (operation === 'prepare' && (typeof model !== 'string' || !model || model.length > 128 || /[\x00-\x1f]/.test(model))) throw new HostedExecutionError('invalid_model', 'Select an available model for workspace preparation.', undefined, 400);
  const timeout = options.timeoutMs ?? MAX_TIMEOUT;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT) throw new HostedExecutionError('invalid_workspace_timeout', 'Hosted workspace operations support at most four minutes.', undefined, 400);
  if (options.sandboxCredentials && ['token', 'teamId', 'projectId'].some(key => { const value = options.sandboxCredentials![key as keyof NonNullable<HostedServiceWorkspaceOptions['sandboxCredentials']>]; return typeof value !== 'string' || !value.trim(); })) throw new HostedExecutionError('hosting_disabled', 'Configure all sandbox credentials before hosted execution.', undefined, 503);
  request.signal?.throwIfAborted();
  const spec = await validateHostedServiceSpec(request.spec);
  const eve = operation === 'prepare' && options.preparationProvider === 'eve';
  if (eve && (!options.gatewayApiKey?.trim() || /[\r\n]/.test(options.gatewayApiKey))) throw new HostedExecutionError('hosting_disabled', 'Eve AI Gateway access is not configured.', undefined, 503);
  const networkPolicy = hostedServiceNetworkPolicy(eve ? 'run' : operation, options);
  const files = await runtimeFiles(options.artifactDirectory);
  const deadline = Date.now() + timeout;
  const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(request.signal ? [request.signal] : [])]);
  let sandbox: HostedServiceSandbox | undefined;
  let result: Omit<HostedServiceWorkspaceResult, 'hosting'> | undefined;
  let failure: unknown;
  let phase = 'sandbox_creation';
  let cleanup: 'stopped' | 'unconfirmed' = 'unconfirmed';
  try {
    signal.throwIfAborted();
    sandbox = await createSandbox({ image: 'vercel/sandbox/node:24', persistent: false, resources: { vcpus: 2 }, timeout, signal,
      networkPolicy: { allow: ['registry.npmjs.org'], subnets: { deny: [...PRIVATE_NETWORKS] } }, ...options.sandboxCredentials });
    signal.throwIfAborted();
    phase = 'provisioning';
    // The Node image starts at /vercel; create all parents idempotently.
    const directory = await sandbox.runCommand({ cmd: 'mkdir', args: ['-p', ROOT], cwd: '/vercel', signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (directory.exitCode !== 0) throw new HostedExecutionError('workspace_provisioning_failed', 'The sandbox could not create its workspace directory.');
    await sandbox.writeFiles(files, { signal });
    if (operation === 'prepare' && !eve) {
      const install = await sandbox.runCommand({ cmd: 'npm', args: ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'], cwd: ROOT, signal, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (install.exitCode !== 0) throw new HostedExecutionError('workspace_provisioning_failed', 'The sandbox could not install the pinned coding agent.');
    }
    phase = 'network_policy';
    await sandbox.update({ networkPolicy }, { signal });
    signal.throwIfAborted();
    if (eve) {
      phase = 'eve_preparation';
      result = await prepareHostedEveWorkspace(sandbox, spec, model!, options, signal, deadline);
      result = { ...await parseResult(result, spec, operation, options.gatewayApiKey), preparation: result.preparation };
    } else {
      await sandbox.writeFiles([{ path: `${ROOT}/request.json`, content: Buffer.from(JSON.stringify({ spec, operation, ...(model ? { model } : {}), deadline })), mode: 0o600 }], { signal });
      phase = 'workspace_execution';
      const command = await sandbox.runCommand({ cmd: 'node', args: [`${ROOT}/service-workspace-worker.mjs`], cwd: ROOT, signal, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (command.exitCode !== 0) throw new HostedExecutionError('workspace_worker_failed', 'The worker stopped before returning completed workspace evidence.');
      const output = await sandbox.readFileToBuffer({ path: `${ROOT}/result.json` }, { signal });
      signal.throwIfAborted();
      if (!output || output.length > MAX_RESULT_BYTES) throw new HostedExecutionError('invalid_workspace_result', 'The hosted worker returned missing or oversized workspace evidence.');
      let parsed;
      try { parsed = JSON.parse(output.toString('utf8')); }
      catch { throw new HostedExecutionError('invalid_workspace_result', 'The hosted worker returned invalid workspace evidence.'); }
      result = await parseResult(parsed, spec, operation, options.apiKey);
    }
  } catch (error) { failure = error; }
  finally {
    if (sandbox) {
      try { await sandbox.stop({ signal: AbortSignal.timeout(CLEANUP_TIMEOUT) }); cleanup = 'stopped'; }
      catch { /* The VM deadline is the cleanup backstop. Preserve uncertainty. */ }
    }
  }
  if (failure) {
    const hosting = sandbox ? { provider: 'vercel-sandbox' as const, sandboxName: sandbox.name,
      isolation: 'per-workspace-microvm' as const, persistent: false as const, cleanup } : undefined;
    if (failure instanceof HostedExecutionError) throw new HostedExecutionError(failure.code, failure.message, sandbox?.name ?? failure.sandboxName, failure.status, hosting ?? failure.hosting);
    throw new HostedExecutionError(signal.aborted ? 'hosted_workspace_aborted' : `${phase}_failed`, signal.aborted
      ? 'Hosted workspace execution was cancelled or reached its four-minute deadline.'
      : `Hosted ${phase.replaceAll('_', ' ')} failed. No completed result is claimed.`, sandbox?.name, signal.aborted ? 504 : 502, hosting);
  }
  return { ...result!, hosting: { provider: 'vercel-sandbox', sandboxName: sandbox!.name, isolation: 'per-workspace-microvm', persistent: false, cleanup } };
}
