import Fastify, { type FastifyRequest } from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { loadComponentPackage, validateLocalObservations, type ExecutionMetadata, type ComponentPackage } from '@xentropy/service-core';
import { runHostedComponent, isJsonValue, HostedExecutionError, type HostedOptions, type HostedComponentRecord } from '../hosting/vercel.js';
import { runHostedServiceWorkspace, validateHostedServiceSpec, type HostedServiceWorkspaceOptions, type HostedServiceWorkspaceResult } from '../hosting/service-workspace.js';
import type { ServiceWorkspaceSpec, ServiceRecord } from '../platform/service-workspaces.js';
import { planCatalog, servicePlan } from './plans.js';
import { credentialHash, ServiceStore, type ServiceAccount, type ServiceCall, type ServiceData, type StoredServiceWorkspace } from './store.js';

class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) { super(message); }
}
type Executor = (request: Parameters<typeof runHostedComponent>[0], options: HostedOptions) => Promise<HostedComponentRecord>;
type WorkspaceExecutor = (request: Parameters<typeof runHostedServiceWorkspace>[0], options: HostedServiceWorkspaceOptions) => Promise<HostedServiceWorkspaceResult>;
export interface ServiceOptions {
  directory: string; hosted: HostedOptions; executor?: Executor;
  workspaces?: HostedServiceWorkspaceOptions; workspaceExecutor?: WorkspaceExecutor;
  browserOrigins?: readonly string[]; allowLocalBrowserOrigins?: boolean;
  maxConcurrent?: number; maxDailyCalls?: number; allowedModels?: readonly string[]; now?: () => Date;
}
const period = (at: string) => at.slice(0, 7);
const day = (at: string) => at.slice(0, 10);
const PACKAGE_BYTES = 16 * 1024;
const INPUT_BYTES = 8 * 1024;
const CALL_TIMEOUT_MS = 90_000;
const WORKSPACE_TIMEOUT_MS = 240_000;
const WORKSPACE_BODY_BYTES = 16 * 1024 * 1024;
const workspacePath = (path: string) => /^\/v1\/workspaces(?:\/|$)/.test(path);
const browserPath = (path: string) => workspacePath(path) || ['/v1/capabilities', '/v1/subscription', '/v1/usage'].includes(path);
function approvedBrowserOrigins(options: ServiceOptions) {
  return new Set((options.browserOrigins ?? []).map(value => {
    let url;
    try { url = new URL(value); } catch { throw new Error('Browser origins must be exact HTTPS origins.'); }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (value !== url.origin || url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && local && options.allowLocalBrowserOrigins))) {
      throw new Error('Browser origins must be exact HTTPS origins; localhost HTTP requires the explicit development option.');
    }
    return value;
  }));
}
function workspaceFor(account: ServiceAccount, id: string): StoredServiceWorkspace {
  const workspace = Object.hasOwn(account.workspaces, id) ? account.workspaces[id] : undefined;
  if (!workspace) throw new ServiceError(404, 'workspace_not_found', 'Unknown workspace.');
  return workspace;
}
function checkPilotSchema(schema: unknown): void {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
  const node = schema as Record<string, unknown>;
  if (['pattern', 'patternProperties', '$id', '$ref', '$dynamicRef', '$recursiveRef'].some(key => Object.hasOwn(node, key))) throw new ServiceError(400, 'unsupported_free_schema', 'Free schemas must be inline and cannot use regular expressions, schema IDs, or references.');
  for (const key of ['properties', '$defs', 'definitions', 'dependentSchemas']) {
    const children = node[key];
    if (children && typeof children === 'object' && !Array.isArray(children)) Object.values(children).forEach(checkPilotSchema);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) if (Array.isArray(node[key])) (node[key] as unknown[]).forEach(checkPilotSchema);
  for (const key of ['items', 'additionalProperties', 'unevaluatedProperties', 'propertyNames', 'contains', 'if', 'then', 'else', 'not', 'additionalItems', 'unevaluatedItems', 'contentSchema']) {
    if (Array.isArray(node[key])) (node[key] as unknown[]).forEach(checkPilotSchema); else checkPilotSchema(node[key]);
  }
}
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
const endpoint = (id: string, revision: string) => `/v1/components/${id}/revisions/${revision}`;
function descriptor(id: string, revision: string, component: ComponentPackage) {
  return { id, revision, version: component.definition.version, operation: component.definition.operation,
    scenarios: Object.keys(component.definition.scenarios ?? {}), execution: 'simulate',
    invoke: `${endpoint(id, revision)}/invoke`, native: `${endpoint(id, revision)}/native${component.definition.operation.path}` };
}
function usageView(call: ServiceCall) {
  return { id: call.id, componentId: call.componentId, revision: call.revision, model: call.model,
    ...(call.workspaceId ? { workspaceId: call.workspaceId, operation: call.operation } : {}),
    startedAt: call.startedAt, finishedAt: call.finishedAt ?? null, state: call.state,
    durationMs: call.durationMs ?? null, admittedCalls: 1,
    inferenceUsage: (call.record?.result.trace.execution as ExecutionMetadata | undefined)?.usage ?? null,
    cleanup: call.record?.hosting?.cleanup ?? call.workspaceResult?.hosting.cleanup ?? null, errorCode: call.error?.code ?? null };
}
function publicFailure(error: unknown) {
  if (error instanceof HostedExecutionError) return { status: error.status ?? 502, code: error.code, message: error.message };
  return { status: 502, code: 'execution_failed', message: 'The worker did not return completed component evidence.' };
}

