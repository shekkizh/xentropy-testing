import { Sandbox, type NetworkPolicy } from '@vercel/sandbox';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { baseWorkflow } from '../platform/test-bench.js';
import { stageBundle, validateBundle, type WorkspaceBundle } from '../platform/workspaces.js';
import type { Workflow, StepResult } from '@xentropy/core';
import { loadComponentPackage, validateLocalObservations, type LoadedComponent, type ComponentPackage } from '@xentropy/service-core';

const ROOT = '/vercel/sandbox';
const RUN_TIMEOUT_MS = 240_000;
const CLEANUP_TIMEOUT_MS = 30_000;
// The provider currently rejects IPv6 CIDRs. Keep its supported IPv4 private
// ranges denied; exact-domain allowlists still deny other egress by default.
const PRIVATE_NETWORKS = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4'];
const CORE_MODULES = ['index.js', 'component.js', 'codex.js', 'runtime.js', 'sandbox.js', 'workflow.js', 'workspace.js', 'codex-exec.mjs', 'LICENSE', 'NOTICE'];

export interface HostedRunRecord {
  id: string; name: string; state: 'passed' | 'failed' | 'cancelled';
  provider: 'codex-cli'; model: string; startedAt: string; finishedAt: string;
  workflow: Workflow; error?: string; failedStep?: string;
  steps: Record<string, { state: string; input?: Record<string, unknown>; result?: StepResult }>;
  hosting?: { provider: 'vercel-sandbox'; sandboxName: string; isolation: 'per-run-microvm'; persistent: false; cleanup: 'stopped' | 'unconfirmed' };
}

export interface HostedComponentRecord {
  id: string; componentId: string; revision: string; model: string;
  startedAt: string; finishedAt: string; result: Omit<StepResult, 'body'> & { body: unknown };
  hosting?: HostedRunRecord['hosting'];
}

