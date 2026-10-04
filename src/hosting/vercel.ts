import { Sandbox, type NetworkPolicy } from '@vercel/sandbox';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { baseWorkflow } from '../platform/test-bench.js';
import { stageBundle, validateBundle, type WorkspaceBundle } from '../platform/workspaces.js';
import type { Workflow, StepResult } from '@xentropy/core';

const ROOT = '/vercel/sandbox';
const RUN_TIMEOUT_MS = 240_000;
const CLEANUP_TIMEOUT_MS = 30_000;
const PRIVATE_NETWORKS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '::/128', '::1/128', 'fc00::/7', 'fe80::/10', 'ff00::/8'];
const CORE_MODULES = ['index.js', 'component.js', 'codex.js', 'runtime.js', 'sandbox.js', 'workflow.js', 'workspace.js', 'codex-exec.mjs', 'LICENSE', 'NOTICE'];

export interface HostedRunRecord {
  id: string; name: string; state: 'passed' | 'failed' | 'cancelled';
  provider: 'codex-cli'; model: string; startedAt: string; finishedAt: string;
  workflow: Workflow; error?: string; failedStep?: string;
  steps: Record<string, { state: string; input?: Record<string, unknown>; result?: StepResult }>;
  hosting?: { provider: 'vercel-sandbox'; sandboxName: string; isolation: 'per-run-microvm'; persistent: false; cleanup: 'stopped' | 'unconfirmed' };
}

export class HostedExecutionError extends Error {
  constructor(public readonly code: string, message: string, public readonly sandboxName?: string) { super(message); }
}

// Narrow transport seam for lifecycle tests; production uses the official SDK.
export interface HostedSandbox {
  name: string;
  mkDir(path: string, options?: { signal?: AbortSignal }): Promise<void>;
  writeFiles(files: { path: string; content: Uint8Array; mode?: number }[], options?: { signal?: AbortSignal }): Promise<void>;
  runCommand(params: { cmd: string; args: string[]; cwd: string; env?: Record<string, string>; signal?: AbortSignal; timeoutMs?: number }): Promise<{ exitCode: number }>;
  update(params: { networkPolicy: NetworkPolicy }, options?: { signal?: AbortSignal }): Promise<void>;
  readFileToBuffer(file: { path: string }, options?: { signal?: AbortSignal }): Promise<Buffer | null>;
  stop(options?: { signal?: AbortSignal }): Promise<unknown>;
}
export type SandboxFactory = (options: NonNullable<Parameters<typeof Sandbox.create>[0]>) => Promise<HostedSandbox>;
export interface HostedOptions {
  enabled: boolean;
  // Only the deployment operator supplies this. Never accept credentials in a
  // workspace bundle or copy a user's cached Codex/ChatGPT authentication.
  apiKey?: string;
  coreDirectory: string;
  approvedRealUrls?: readonly string[];
}

export function hostedSandboxConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.XENTROPY_HOSTED_SANDBOX === 'vercel' && Boolean(env.CODEX_API_KEY?.trim());
}

function realUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port
      || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')
      || /\.(localhost|local|internal|invalid|test)$/.test(url.hostname)) {
    throw new HostedExecutionError('invalid_real_url', 'Hosted real services require approved public HTTPS URLs on port 443 without credentials.');
  }
  return url;
}

export function executionNetworkPolicy(bundle: WorkspaceBundle, approvedRealUrls: readonly string[]): NetworkPolicy {
  const approved = new Set(approvedRealUrls.map(value => realUrl(value).href));
  const domains = new Set(['api.openai.com']);
  for (const step of bundle.workflow.steps) {
    if (step.mode === 'simulate') continue;
    const value = bundle.components.find(component => component.definition.id === step.component)?.definition.real?.url;
    if (!value) throw new HostedExecutionError('missing_real_url', 'A hosted real-service step has no endpoint.');
    const url = realUrl(value);
    if (!approved.has(url.href)) throw new HostedExecutionError('unapproved_real_url', 'A real-service endpoint is not in the deployment operator’s approved URL list.');
    domains.add(url.hostname);
  }
  return { allow: [...domains], subnets: { deny: [...PRIVATE_NETWORKS] } };
}

async function artifactFiles(coreDirectory: string) {
  const manifest = JSON.parse(await readFile(join(coreDirectory, 'package.json'), 'utf8'));
  const expected = ['@openai/codex', '@openai/codex-sdk', 'ajv'];
  if (manifest.name !== '@xentropy/core' || manifest.type !== 'module'
      || JSON.stringify(Object.keys(manifest.dependencies ?? {}).sort()) !== JSON.stringify(expected)) {
    throw new HostedExecutionError('invalid_core_artifact', 'Stage the installed public @xentropy/core package before enabling hosted execution.');
  }
  const dependencies = Object.fromEntries(expected.map(name => {
    const value = manifest.dependencies[name];
    if (typeof value !== 'string' || !/^[~^]?\d+\.\d+\.\d+$/.test(value)) throw new HostedExecutionError('invalid_core_dependency', 'Core dependencies must have explicit release versions.');
    return [name, value.replace(/^[~^]/, '')];
  }));
  const files = await Promise.all(CORE_MODULES.map(async name => ({
    path: `${ROOT}/core/${name}`, content: await readFile(join(coreDirectory, name)), mode: name.endsWith('.mjs') ? 0o755 : 0o600
  })));
  files.push({ path: `${ROOT}/core/package.json`, content: Buffer.from(JSON.stringify({ ...manifest, dependencies })), mode: 0o600 });
  files.push({ path: `${ROOT}/worker.mjs`, content: await readFile(new URL('./worker.mjs', import.meta.url)), mode: 0o600 });
  return files;
}