export async function createService(options: ServiceOptions) {
  const browserOrigins = approvedBrowserOrigins(options);
  const store = await ServiceStore.open(options.directory);
  const app = Fastify({ logger: false, bodyLimit: PACKAGE_BYTES, requestTimeout: WORKSPACE_TIMEOUT_MS + 30_000 });
  const now = options.now ?? (() => new Date());
  const executor = options.executor ?? runHostedComponent;
  const workspaceExecutor = options.workspaceExecutor ?? runHostedServiceWorkspace;
  const maxConcurrent = options.maxConcurrent ?? 1;
  const maxDailyCalls = options.maxDailyCalls ?? 10;
  const allowedModels = new Set(options.allowedModels ?? []);
  if (!Number.isInteger(maxDailyCalls) || maxDailyCalls < 1 || maxDailyCalls > 1_000) { await store.close(); throw new Error('Service daily call budget must be between 1 and 1000.'); }
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100) { await store.close(); throw new Error('Service concurrency must be between 1 and 100.'); }
  const controllers = new Set<AbortController>();
  const pending = new Set<Promise<unknown>>();
  const workspaceControls = new Map<string, { controller: AbortController; done?: Promise<unknown> }>();
  let closing = false;
  function accountFor(request: FastifyRequest): ServiceAccount {
    const token = /^Bearer (xent_s_[A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
    const hash = credentialHash(token ?? '');
    const account = store.snapshot().accounts.find(account => {
      const expected = Buffer.from(account.credentialHash);
      const supplied = Buffer.from(hash);
      return expected.length === supplied.length && timingSafeEqual(expected, supplied);
    });
    if (!token || !account) throw new ServiceError(401, 'unauthorized', 'Provide an operator-issued service bearer credential.');
    return account;
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const path = request.url.split('?')[0];
    if (browserPath(path)) reply.header('vary', 'Origin');
    if (request.headers.origin) {
      if (!browserPath(path) || !browserOrigins.has(request.headers.origin)) throw new ServiceError(403, 'unexpected_origin', 'This browser origin is not approved for this endpoint.');
      if (!['GET', 'POST', 'OPTIONS'].includes(request.method)) throw new ServiceError(403, 'cors_method', 'Browser calls support GET, POST, and OPTIONS only.');
      reply.header('access-control-allow-origin', request.headers.origin);
    }
    if (request.method === 'OPTIONS' && browserPath(path)) {
      const method = request.headers['access-control-request-method'];
      const headers = request.headers['access-control-request-headers'];
      if ((method !== undefined && !['GET', 'POST', 'OPTIONS'].includes(String(method)))
          || (headers !== undefined && String(headers).split(',').some(header => !['authorization', 'content-type', 'idempotency-key'].includes(header.trim().toLowerCase())))) {
        throw new ServiceError(403, 'cors_preflight', 'The browser request uses unsupported methods or headers.');
      }
      reply.header('access-control-allow-methods', 'GET, POST, OPTIONS').header('access-control-allow-headers', 'Authorization, Content-Type, Idempotency-Key');
      return reply.code(204).send();
    }
    if (!['/v1/plans', '/v1/capabilities'].includes(path)) accountFor(request);
  });
  for (const path of ['/v1/workspaces', '/v1/workspaces/*', '/v1/capabilities', '/v1/subscription', '/v1/usage']) app.options(path, async (_request, reply) => reply.code(204).send());
  app.get('/v1/plans', async () => planCatalog());
  app.get('/v1/capabilities', async () => ({ available: !closing && options.hosted.enabled && Boolean(options.hosted.apiKey?.trim()) && allowedModels.size > 0,
    service: 'component-sandbox', auth: 'operator-issued-bearer', provider: 'codex-cli', sandboxProvider: 'vercel',
    isolation: 'per-invocation-microvm', persistentSimulationState: false, billingActive: false,
    subscriptions: 'coming-soon', models: [...allowedModels], configurationOnly: true,
    storage: 'single-process-persistent-volume', limits: { seconds: CALL_TIMEOUT_MS / 1000, packageBytes: PACKAGE_BYTES, inputBytes: INPUT_BYTES, concurrent: maxConcurrent, dailyCalls: maxDailyCalls },
    serviceWorkspaces: { available: !closing && Boolean(options.workspaces?.enabled), prepareAvailable: !closing && Boolean(options.workspaces?.enabled && options.workspaces.trustedPreparation && options.workspaces.apiKey?.trim()) && allowedModels.size > 0,
      execution: 'bounded-native-workflow', path: '/v1/workspaces', seconds: WORKSPACE_TIMEOUT_MS / 1000, cleanupSeconds: 30, maxFiles: 500, maxFileBytes: 8 * 1024 * 1024,
      maxInstructionsBytes: 256 * 1024, requestBytes: WORKSPACE_BODY_BYTES, schemasRequired: false, publicPorts: false, persistentProcesses: false,
      persistentArtifacts: true, configurationOnly: true, modelRequiredFor: 'prepare', browserOrigins: [...browserOrigins] } }));
  app.get('/v1/subscription', async request => {
    const account = accountFor(request);
    const data = store.snapshot();
    const month = period(now().toISOString());
    const plan = servicePlan(account.plan);
    const calls = data.calls.filter(call => call.accountId === account.id && period(call.startedAt) === month);
    const dailyCalls = data.calls.filter(call => call.accountId === account.id && day(call.startedAt) === day(now().toISOString())).length;
    return { accountId: account.id, status: 'free-pilot', subscriptions: 'coming-soon', billingActive: false, plan, period: month,
      admittedCalls: calls.length, remainingCalls: Math.max(0, plan.monthlyCalls - calls.length),
      dailyCalls, remainingDailyCalls: Math.max(0, plan.dailyCalls - dailyCalls),
      activeCalls: data.calls.filter(call => call.accountId === account.id && call.state === 'running').length,
      executionFunding: 'operator-funded-invite-only-pilot' };
  });
  app.get<{ Querystring: { limit?: string; before?: string } }>('/v1/usage', async request => {
    const account = accountFor(request);
    const limit = Number(request.query.limit ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ServiceError(400, 'invalid_limit', 'Usage limit must be between 1 and 100.');
    const calls = store.snapshot().calls.filter(call => call.accountId === account.id).reverse();
    const cursor = request.query.before ? calls.findIndex(call => call.id === request.query.before) : -1;
    if (request.query.before && cursor < 0) throw new ServiceError(400, 'invalid_cursor', 'Unknown usage cursor.');
    const page = calls.slice(cursor + 1, cursor + 1 + limit);
    return { records: page.map(usageView), nextCursor: calls.length > cursor + 1 + page.length ? page.at(-1)?.id : null, billingActive: false };
  });
  app.get('/v1/components', async request => {
    const account = accountFor(request);
    return Object.entries(account.components).map(([id, component]) => descriptor(id, component.latest, component.revisions[component.latest]));
  });
  app.get<{ Params: { id: string } }>('/v1/components/:id', async request => {
    const account = accountFor(request);
    const component = Object.hasOwn(account.components, request.params.id) ? account.components[request.params.id] : undefined;
    if (!component) throw new ServiceError(404, 'component_not_found', 'Unknown component.');
    return { ...descriptor(request.params.id, component.latest, component.revisions[component.latest]),
      revisions: Object.keys(component.revisions) };
  });
  app.post<{ Body: ComponentPackage }>('/v1/components', async (request, reply) => {
    const account = accountFor(request);
    if (Buffer.byteLength(JSON.stringify(request.body) ?? '') > PACKAGE_BYTES) throw new ServiceError(413, 'package_limit', 'Free component packages are limited to 16 KiB, including contract and documents.');
    const definition = request.body?.definition;
    checkPilotSchema(definition?.operation?.inputSchema);
    Object.values(definition?.operation?.responses ?? {}).forEach(checkPilotSchema);
    checkPilotSchema(definition?.environment?.schema);
    let loaded;
    try { loaded = loadComponentPackage(request.body); }
    catch { throw new ServiceError(400, 'invalid_component', 'Component package does not match the contract/context format.'); }
    const path = loaded.definition.operation.path;
    if (!/^\/[A-Za-z0-9_~./-]*$/.test(path) || path.includes('//') || path.split('/').some(segment => segment === '.' || segment === '..')) throw new ServiceError(400, 'invalid_operation_path', 'Use a literal operation path with URL-safe segments and no query or fragment.');
    const pkg = { definition: loaded.definition, documents: Object.fromEntries(loaded.documents.map(document => [document.path, document.text])) };
    await store.update(data => {
      const target = data.accounts.find(value => value.id === account.id)!;
      const id = loaded.definition.id;
      const previous = Object.hasOwn(target.components, id) ? target.components[id] : undefined;
      const component = previous ?? { latest: loaded.revision, revisions: {} };
      component.revisions[loaded.revision] ??= pkg;
      component.latest = loaded.revision;
      target.components[id] = component;
    });
    return reply.code(201).send(descriptor(loaded.definition.id, loaded.revision, pkg));
  });

  async function admit(request: FastifyRequest, account: ServiceAccount, fingerprint: string, controller: AbortController,
    fields: Pick<ServiceCall, 'componentId' | 'revision' | 'model' | 'kind' | 'workspaceId' | 'operation'>,
    preflight: (data: ServiceData) => void, reserve?: (data: ServiceData, call: ServiceCall) => void) {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) throw new ServiceError(400, 'invalid_idempotency_key', 'Send an 8–128 character Idempotency-Key.');
    return store.update(data => {
      const existing = data.calls.find(call => call.accountId === account.id && call.key === key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new ServiceError(409, 'idempotency_conflict', 'This key already identifies a different request.');
        if (existing.state === 'running') throw new ServiceError(409, 'execution_in_progress', 'This request is still running. Retry the same key after it completes.');
        return { existing: true, call: existing };
      }
      if (closing || controller.signal.aborted) throw new ServiceError(409, 'execution_cancelled', 'The request was cancelled before admission.');
      preflight(data);
      const current = data.accounts.find(value => value.id === account.id)!;
      const plan = servicePlan(current.plan);
      const startedAt = now().toISOString();
      if (data.calls.filter(call => call.accountId === account.id && period(call.startedAt) === period(startedAt)).length >= plan.monthlyCalls) throw new ServiceError(429, 'monthly_limit', 'The account has reached its monthly admission limit.');
      const running = data.calls.filter(call => call.state === 'running');
      if (running.length >= maxConcurrent || running.filter(call => call.accountId === account.id).length >= plan.concurrency) throw new ServiceError(429, 'concurrency_limit', 'The service or account has reached its concurrency limit.', 60);
      const daily = data.calls.filter(call => day(call.startedAt) === day(startedAt));
      const retryTomorrow = Math.max(1, Math.ceil((Date.parse(`${day(startedAt)}T00:00:00Z`) + 86_400_000 - Date.parse(startedAt)) / 1000));
      if (daily.length >= maxDailyCalls) throw new ServiceError(429, 'service_daily_limit', 'The shared free-service daily budget has been exhausted.', retryTomorrow);
      if (daily.filter(call => call.accountId === account.id).length >= plan.dailyCalls) throw new ServiceError(429, 'daily_limit', 'The account has reached its free daily limit.', retryTomorrow);
      const recent = data.calls.filter(call => call.accountId === account.id && Date.parse(call.startedAt) > Date.parse(startedAt) - 60_000);
      if (recent.length >= plan.callsPerMinute) throw new ServiceError(429, 'rate_limit', 'Free execution allows one admitted call per minute.', 60);
      const call: ServiceCall = { id: randomUUID(), accountId: account.id, key, fingerprint, ...fields, startedAt, state: 'running' };
      data.calls.push(call);
      reserve?.(data, call);
      return { existing: false, call };
    });
  }
  function approvedModel(model: string) {
    if (allowedModels.size === 0) throw new ServiceError(503, 'model_access_not_configured', 'The operator must approve a model before free execution.');
    if (!allowedModels.has(model)) throw new ServiceError(400, 'model_not_allowed', 'Select a model approved for the free pilot.');
  }
  async function invoke(request: FastifyRequest, params: { id: string; revision: string }, data: { input: unknown; model: unknown; scenario?: unknown }, controller: AbortController, nativePath?: string) {
    if (closing) throw new ServiceError(503, 'service_stopping', 'The service is stopping.');
    const account = accountFor(request);
    const published = Object.hasOwn(account.components, params.id) ? account.components[params.id] : undefined;
    const component = published && Object.hasOwn(published.revisions, params.revision) ? published.revisions[params.revision] : undefined;
    if (!component) throw new ServiceError(404, 'revision_not_found', 'Unknown component revision.');
    if (nativePath !== undefined && `/${nativePath}` !== component.definition.operation.path) throw new ServiceError(404, 'operation_not_found', 'Path does not match the published operation.');
    if (typeof data.model !== 'string' || !data.model.trim() || data.model.length > 128 || /[\x00-\x1f]/.test(data.model)) throw new ServiceError(400, 'invalid_model', 'Select a Codex-compatible model.');
    if (data.scenario !== undefined && typeof data.scenario !== 'string') throw new ServiceError(400, 'invalid_scenario', 'Scenario must be a preset name.');
    const model = data.model.trim();
    const scenario = data.scenario as string | undefined;
    const loaded = loadComponentPackage(component);
    if (!isJsonValue(data.input)) throw new ServiceError(400, 'invalid_input', 'Provide a finite JSON input value.');
    if (Buffer.byteLength(JSON.stringify(data.input)) > INPUT_BYTES) throw new ServiceError(413, 'input_limit', 'Free request input is limited to 8 KiB.');
    if (!loaded.input(data.input)) throw new ServiceError(400, 'invalid_input', 'Input does not match the component contract.');
    const preset = scenario === undefined ? undefined : Object.hasOwn(loaded.definition.scenarios ?? {}, scenario) ? loaded.definition.scenarios![scenario] : undefined;
    if (scenario !== undefined && !preset) throw new ServiceError(400, 'unknown_scenario', 'Unknown scenario.');
    if (preset && preset.observations === undefined) throw new ServiceError(400, 'legacy_scenario', 'Select a scenario with typed local observations.');
    try { validateLocalObservations(loaded, preset?.observations); }
    catch { throw new ServiceError(400, 'invalid_observations', 'Local observations do not match the component contract.'); }
    const fingerprint = credentialHash(canonical({ id: params.id, revision: params.revision, model, scenario: scenario ?? null, input: data.input }));
    const call = await admit(request, account, fingerprint, controller, { kind: 'component', componentId: params.id, revision: params.revision, model }, () => {
      if (!options.hosted.enabled || !options.hosted.apiKey?.trim()) throw new ServiceError(503, 'hosting_disabled', 'Configure operator model access and sandbox credentials before execution.');
      approvedModel(model);
    });
    if (call.existing) {
      if (call.call.error) throw new ServiceError(call.call.error.status, call.call.error.code, call.call.error.message);
      return { callId: call.call.id, replayed: true, ...call.call.record! };
    }
    const started = Date.now();
    {
        let record: HostedComponentRecord | undefined;
        let failure: ReturnType<typeof publicFailure> | undefined;
        try { record = await executor({ component, input: data.input, model, scenario, signal: controller.signal }, { ...options.hosted, componentTimeoutMs: CALL_TIMEOUT_MS }); }
        catch (error) { failure = controller.signal.aborted ? { status: 504, code: 'hosted_run_aborted', message: 'Execution was cancelled or reached its deadline.' } : publicFailure(error); }
        // Keep storage failures distinct from worker failures. The reservation
        // remains durable; stop admitting new work until the operator recovers.
        try {
          await store.update(data => {
            const entry = data.calls.find(value => value.id === call.call.id)!;
            entry.state = failure ? 'failed' : 'completed'; entry.finishedAt = now().toISOString(); entry.durationMs = Date.now() - started;
            if (failure) entry.error = failure; else entry.record = record;
          });
        } catch {
          closing = true;
          throw new ServiceError(503, 'result_persistence_failed', 'Execution ended but its evidence could not be persisted. The service stopped admissions; inspect provider evidence before recovery.');
        }
        if (failure) throw new ServiceError(failure.status, failure.code, failure.message);
        return { callId: call.call.id, replayed: false, ...record! };
    }
  }
  async function tracked<T>(request: FastifyRequest, work: (tracking: { controller: AbortController; done?: Promise<unknown> }) => Promise<T>, timeoutMs?: number): Promise<T> {
    // Track the entire admission wait as well as worker execution. Shutdown must
    // not release the ledger lock while an admitted request can still write it.
    const controller = new AbortController();
    const tracking: { controller: AbortController; done?: Promise<unknown> } = { controller };
    controllers.add(controller);
    const abort = () => controller.abort();
    const timer = timeoutMs === undefined ? undefined : setTimeout(abort, timeoutMs);
    request.raw.once('aborted', abort);
    request.raw.socket?.once('close', abort);
    if (request.raw.aborted || request.raw.socket?.destroyed) controller.abort();
    const operation = Promise.resolve().then(() => work(tracking));
    tracking.done = operation;
    pending.add(operation);
    try { return await operation; }
    finally {
      pending.delete(operation); controllers.delete(controller);
      if (timer) clearTimeout(timer);
      request.raw.removeListener('aborted', abort); request.raw.socket?.removeListener('close', abort);
    }
  }
  const trackedInvoke = (request: FastifyRequest, params: { id: string; revision: string }, data: { input: unknown; model: unknown; scenario?: unknown }, nativePath?: string) =>
    tracked(request, ({ controller }) => invoke(request, params, data, controller, nativePath));

  app.get('/v1/workspaces', async request => Object.values(accountFor(request).workspaces).map(workspace => workspace.record));
  app.get<{ Params: { id: string } }>('/v1/workspaces/:id', async request => workspaceFor(accountFor(request), request.params.id).record);
  app.get<{ Params: { id: string } }>('/v1/workspaces/:id/export', async request => workspaceFor(accountFor(request), request.params.id).spec);
  app.post<{ Body: ServiceWorkspaceSpec }>('/v1/workspaces', { bodyLimit: WORKSPACE_BODY_BYTES }, async (request, reply) => {
    const record = await tracked(request, async ({ controller }) => {
      if (closing) throw new ServiceError(503, 'service_stopping', 'The service is stopping.');
      const account = accountFor(request);
      let spec: ServiceWorkspaceSpec;
      try { spec = await validateHostedServiceSpec(request.body); }
      catch { throw new ServiceError(400, 'invalid_service_workspace', 'Provide valid workspace instructions, command, and files within the workspace limits.'); }
      return store.update(data => {
        if (closing || controller.signal.aborted) throw new ServiceError(409, 'execution_cancelled', 'The request was cancelled before creation.');
        const record: ServiceRecord = { id: randomUUID(), name: spec.name, instructions: spec.instructions, command: [...spec.command!], state: 'draft', output: '' };
        data.accounts.find(value => value.id === account.id)!.workspaces[record.id] = { record, spec };
        return record;
      });
    });
    return reply.code(201).send(record);
  });
  async function executeWorkspace(request: FastifyRequest, id: string, operation: 'prepare' | 'run', model: string | undefined,
    tracking: { controller: AbortController; done?: Promise<unknown> }) {
    const { controller } = tracking;
    const account = accountFor(request);
    workspaceFor(account, id);
    const controlKey = `${account.id}:${id}`;
    const releaseControl = () => { if (workspaceControls.get(controlKey) === tracking) workspaceControls.delete(controlKey); };
    // The workspace changes after preparation/run. Retrying the same operation
    // key must replay the saved result, rather than fingerprinting those changes.
    const fingerprint = credentialHash(canonical({ kind: 'workspace', workspaceId: id, operation, model: model ?? null }));
    const call = await admit(request, account, fingerprint, controller, { kind: 'workspace', workspaceId: id, operation, ...(model ? { model } : {}) }, data => {
      if (!options.workspaces?.enabled) throw new ServiceError(503, 'hosting_disabled', 'Hosted service workspaces are not configured.');
      if (operation === 'prepare') {
        if (!options.workspaces.trustedPreparation) throw new ServiceError(503, 'preparation_disabled', 'The operator must enable trusted-code workspace preparation.');
        if (!options.workspaces.apiKey?.trim()) throw new ServiceError(503, 'hosting_disabled', 'Hosted workspace model access is not configured.');
        approvedModel(model!);
      }
      const workspace = workspaceFor(data.accounts.find(value => value.id === account.id)!, id);
      if (['preparing', 'running'].includes(workspace.record.state)) throw new ServiceError(409, 'workspace_busy', 'This workspace already has an active operation.');
    }, (data, call) => {
      const record = workspaceFor(data.accounts.find(value => value.id === account.id)!, id).record;
      record.state = operation === 'prepare' ? 'preparing' : 'running'; record.startedAt = call.startedAt; record.output = '';
      delete record.error; delete record.finishedAt;
      // Register cancellation in the same admission turn as the busy state;
      // there must not be a persisted running record without its controller.
      workspaceControls.set(controlKey, tracking);
    }).catch(error => { releaseControl(); throw error; });
    if (call.existing) {
      if (call.call.error) throw new ServiceError(call.call.error.status, call.call.error.code, call.call.error.message);
      return { callId: call.call.id, replayed: true, ...call.call.workspaceResult! };
    }
    const started = Date.now();
    let result: HostedServiceWorkspaceResult | undefined;
    let failure: ServiceCall['error'];
    try {
      const spec = workspaceFor(store.snapshot().accounts.find(value => value.id === account.id)!, id).spec;
      controller.signal.throwIfAborted();
      const completed = await workspaceExecutor({ spec, operation, model, signal: controller.signal }, { ...options.workspaces!, timeoutMs: Math.min(options.workspaces?.timeoutMs ?? WORKSPACE_TIMEOUT_MS, WORKSPACE_TIMEOUT_MS) });
      controller.signal.throwIfAborted();
      const savedSpec = await validateHostedServiceSpec(completed.spec);
      if (savedSpec.name !== spec.name || savedSpec.instructions !== spec.instructions || canonical(savedSpec.command) !== canonical(spec.command)
          || !(operation === 'prepare' ? ['ready', 'failed', 'cancelled'] : ['passed', 'failed', 'cancelled']).includes(completed.record.state)
          || typeof completed.record.output !== 'string') throw new Error('Invalid workspace result.');
      controller.signal.throwIfAborted();
      const scrub = (text: string) => options.workspaces?.apiKey ? text.replaceAll(options.workspaces.apiKey, '[redacted]') : text;
      const record: ServiceRecord = { id, name: savedSpec.name, instructions: savedSpec.instructions, command: [...savedSpec.command!],
        state: completed.record.state, output: scrub(completed.record.output), startedAt: call.call.startedAt, finishedAt: now().toISOString(),
        ...(typeof completed.record.error === 'string' ? { error: scrub(completed.record.error) } : {}) };
      result = { record, spec: savedSpec, hosting: completed.hosting };
    } catch {
      failure = controller.signal.aborted
        ? { status: 504, code: 'hosted_workspace_aborted', message: 'Hosted workspace execution was cancelled or reached its deadline.' }
        : { status: 502, code: 'workspace_execution_failed', message: 'The hosted worker did not return completed workspace evidence.' };
    }
    try {
      await store.update(data => {
        const entry = data.calls.find(value => value.id === call.call.id)!;
        entry.state = failure ? 'failed' : 'completed'; entry.finishedAt = now().toISOString(); entry.durationMs = Date.now() - started;
        const workspace = workspaceFor(data.accounts.find(value => value.id === account.id)!, id);
        if (failure) {
          entry.error = failure;
          workspace.record.state = controller.signal.aborted ? 'cancelled' : 'failed'; workspace.record.error = failure.message;
          workspace.record.finishedAt = entry.finishedAt;
        } else {
          // Ledger evidence is immutable even when the live workspace is later
          // prepared or run again. Do not alias its record or spec in memory.
          entry.workspaceResult = structuredClone(result);
          workspace.record = result!.record; workspace.spec = result!.spec;
        }
      });
    } catch {
      closing = true;
      throw new ServiceError(503, 'result_persistence_failed', 'Execution ended but its evidence could not be persisted. The service stopped admissions; inspect provider evidence before recovery.');
    } finally { releaseControl(); }
    if (failure) throw new ServiceError(failure.status, failure.code, failure.message);
    return { callId: call.call.id, replayed: false, ...result! };
  }
  for (const operation of ['prepare', 'run'] as const) app.post<{ Params: { id: string }; Body: { model?: unknown } }>(`/v1/workspaces/:id/${operation}`, { bodyLimit: WORKSPACE_BODY_BYTES }, async (request, reply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)
        || Object.keys(request.body).some(key => operation !== 'prepare' || key !== 'model')) throw new ServiceError(400, 'invalid_request', operation === 'prepare' ? 'Provide the selected model for preparation.' : 'Run accepts an empty object.');
    const selected = request.body.model;
    if (operation === 'prepare' && (typeof selected !== 'string' || !selected.trim() || selected.length > 128 || /[\x00-\x1f]/.test(selected))) throw new ServiceError(400, 'invalid_model', 'Select a Codex-compatible model for preparation.');
    const result = await tracked(request, tracking => executeWorkspace(request, request.params.id, operation, typeof selected === 'string' ? selected.trim() : undefined, tracking), WORKSPACE_TIMEOUT_MS);
    return reply.header('x-xentropy-call-id', result.callId).header('x-xentropy-replayed', String(result.replayed)).send(result);
  });
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/workspaces/:id/cancel', { bodyLimit: WORKSPACE_BODY_BYTES }, async request => {
    const account = accountFor(request);
    workspaceFor(account, request.params.id);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length) throw new ServiceError(400, 'invalid_request', 'Cancel accepts an empty object.');
    const control = workspaceControls.get(`${account.id}:${request.params.id}`);
    if (control) { control.controller.abort(); await control.done?.catch(() => {}); }
    return workspaceFor(store.snapshot().accounts.find(value => value.id === account.id)!, request.params.id).record;
  });
  app.post<{ Params: { id: string; revision: string }; Body: { input: unknown; model: string; scenario?: string } }>('/v1/components/:id/revisions/:revision/invoke', async (request, reply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || !Object.hasOwn(request.body, 'input') || Object.keys(request.body).some(key => !['input', 'model', 'scenario'].includes(key))) throw new ServiceError(400, 'invalid_request', 'Provide input, model, and optional scenario.');
    const record = await trackedInvoke(request, request.params, request.body);
    return reply.header('x-xentropy-call-id', record.callId).header('x-xentropy-replayed', String(record.replayed)).send(record);
  });
  app.post<{ Params: { id: string; revision: string; '*': string } }>('/v1/components/:id/revisions/:revision/native/*', async (request, reply) => {
    const record = await trackedInvoke(request, request.params, { input: request.body, model: request.headers['x-xentropy-model'], scenario: request.headers['x-xentropy-scenario'] }, request.params['*']);
    return reply.header('x-xentropy-call-id', record.callId).header('x-xentropy-replayed', String(record.replayed))
      .header('x-xentropy-source', record.result.trace.source).header('x-xentropy-revision', record.revision)
      .type('application/json').code(record.result.status).send(JSON.stringify(record.result.body));
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError) { if (error.retryAfter) reply.header('retry-after', error.retryAfter); return reply.code(error.status).send({ code: error.code, error: error.message }); }
    if ((error as { statusCode?: number }).statusCode === 413) return reply.code(413).send({ code: 'body_limit', error: workspacePath(request.url.split('?')[0]) ? 'Workspace request bodies are limited to 16 MiB.' : 'Free request bodies are limited to 16 KiB.' });
    if ((error as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ code: 'invalid_request', error: 'Provide a valid JSON request.' });
    return reply.code(500).send({ code: 'service_error', error: 'The control plane could not persist or serve this operation.' });
  });
  app.addHook('preClose', async () => { closing = true; for (const controller of controllers) controller.abort(); await Promise.allSettled([...pending]); });
  app.addHook('onClose', async () => store.close());
  return app;
}