export class HostedExecutionError extends Error {
  constructor(public readonly code: string, message: string, public readonly sandboxName?: string, public readonly status?: number) { super(message); }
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
  componentCoreDirectory?: string;
  approvedRealUrls?: readonly string[];
  componentTimeoutMs?: number;
  sandboxCredentials?: { token: string; teamId: string; projectId: string };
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

async function artifactFiles(coreDirectory: string, componentExecution = false) {
  const manifest = JSON.parse(await readFile(join(coreDirectory, 'package.json'), 'utf8'));
  if (componentExecution && manifest.version !== '0.2.0-pre.1') throw new HostedExecutionError('invalid_service_core_artifact', 'Stage the pinned service core before component execution.', undefined, 400);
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

function validateHosting(model: string, options: HostedOptions) {
  if (!options.enabled || !options.apiKey?.trim()) throw new HostedExecutionError('hosting_disabled', 'Hosted Codex execution is not configured. Use the local runtime with ChatGPT or Codex login.');
  if (typeof model !== 'string' || !model.trim() || model.length > 128 || /[\x00-\x1f]/.test(model)) throw new HostedExecutionError('invalid_model', 'Select an available Codex model for this run.', undefined, 400);
}

async function executeHostedRequest<T>(request: {
  payload: Record<string, unknown>; files: Awaited<ReturnType<typeof artifactFiles>>;
  networkPolicy: NetworkPolicy; signal: AbortSignal; deadline: number;
  phase: 'workflow' | 'component'; parse: (value: unknown) => T;
}, options: HostedOptions, createSandbox: SandboxFactory): Promise<T & { hosting: NonNullable<HostedRunRecord['hosting']> }> {
  const { signal, deadline } = request;
  signal.throwIfAborted();
  let sandbox: HostedSandbox | undefined;
  let record: T | undefined;
  let failure: unknown;
  let phase = 'sandbox_creation';
  let cleanup: 'stopped' | 'unconfirmed' = 'unconfirmed';
  try {
    sandbox = await createSandbox({ persistent: false, timeout: Math.max(1, deadline - Date.now()),
      image: 'vercel/sandbox/node:24', resources: { vcpus: 2 }, signal,
      networkPolicy: { allow: ['registry.npmjs.org'], subnets: { deny: [...PRIVATE_NETWORKS] } }, ...options.sandboxCredentials });
    signal.throwIfAborted();
    phase = 'provisioning';
    // The Node image starts at /vercel; create all parents idempotently.
    const directory = await sandbox.runCommand({ cmd: 'mkdir', args: ['-p', `${ROOT}/core`], cwd: '/vercel', signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (directory.exitCode !== 0) throw new HostedExecutionError('provisioning_failed', 'The sandbox could not create its worker directory.');
    await sandbox.writeFiles(request.files, { signal });
    const install = await sandbox.runCommand({ cmd: 'npm', args: ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'], cwd: `${ROOT}/core`, signal, timeoutMs: Math.max(1, deadline - Date.now()) });
    if (install.exitCode !== 0) throw new HostedExecutionError('provisioning_failed', 'The sandbox could not install the pinned Codex runtime.');
    phase = 'network_policy';
    await sandbox.update({ networkPolicy: request.networkPolicy }, { signal });
    signal.throwIfAborted();
    await sandbox.writeFiles([{ path: `${ROOT}/request.json`, content: Buffer.from(JSON.stringify(request.payload)), mode: 0o600 }], { signal });
    phase = request.phase;
    const command = await sandbox.runCommand({ cmd: 'node', args: [`${ROOT}/worker.mjs`], cwd: ROOT, signal, timeoutMs: Math.max(1, deadline - Date.now()),
      env: { CODEX_API_KEY: options.apiKey!, CODEX_HOME: `${ROOT}/codex-home` } });
    if (command.exitCode !== 0) throw new HostedExecutionError('worker_failed', 'The Codex worker stopped before returning execution evidence.');
    const output = await sandbox.readFileToBuffer({ path: `${ROOT}/result.json` }, { signal });
    signal.throwIfAborted();
    if (!output || output.length > 4 * 1024 * 1024) throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned missing or oversized evidence.');
    let parsed: unknown;
    try { parsed = JSON.parse(output.toString('utf8')); }
    catch { throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned invalid execution evidence.'); }
    record = request.parse(parsed);
  } catch (error) { failure = error; }
  finally {
    if (sandbox) {
      try { await sandbox.stop({ signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) }); cleanup = 'stopped'; }
      catch { /* The service-side deadline remains the backstop; report uncertainty. */ }
    }
  }
  if (failure) {
    if (failure instanceof HostedExecutionError) throw new HostedExecutionError(failure.code, failure.message, failure.sandboxName ?? sandbox?.name, failure.status);
    throw new HostedExecutionError(signal.aborted ? 'hosted_run_aborted' : `${phase}_failed`, signal.aborted
      ? 'Hosted execution was cancelled or reached its execution deadline.'
      : `Hosted ${phase.replaceAll('_', ' ')} failed. No completed run is claimed.`, sandbox?.name, signal.aborted ? 504 : undefined);
  }
  return { ...record!, hosting: { provider: 'vercel-sandbox', sandboxName: sandbox!.name, isolation: 'per-run-microvm', persistent: false, cleanup } };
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
  return executeHostedRequest({ payload: { bundle, model: request.model.trim(), deadline }, files, networkPolicy, signal, deadline, phase: 'workflow', parse(value) {
    const parsed = value as HostedRunRecord;
    if (!['passed', 'failed', 'cancelled'].includes(parsed.state) || parsed.provider !== 'codex-cli' || !parsed.id || !parsed.steps) throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned invalid workflow evidence.');
    return parsed;
  } }, options, createSandbox);
}

// Messages are fixed here so provider output and credentials cannot become an API error.
const componentErrors: Record<string, { status: number; message: string }> = {
  invalid_component: { status: 400, message: 'The component package does not match its contract.' },
  invalid_input: { status: 400, message: 'Input does not match component contract.' },
  unknown_scenario: { status: 400, message: 'Unknown scenario.' },
  legacy_scenario: { status: 400, message: 'This scenario needs typed local observations before it can run.' },
  invalid_observations: { status: 400, message: 'Local observations do not match the environment schema.' },
  invalid_output: { status: 502, message: 'Response does not match component contract.' },
  simulation_failed: { status: 502, message: 'Codex did not produce a valid response.' },
  hosted_run_aborted: { status: 504, message: 'Hosted execution was cancelled or reached its execution deadline.' },
  component_failed: { status: 502, message: 'Hosted component execution failed. No completed result is claimed.' }
};

function componentError(code: string, status = componentErrors[code].status) {
  return new HostedExecutionError(code, componentErrors[code].message, undefined, status);
}

function componentRecord(value: unknown, component: LoadedComponent, model: string): HostedComponentRecord {
  const parsed = value as HostedComponentRecord & { error?: { code?: unknown; status?: unknown } };
  if (parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error.code === 'string'
      && Object.hasOwn(componentErrors, parsed.error.code)) {
    const code = parsed.error.code;
    const status = code === 'simulation_failed' && parsed.error.status === 504 ? 504 : componentErrors[code].status;
    throw componentError(code, status);
  }
  const result = parsed?.result;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string' || !parsed.id
      || parsed.componentId !== component.definition.id || parsed.revision !== component.revision || parsed.model !== model
      || typeof parsed.startedAt !== 'string' || typeof parsed.finishedAt !== 'string'
      || !Number.isFinite(Date.parse(parsed.startedAt)) || !Number.isFinite(Date.parse(parsed.finishedAt))
      || Date.parse(parsed.finishedAt) < Date.parse(parsed.startedAt)
      || !result || !isJsonValue(result.body) || !Number.isInteger(result.status) || !component.responses.get(result.status)?.(result.body)
      || result.trace?.source !== 'codex' || result.trace.component !== component.definition.id
      || result.trace.revision !== component.revision || result.trace.version !== component.definition.version) {
    throw new HostedExecutionError('invalid_worker_result', 'The Codex worker returned invalid component evidence.');
  }
  // Preserve the runtime response body, including contracts with scalar/array bodies.
  return { id: parsed.id, componentId: parsed.componentId, revision: parsed.revision, model: parsed.model,
    startedAt: parsed.startedAt, finishedAt: parsed.finishedAt,
    result: { status: result.status, body: result.body, trace: result.trace } };
}

export function isJsonValue(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || seen.has(value) || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) return false;
  seen.add(value);
  const valid = (Array.isArray(value) ? [...value] : Object.values(value)).every(child => isJsonValue(child, seen));
  seen.delete(value);
  return valid;
}

/** Run one component operation in an ephemeral sandbox. Admission and persistence
 * belong to the service caller; real-service routing is never available here. */
export async function runHostedComponent(
  request: { component: ComponentPackage; model: string; input: unknown; scenario?: string; signal?: AbortSignal },
  options: HostedOptions,
  createSandbox: SandboxFactory = params => Sandbox.create(params)
): Promise<HostedComponentRecord> {
  validateHosting(request.model, options);
  request.signal?.throwIfAborted();
  let component: LoadedComponent;
  try { component = loadComponentPackage(request.component); }
  catch { throw componentError('invalid_component'); }
  let input: unknown;
  try { input = structuredClone(request.input); }
  catch { throw componentError('invalid_input'); }
  if (!isJsonValue(input) || !component.input(input)) throw componentError('invalid_input');
  const scenario = request.scenario;
  if (scenario !== undefined) {
    if (typeof scenario !== 'string' || !Object.hasOwn(component.definition.scenarios ?? {}, scenario)) throw componentError('unknown_scenario');
    const observations = component.definition.scenarios![scenario].observations;
    if (observations === undefined) throw componentError('legacy_scenario');
    try { validateLocalObservations(component, observations); }
    catch { throw componentError('invalid_observations'); }
  }
  // Do not upload optional routing or unselected documents. Keep the revision of
  // the original loaded package as provenance for this immutable invocation.
  const definition = structuredClone(component.definition);
  delete definition.real;
  const pkg = { definition, documents: Object.fromEntries(component.documents.map(document => [document.path, document.text])) };
  const model = request.model.trim();
  const timeoutMs = options.componentTimeoutMs ?? RUN_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > RUN_TIMEOUT_MS) throw new HostedExecutionError('invalid_timeout', 'Component execution timeout must be between one second and four minutes.', undefined, 400);
  const deadline = Date.now() + timeoutMs;
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(request.signal ? [request.signal] : [])]);
  const payload = { kind: 'component', component: pkg, revision: component.revision, model, input, ...(scenario !== undefined ? { scenario } : {}), deadline };
  // Serialization must succeed before the first billable allocation (for example,
  // a permissive input schema must still reject cyclic/non-JSON request bodies).
  try {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) throw new Error('Request is too large');
    const decoded = JSON.parse(serialized);
    if (!Object.hasOwn(decoded, 'input') || !component.input(decoded.input)) throw new Error('Invalid JSON input');
  } catch { throw componentError('invalid_input'); }
  if (!options.componentCoreDirectory) throw new HostedExecutionError('missing_service_core_artifact', 'Provide the separately staged service core directory.', undefined, 400);
  const files = await artifactFiles(options.componentCoreDirectory, true);
  return executeHostedRequest({ payload, files, networkPolicy: { allow: ['api.openai.com'], subnets: { deny: [...PRIVATE_NETWORKS] } },
    signal, deadline, phase: 'component', parse: value => componentRecord(value, component, model) }, options, createSandbox);
}