/** Optional, authenticated private-alpha runner. The caller owns access checks,
 * admission limits and persistence. This never enables public execution itself. */
export async function runHostedWorkflow(
  request: { bundle: WorkspaceBundle; model: string; signal?: AbortSignal },
  options: HostedOptions,
  createSandbox: SandboxFactory = params => Sandbox.create(params)
): Promise<HostedRunRecord> {
  if (!options.enabled || !options.apiKey?.trim()) throw new HostedExecutionError('hosting_disabled', 'Hosted Codex execution is not configured. Use the local runtime with ChatGPT or Codex login.');
  validateBundle(request.bundle);
  if (request.bundle.workflow.steps.length > 4) throw new HostedExecutionError('hosted_step_limit', 'Hosted alpha supports at most four steps per run.');
  if (typeof request.model !== 'string' || !request.model.trim() || request.model.length > 128 || /[\x00-\x1f]/.test(request.model)) throw new HostedExecutionError('invalid_model', 'Select an available Codex model for this run.');
  request.signal?.throwIfAborted();
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  const signal = AbortSignal.any([AbortSignal.timeout(RUN_TIMEOUT_MS), ...(request.signal ? [request.signal] : [])]);
  const bundle = structuredClone(request.bundle);
  bundle.workflow = baseWorkflow(bundle.workflow);
  const networkPolicy = executionNetworkPolicy(bundle, options.approvedRealUrls ?? []);
  // The same platform validation runs before allocating a billable microVM.
  const validation = await mkdtemp(join(tmpdir(), 'xentropy-hosted-validation-'));
  try { await stageBundle(validation, bundle); }
  finally { await rm(validation, { recursive: true, force: true }); }
  const files = await artifactFiles(options.coreDirectory);
  signal.throwIfAborted();
  let sandbox: HostedSandbox | undefined;
  let record: HostedRunRecord | undefined;
  let failure: unknown;
  let phase = 'sandbox_creation';
  let cleanup: 'stopped' | 'unconfirmed' = 'unconfirmed';
  try {
    sandbox = await createSandbox({ persistent: false, timeout: Math.max(1, deadline - Date.now()),
      image: 'vercel/sandbox/node:24', resources: { vcpus: 2 }, signal,
      networkPolicy: { allow: ['registry.npmjs.org'], subnets: { deny: [...PRIVATE_NETWORKS] } } });
    phase = 'provisioning';
    await sandbox.mkDir(`${ROOT}/core`, { signal });
    await sandbox.writeFiles(files, { signal });
    const install = await sandbox.runCommand({ cmd: 'npm', args: ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'], cwd: `${ROOT}/core`, signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (install.exitCode !== 0) throw new HostedExecutionError('provisioning_failed', 'The sandbox could not install the pinned Codex runtime.');
    phase = 'network_policy';
    await sandbox.update({ networkPolicy }, { signal });
    await sandbox.writeFiles([{ path: `${ROOT}/request.json`, content: Buffer.from(JSON.stringify({ bundle, model: request.model.trim(), deadline })), mode: 0o600 }], { signal });
    phase = 'workflow';
    const command = await sandbox.runCommand({ cmd: 'node', args: [`${ROOT}/worker.mjs`], cwd: ROOT, signal, timeoutMs: Math.max(1, deadline - Date.now()),
      env: { CODEX_API_KEY: options.apiKey, CODEX_HOME: `${ROOT}/codex-home` } });
    if (command.exitCode !== 0) throw new HostedExecutionError('worker_failed', 'The Codex worker stopped before returning workflow evidence.');
    const output = await sandbox.readFileToBuffer({ path: `${ROOT}/result.json` }, { signal });
    if (!output || output.length > 4 * 1024 * 1024) throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned missing or oversized evidence.');
    const parsed = JSON.parse(output.toString('utf8')) as HostedRunRecord;
    if (!['passed', 'failed', 'cancelled'].includes(parsed.state) || parsed.provider !== 'codex-cli' || !parsed.id || !parsed.steps) throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned invalid workflow evidence.');
    record = parsed;
  } catch (error) { failure = error; }
  finally {
    if (sandbox) {
      try { await sandbox.stop({ signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) }); cleanup = 'stopped'; }
      catch { /* The service-side deadline remains the backstop; report uncertainty. */ }
    }
  }
  if (failure) {
    if (failure instanceof HostedExecutionError) throw failure;
    throw new HostedExecutionError(signal.aborted ? 'hosted_run_aborted' : `${phase}_failed`, signal.aborted
      ? 'Hosted execution was cancelled or reached its four-minute deadline.'
      : `Hosted ${phase.replaceAll('_', ' ')} failed. No completed run is claimed.`, sandbox?.name);
  }
  return { ...record!, hosting: { provider: 'vercel-sandbox', sandboxName: sandbox!.name, isolation: 'per-run-microvm', persistent: false, cleanup } };
}
