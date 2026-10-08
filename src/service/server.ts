import { clerkIssuer, createClerkServiceAuthenticator, type ClerkServiceAuthentication } from './auth.js';
import Fastify, { type FastifyRequest } from 'fastify';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { runHostedServiceWorkspace, validateHostedServiceSpec, type HostedServiceWorkspaceOptions, type HostedServiceWorkspaceResult } from '../hosting/service-workspace.js';
import { normalizeWorkspaceLogs, scrubWorkspaceOutput, type ServiceWorkspaceFile, type ServiceWorkspaceSpec, type ServiceRecord } from '../platform/service-workspaces.js';
import { CREDIT_CHARGE_POLICY, creditPricing, modelCreditTariffs, planCatalog, runCreditTariff, servicePlan } from './plans.js';
import { HostedExecutionError } from '../hosting/errors.js';
import { creditBalance, credentialHash, ServiceStore, type ServiceAccount, type ServiceCall, type ServiceData, type StoredServiceWorkspace } from './store.js';
import { RUN_OUTCOMES, runAnalytics, runDetail, runOutcome, runSummary } from './history.js';
import { activeAgentGrant, agentGrant, AgentAuthorizations, AgentAuthorizationError, authenticatedAgent, safeActor, safeAgent, type AgentScope, type ServiceActor } from './agent-auth.js';

class ServiceError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) { super(message); }
}
type WorkspaceExecutor = (request: Parameters<typeof runHostedServiceWorkspace>[0], options: HostedServiceWorkspaceOptions) => Promise<HostedServiceWorkspaceResult>;
export interface ServiceOptions {
  directory: string;
  databaseUrl?: string;
  databaseSchema?: string;
  clerk?: ClerkServiceAuthentication;
  agentApprovalOrigin?: string;
  workspaces: HostedServiceWorkspaceOptions; workspaceExecutor?: WorkspaceExecutor;
  browserOrigins?: readonly string[]; allowLocalBrowserOrigins?: boolean;
  maxConcurrent?: number; allowedModels?: readonly string[]; now?: () => Date;
  modelCreditRates?: Readonly<Record<string, number>>; runCreditMicroUsd?: number;
}
const period = (at: string) => at.slice(0, 7);
const CONTROL_BODY_BYTES = 16 * 1024;
const WORKSPACE_TIMEOUT_MS = 240_000;
const WORKSPACE_BODY_BYTES = 16 * 1024 * 1024;
const workspacePath = (path: string) => /^\/v1\/workspaces(?:\/|$)/.test(path);
const browserPath = (path: string) => workspacePath(path) || /^\/v1\/(runs|agents|agent-authorizations)(?:\/|$)/.test(path) || ['/v1/capabilities', '/v1/subscription', '/v1/usage', '/v1/analytics', '/v1/agent'].includes(path);
function historyQuery(query: Record<string, unknown>, allowed: string[]) {
  if (Object.entries(query).some(([key, value]) => !allowed.includes(key) || typeof value !== 'string' || !value.length)) {
    throw new ServiceError(400, 'invalid_query', 'Use supported history filters with one nonempty value each.');
  }
  for (const name of ['workspaceId', 'before']) if (query[name] !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(query[name] as string)) {
    throw new ServiceError(400, 'invalid_query', `Use a valid ${name}.`);
  }
}
function appendLifecycleEvent(call: ServiceCall, at: string, type: string, message: string) {
  call.events = [...(call.events ?? []), { at, type, message }].slice(-32);
}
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
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
function usageView(call: ServiceCall) {
  return { id: call.id, model: call.model, actor: safeActor(call.actor),
    workspaceId: call.workspaceId, operation: call.operation,
    startedAt: call.startedAt, finishedAt: call.finishedAt ?? null, state: call.state,
    durationMs: call.durationMs ?? null, admittedCalls: 1,
    inferenceUsage: call.workspaceResult?.preparation?.usage ?? null, preparation: call.workspaceResult?.preparation ?? null, charge: call.charge,
    cleanup: (call.workspaceResult?.hosting ?? call.failureHosting)?.cleanup ?? null,
    sandboxName: (call.workspaceResult?.hosting ?? call.failureHosting)?.sandboxName ?? null, errorCode: call.error?.code ?? null };
}
export async function createService(options: ServiceOptions) {
  const browserOrigins = approvedBrowserOrigins(options);
  const clerkAuthenticate = options.clerk ? createClerkServiceAuthenticator(options.clerk) : undefined;
  const approvalOrigin = options.agentApprovalOrigin;
  if (approvalOrigin !== undefined && (!clerkAuthenticate || !browserOrigins.has(approvalOrigin) || !options.clerk?.authorizedParties.includes(approvalOrigin))) throw new Error('Agent approval requires Clerk and an exact approved browser origin.');
  const tariffs = modelCreditTariffs(options.modelCreditRates);
  const runRate = runCreditTariff(options.runCreditMicroUsd);
  const allowedModels = new Set(options.allowedModels ?? []);
  const preparationKey = options.workspaces.preparationProvider === 'eve' ? options.workspaces.gatewayApiKey : options.workspaces.apiKey;
  const provider = options.workspaces.preparationProvider === 'eve' ? 'eve' : 'codex-cli';
  const prepareRates = tariffs.filter(rate => allowedModels.has(rate.model));
  const pricing = creditPricing(prepareRates, runRate);
  const store = await ServiceStore.open(options.directory, { databaseUrl: options.databaseUrl, schema: options.databaseSchema });
  const app = Fastify({ logger: false, bodyLimit: CONTROL_BODY_BYTES, requestTimeout: WORKSPACE_TIMEOUT_MS + 30_000 });
  const now = options.now ?? (() => new Date());
  const agentAuthorizations = new AgentAuthorizations(store, now);
  const workspaceExecutor = options.workspaceExecutor ?? runHostedServiceWorkspace;
  const maxConcurrent = options.maxConcurrent ?? 1;
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 100) { await store.close(); throw new Error('Service concurrency must be between 1 and 100.'); }
  const controllers = new Set<AbortController>();
  const pending = new Set<Promise<unknown>>();
  const workspaceControls = new Map<string, { controller: AbortController; done?: Promise<unknown>; operation: 'prepare' | 'run' }>();
  let closing = false;
  type Principal = { type: 'human' | 'operator'; accountId: string } | { type: 'agent'; accountId: string; agentId: string };
  const authenticatedPrincipals = new WeakMap<FastifyRequest, Principal>();
  function requiredAgentScopes(request: FastifyRequest): AgentScope[] {
    const path = request.routeOptions.url;
    if (request.method === 'GET' && ['/v1/agent', '/v1/workspaces', '/v1/workspaces/:id', '/v1/workspaces/:id/files', '/v1/runs', '/v1/runs/:id', '/v1/analytics', '/v1/usage', '/v1/subscription'].includes(path ?? '')) return ['workspaces:read'];
    if (request.method === 'POST') {
      if (path === '/v1/workspaces') return ['workspaces:write'];
      if (path === '/v1/workspaces/:id/run') return ['workspaces:run'];
      if (path === '/v1/workspaces/:id/prepare') return ['workspaces:prepare'];
      if (path === '/v1/workspaces/:id/cancel') return ['workspaces:run', 'workspaces:prepare'];
    }
    throw new ServiceError(403, 'human_required', 'This operation requires a signed-in human account.');
  }
  function accountFor(request: FastifyRequest, data = store.snapshot()): ServiceAccount {
    const principal = authenticatedPrincipals.get(request);
    const account = data.accounts.find(account => account.id === principal?.accountId);
    if (!account) throw new ServiceError(401, 'unauthorized', clerkAuthenticate ? 'Sign in with Clerk to use remote execution.' : 'Provide an operator-issued service bearer credential.');
    if (principal?.type === 'agent') {
      const grant = agentGrant(account, principal.agentId);
      if (!activeAgentGrant(grant, now())) throw new ServiceError(401, 'agent_access_inactive', 'This agent credential is expired or revoked.');
      if (!requiredAgentScopes(request).some(scope => grant.scopes.includes(scope))) throw new ServiceError(403, 'insufficient_scope', 'The agent is not approved for this operation.');
    }
    return account;
  }
  function humanAccount(request: FastifyRequest) {
    if (authenticatedPrincipals.get(request)?.type !== 'human') throw new ServiceError(403, 'human_required', 'Sign in with Clerk to manage agent access.');
    return accountFor(request);
  }
  function actorFor(request: FastifyRequest, data: ServiceData): ServiceActor {
    const account = accountFor(request, data), principal = authenticatedPrincipals.get(request)!;
    return principal.type === 'agent' ? { type: 'agent', agentId: principal.agentId, name: account.agents![principal.agentId].name } : { type: 'human' };
  }
  async function authenticateAccount(request: FastifyRequest) {
    if (/^Bearer xent_a_/.test(request.headers.authorization ?? '')) {
      const match = authenticatedAgent(store.snapshot(), request.headers.authorization, now());
      if (!match) throw new ServiceError(401, 'invalid_agent_credential', 'Provide an active agent credential.');
      authenticatedPrincipals.set(request, { type: 'agent', accountId: match.account.id, agentId: match.grant.id });
      accountFor(request);
      return;
    }
    if (clerkAuthenticate) {
      const identity = await clerkAuthenticate(request.headers.authorization);
      if (!identity) throw new ServiceError(401, 'unauthorized', 'Sign in with Clerk to use remote execution.');
      const account = await store.accountForIdentity(identity);
      authenticatedPrincipals.set(request, { type: 'human', accountId: account.id });
      return;
    }
    const token = /^Bearer (xent_s_[A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
    const hash = credentialHash(token ?? '');
    const account = store.snapshot().accounts.find(account => {
      if (account.identity || !account.credentialHash) return false;
      const expected = Buffer.from(account.credentialHash);
      const supplied = Buffer.from(hash);
      return expected.length === supplied.length && timingSafeEqual(expected, supplied);
    });
    if (!token || !account) throw new ServiceError(401, 'unauthorized', 'Provide an operator-issued service bearer credential.');
    authenticatedPrincipals.set(request, { type: 'operator', accountId: account.id });
  }
  const authorizationRates = new Map<string, { at: number; count: number }>();
  function authorizationRate(request: FastifyRequest, kind: 'create' | 'poll' | 'lookup', accountId = '') {
    const at = now().getTime(), key = `${kind}:${accountId}:${request.ip}`, limit = kind === 'poll' ? 120 : 10;
    for (const [key, value] of authorizationRates) if (value.at <= at - 60_000) authorizationRates.delete(key);
    const value = authorizationRates.get(key) ?? { at, count: 0 };
    if (value.count >= limit || (authorizationRates.size >= 10000 && !authorizationRates.has(key))) throw new ServiceError(429, 'authorization_rate_limit', 'Wait before requesting agent authorization again.', 60);
    value.count++; authorizationRates.set(key, value);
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
    const anonymousAuthorization = request.method === 'POST' && ['/v1/agent-authorizations', '/v1/agent-authorizations/:id/poll'].includes(request.routeOptions.url ?? '');
    if (!anonymousAuthorization && !['/v1/plans', '/v1/capabilities'].includes(path)) await authenticateAccount(request);
  });
  for (const path of ['/v1/workspaces', '/v1/workspaces/*', '/v1/capabilities', '/v1/subscription', '/v1/usage', '/v1/runs', '/v1/runs/*', '/v1/analytics', '/v1/agent', '/v1/agents', '/v1/agents/*', '/v1/agent-authorizations', '/v1/agent-authorizations/*']) app.options(path, async (_request, reply) => reply.code(204).send());
  app.get('/v1/plans', async () => ({ ...planCatalog(prepareRates, runRate), ...(clerkAuthenticate ? { assignment: 'clerk-self-service' } : {}) }));
  app.get('/v1/capabilities', async () => ({ available: !closing && options.workspaces.enabled && (Boolean(runRate) || Boolean(options.workspaces.trustedPreparation && preparationKey?.trim() && prepareRates.length)),
    service: 'native-workspaces', auth: clerkAuthenticate ? 'clerk-session' : 'operator-issued-bearer', authentication: options.clerk ? { mode: 'clerk', publishableKey: options.clerk.publishableKey, issuer: clerkIssuer(options.clerk.publishableKey) } : { mode: 'operator-issued-bearer' }, provider, sandboxProvider: 'vercel',
    isolation: 'per-workspace-microvm', persistentProcesses: false, billingActive: false,
    subscriptions: { free: 'available', paid: 'coming-soon' }, models: [...allowedModels], pricing, chargePolicy: CREDIT_CHARGE_POLICY, configurationOnly: true,
    agentAuthorization: { supported: Boolean(clerkAuthenticate), registrationAvailable: Boolean(clerkAuthenticate && approvalOrigin), approvalOrigin: approvalOrigin ?? null, requestExpiresInSeconds: 600, maxGrantDays: 30 },
    storage: store.storage, limits: { seconds: WORKSPACE_TIMEOUT_MS / 1000, requestBytes: WORKSPACE_BODY_BYTES, concurrent: maxConcurrent },
    serviceWorkspaces: { available: !closing && Boolean(options.workspaces?.enabled && runRate), prepareAvailable: !closing && Boolean(options.workspaces?.enabled && options.workspaces.trustedPreparation && preparationKey?.trim()) && prepareRates.length > 0,
      execution: 'bounded-native-workflow', path: '/v1/workspaces', seconds: WORKSPACE_TIMEOUT_MS / 1000, cleanupSeconds: 30, maxFiles: 500, maxFileBytes: 8 * 1024 * 1024,
      maxInstructionsBytes: 256 * 1024, requestBytes: WORKSPACE_BODY_BYTES, schemasRequired: false, publicPorts: false, persistentProcesses: false,
      persistentArtifacts: true, configurationOnly: true, modelRequiredFor: 'prepare', browserOrigins: [...browserOrigins] } }));
  app.post('/v1/agent-authorizations', async (request, reply) => {
    if (!approvalOrigin || !clerkAuthenticate) throw new ServiceError(503, 'agent_enrollment_unavailable', 'Agent enrollment is not configured.');
    if (closing) throw new ServiceError(503, 'service_stopping', 'The service is stopping.');
    authorizationRate(request, 'create');
    return reply.code(201).send(await agentAuthorizations.create(request.body, approvalOrigin));
  });
  app.post<{ Params: { id: string } }>('/v1/agent-authorizations/:id/poll', async request => {
    authorizationRate(request, 'poll');
    if (request.body !== undefined && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) throw new ServiceError(400, 'invalid_request', 'Polling accepts an empty object.');
    return agentAuthorizations.poll(request.params.id, request.headers.authorization);
  });
  app.get<{ Querystring: { userCode?: string } }>('/v1/agent-authorizations', async request => {
    const account = humanAccount(request); authorizationRate(request, 'lookup', account.id); historyQuery(request.query, ['userCode']);
    return agentAuthorizations.lookup(account, request.query.userCode);
  });
  app.post<{ Params: { id: string } }>('/v1/agent-authorizations/:id/approve', async request => agentAuthorizations.approve(humanAccount(request).id, request.params.id, request.body));
  app.post<{ Params: { id: string } }>('/v1/agent-authorizations/:id/deny', async request => agentAuthorizations.deny(humanAccount(request).id, request.params.id, request.body));
  app.get('/v1/agents', async request => Object.values(humanAccount(request).agents ?? {}).map(safeAgent));
  app.post<{ Params: { id: string } }>('/v1/agents/:id/revoke', async request => agentAuthorizations.revoke(humanAccount(request).id, request.params.id, request.body));
  app.get('/v1/agent', async request => {
    const account = accountFor(request), principal = authenticatedPrincipals.get(request)!;
    if (principal.type !== 'agent') throw new ServiceError(403, 'agent_required', 'Use the agent credential to inspect its grant.');
    return safeAgent(account.agents![principal.agentId]);
  });
  app.get('/v1/subscription', async request => {
    const account = accountFor(request);
    const data = store.snapshot();
    const month = period(now().toISOString());
    const plan = servicePlan(account.plan);
    const calls = data.calls.filter(call => call.accountId === account.id && period(call.startedAt) === month);
    return { accountId: account.id, status: 'active', subscriptions: { free: 'available', paid: 'coming-soon' }, billingActive: false, plan, period: month,
      admittedCalls: calls.length, credits: creditBalance(data, account, month), chargePolicy: CREDIT_CHARGE_POLICY,
      activeCalls: data.calls.filter(call => call.accountId === account.id && call.state === 'running').length,
      executionFunding: 'operator-funded-free-subscription', accountProvisioning: clerkAuthenticate ? 'clerk-self-service' : 'operator-issued' };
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
  app.get<{ Querystring: { limit?: string; before?: string; workspaceId?: string; operation?: string; outcome?: string } }>('/v1/runs', async request => {
    const account = accountFor(request), query = request.query;
    historyQuery(query, ['limit', 'before', 'workspaceId', 'operation', 'outcome']);
    const limit = Number(query.limit ?? 20);
    if (!/^[0-9]+$/.test(query.limit ?? '20') || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new ServiceError(400, 'invalid_limit', 'History limit must be between 1 and 100.');
    if (query.operation !== undefined && !['prepare', 'run'].includes(query.operation)) throw new ServiceError(400, 'invalid_operation', 'Operation must be prepare or run.');
    if (query.outcome !== undefined && !RUN_OUTCOMES.some(value => value === query.outcome)) throw new ServiceError(400, 'invalid_outcome', 'Use a supported execution outcome.');
    if (query.workspaceId !== undefined) workspaceFor(account, query.workspaceId);
    const calls = store.snapshot().calls.filter(call => call.accountId === account.id
      && (!query.workspaceId || call.workspaceId === query.workspaceId)
      && (!query.operation || call.operation === query.operation)
      && (!query.outcome || runOutcome(call) === query.outcome)).reverse();
    const cursor = query.before ? calls.findIndex(call => call.id === query.before) : -1;
    if (query.before && cursor < 0) throw new ServiceError(400, 'invalid_cursor', 'Unknown history cursor for these filters.');
    const page = calls.slice(cursor + 1, cursor + 1 + limit);
    return { records: page.map(call => runSummary(call, account)), nextCursor: calls.length > cursor + 1 + page.length ? page.at(-1)!.id : null };
  });
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/v1/runs/:id', async request => {
    const account = accountFor(request);
    historyQuery(request.query, []);
    const call = store.snapshot().calls.find(call => call.accountId === account.id && call.id === request.params.id);
    if (!call) throw new ServiceError(404, 'run_not_found', 'Unknown run.');
    return runDetail(call, account);
  });
  app.get<{ Querystring: { days?: string; workspaceId?: string } }>('/v1/analytics', async request => {
    const account = accountFor(request), query = request.query;
    historyQuery(query, ['days', 'workspaceId']);
    const days = query.days === 'all' ? null : Number(query.days ?? 30);
    if (days !== null && (!/^[0-9]+$/.test(query.days ?? '30') || !Number.isInteger(days) || days < 1 || days > 365)) throw new ServiceError(400, 'invalid_days', 'Days must be all or an integer between 1 and 365.');
    if (query.workspaceId !== undefined) workspaceFor(account, query.workspaceId);
    const from = days === null ? null : new Date(now().getTime() - days * 86_400_000).toISOString();
    const calls = store.snapshot().calls.filter(call => call.accountId === account.id
      && (!query.workspaceId || call.workspaceId === query.workspaceId) && (from === null || call.startedAt >= from));
    return runAnalytics(calls, account, days, from);
  });
  async function admit(request: FastifyRequest, account: ServiceAccount, fingerprint: string, controller: AbortController,
    fields: Pick<ServiceCall, 'model' | 'workspaceId' | 'operation'>, creditRateVersion: string | undefined,
    preflight: (data: ServiceData) => void, reserve?: (data: ServiceData, call: ServiceCall) => void) {
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{8,128}$/.test(key)) throw new ServiceError(400, 'invalid_idempotency_key', 'Send an 8–128 character Idempotency-Key.');
    return store.update(data => {
      const actor = actorFor(request, data);
      const existing = data.calls.find(call => call.accountId === account.id && call.key === key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new ServiceError(409, 'idempotency_conflict', 'This key already identifies a different request.');
        if (existing.state === 'running') throw new ServiceError(409, 'execution_in_progress', 'This request is still running. Retry the same key after it completes.');
        return { existing: true, call: existing };
      }
      if (closing || controller.signal.aborted) throw new ServiceError(409, 'execution_cancelled', 'The request was cancelled before admission.');
      preflight(data);
      const current = data.accounts.find(value => value.id === account.id)!;
      const startedAt = now().toISOString();
      const rate = fields.operation === 'run' ? runRate : prepareRates.find(rate => rate.model === fields.model);
      if (!rate) throw new ServiceError(503, 'credit_rate_not_configured', 'The operator must publish a credit tariff for this operation before execution.');
      if (creditRateVersion !== undefined && creditRateVersion !== rate.rateVersion) throw new ServiceError(409, 'credit_price_changed', 'The operation credit price changed. Refresh the published tariff before submitting a new operation.');
      const balance = creditBalance(data, current, period(startedAt));
      if (rate.amountMicroUsd > balance.remainingMicroUsd) throw new ServiceError(402, 'credits_exhausted', 'This operation exceeds the remaining monthly simulation credits. Credits reset at the next UTC calendar month; no overage is charged.');
      if (data.calls.filter(call => call.state === 'running').length >= maxConcurrent) throw new ServiceError(503, 'service_busy', 'All shared workers are busy. Retry this request later.', 1);
      const charge = { amountMicroUsd: rate.amountMicroUsd, rateVersion: rate.rateVersion, period: period(startedAt) };
      const call: ServiceCall = { id: randomUUID(), accountId: account.id, key, fingerprint, ...fields, charge, startedAt, state: 'running', actor };
      data.calls.push(call);
      reserve?.(data, call);
      return { existing: false, call };
    });
  }
  function approvedModel(model: string) {
    if (allowedModels.size === 0) throw new ServiceError(503, 'model_access_not_configured', 'The operator must approve a model before free execution.');
    if (!allowedModels.has(model)) throw new ServiceError(400, 'model_not_allowed', 'Select a model approved for the free subscription.');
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
  app.get('/v1/workspaces', async request => Object.values(accountFor(request).workspaces).map(workspace => workspace.record));
  app.get<{ Params: { id: string } }>('/v1/workspaces/:id', async request => workspaceFor(accountFor(request), request.params.id).record);
  app.get<{ Params: { id: string }; Reply: { files: ServiceWorkspaceFile[] } }>('/v1/workspaces/:id/files', async request => ({
    files: workspaceFor(accountFor(request), request.params.id).spec.files,
  }));
  app.post<{ Body: ServiceWorkspaceSpec }>('/v1/workspaces', { bodyLimit: WORKSPACE_BODY_BYTES }, async (request, reply) => {
    const record = await tracked(request, async ({ controller }) => {
      if (closing) throw new ServiceError(503, 'service_stopping', 'The service is stopping.');
      const account = accountFor(request);
      let spec: ServiceWorkspaceSpec;
      try { spec = await validateHostedServiceSpec(request.body); }
      catch { throw new ServiceError(400, 'invalid_service_workspace', 'Provide valid workspace instructions, command, and files within the workspace limits.'); }
      return store.update(data => {
        const createdBy = actorFor(request, data);
        if (closing || controller.signal.aborted) throw new ServiceError(409, 'execution_cancelled', 'The request was cancelled before creation.');
        const record: ServiceRecord = { id: randomUUID(), name: spec.name, instructions: spec.instructions, command: [...spec.command!], state: 'draft', output: '', createdBy };
        data.accounts.find(value => value.id === account.id)!.workspaces[record.id] = { record, spec };
        return record;
      });
    });
    return reply.code(201).send(record);
  });
  async function executeWorkspace(request: FastifyRequest, id: string, operation: 'prepare' | 'run', model: string | undefined,
    tracking: { controller: AbortController; done?: Promise<unknown> }, creditRateVersion?: string) {
    const { controller } = tracking;
    const account = accountFor(request);
    workspaceFor(account, id);
    const controlKey = `${account.id}:${id}`;
    const releaseControl = () => { if (workspaceControls.get(controlKey) === tracking) workspaceControls.delete(controlKey); };
    // The workspace changes after preparation/run. Retrying the same operation
    // key must replay the saved result, rather than fingerprinting those changes.
    const fingerprint = credentialHash(canonical({ workspaceId: id, operation, model: model ?? null }));
    const call = await admit(request, account, fingerprint, controller, { workspaceId: id, operation, ...(model ? { model } : {}) }, creditRateVersion, data => {
      if (!options.workspaces?.enabled) throw new ServiceError(503, 'hosting_disabled', 'Hosted service workspaces are not configured.');
      if (operation === 'prepare') {
        if (!options.workspaces.trustedPreparation) throw new ServiceError(503, 'preparation_disabled', 'The operator must enable trusted-code workspace preparation.');
        if (!preparationKey?.trim()) throw new ServiceError(503, 'hosting_disabled', 'Hosted workspace model access is not configured.');
        approvedModel(model!);
      }
      const workspace = workspaceFor(data.accounts.find(value => value.id === account.id)!, id);
      if (['preparing', 'running'].includes(workspace.record.state)) throw new ServiceError(409, 'workspace_busy', 'This workspace already has an active operation.');
    }, (data, call) => {
      const workspace = workspaceFor(data.accounts.find(value => value.id === account.id)!, id);
      call.inputSpec = structuredClone(workspace.spec);
      call.inputRevision = credentialHash(canonical(call.inputSpec));
      appendLifecycleEvent(call, call.startedAt, 'admitted', `${operation === 'prepare' ? 'Preparation' : 'Run'} admitted; workspace input captured.`);
      const record = workspace.record;
      record.state = operation === 'prepare' ? 'preparing' : 'running'; record.startedAt = call.startedAt; record.output = '';
      delete record.error; delete record.finishedAt; delete record.logs; delete record.outputTruncated;
      // Register cancellation in the same admission turn as the busy state;
      // there must not be a persisted running record without its controller.
      workspaceControls.set(controlKey, Object.assign(tracking, { operation }));
    }).catch(error => { releaseControl(); throw error; });
    if (call.existing) {
      if (call.call.error) throw new ServiceError(call.call.error.status, call.call.error.code, call.call.error.message);
      return { callId: call.call.id, replayed: true, charge: call.call.charge, ...call.call.workspaceResult! };
    }
    const started = Date.now();
    let result: HostedServiceWorkspaceResult | undefined;
    let failure: ServiceCall['error'];
    let failureHosting: ServiceCall['failureHosting'];
    const secrets = [options.workspaces.apiKey, options.workspaces.gatewayApiKey, options.workspaces.sandboxCredentials?.token].filter((key): key is string => Boolean(key));
    const scrub = (text: string) => secrets.reduce((value, key) => value.replaceAll(key, '[redacted]'), text);
    try {
      const spec = call.call.inputSpec!;
      controller.signal.throwIfAborted();
      const completed = await workspaceExecutor({ spec, operation, model, signal: controller.signal }, { ...options.workspaces!, timeoutMs: Math.min(options.workspaces?.timeoutMs ?? WORKSPACE_TIMEOUT_MS, WORKSPACE_TIMEOUT_MS) });
      // The provider may finish cleanup after this request was cancelled. Retain
      // its terminal hosting evidence before checking the request outcome.
      failureHosting = { ...completed.hosting, sandboxName: scrub(completed.hosting.sandboxName) };
      controller.signal.throwIfAborted();
      const savedSpec = await validateHostedServiceSpec(completed.spec);
      if (savedSpec.name !== spec.name || savedSpec.instructions !== spec.instructions || canonical(savedSpec.command) !== canonical(spec.command)
          || !(operation === 'prepare' ? ['ready', 'failed', 'cancelled'] : ['passed', 'failed', 'cancelled']).includes(completed.record.state)
          || typeof completed.record.output !== 'string'
          || (completed.record.outputTruncated !== undefined && typeof completed.record.outputTruncated !== 'boolean')) throw new Error('Invalid workspace result.');
      const logs = completed.record.logs === undefined ? undefined : normalizeWorkspaceLogs(completed.record.logs, scrub, secrets);
      controller.signal.throwIfAborted();
      const record: ServiceRecord = { id, name: savedSpec.name, instructions: savedSpec.instructions, command: [...savedSpec.command!],
        state: completed.record.state, output: scrubWorkspaceOutput(completed.record.output, completed.record.logs, logs, scrub), startedAt: call.call.startedAt, finishedAt: now().toISOString(),
        ...(workspaceFor(account, id).record.createdBy ? { createdBy: workspaceFor(account, id).record.createdBy } : {}),
        ...(logs !== undefined ? { logs } : {}),
        ...(completed.record.outputTruncated !== undefined ? { outputTruncated: completed.record.outputTruncated } : {}),
        ...(typeof completed.record.error === 'string' ? { error: scrub(completed.record.error) } : {}) };
      result = { record, spec: savedSpec, hosting: failureHosting, ...(completed.preparation ? { preparation: completed.preparation } : {}) };
    } catch (error) {
      if (error instanceof HostedExecutionError && error.hosting) {
        failureHosting = { ...error.hosting, sandboxName: scrub(error.hosting.sandboxName) };
      }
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
          if (failureHosting) entry.failureHosting = failureHosting;
          workspace.record.state = controller.signal.aborted ? 'cancelled' : 'failed'; workspace.record.error = failure.message;
          workspace.record.finishedAt = entry.finishedAt;
        } else {
          // Ledger evidence is immutable even when the live workspace is later
          // prepared or run again. Do not alias its record or spec in memory.
          entry.workspaceResult = structuredClone(result);
          workspace.record = result!.record; workspace.spec = result!.spec;
        }
        const outcome = runOutcome(entry);
        appendLifecycleEvent(entry, entry.finishedAt, outcome, failure ? failure.message
          : operation === 'prepare' ? `Workspace preparation returned ${outcome}.` : `Workspace command returned ${outcome}.`);
      });
    } catch {
      closing = true;
      throw new ServiceError(503, 'result_persistence_failed', 'Execution ended but its evidence could not be persisted. The service stopped admissions; inspect provider evidence before recovery.');
    } finally { releaseControl(); }
    if (failure) throw new ServiceError(failure.status, failure.code, failure.message);
    return { callId: call.call.id, replayed: false, charge: call.call.charge, ...result! };
  }
  for (const operation of ['prepare', 'run'] as const) app.post<{ Params: { id: string }; Body: { model?: unknown; creditRateVersion?: unknown } }>(`/v1/workspaces/:id/${operation}`, { bodyLimit: WORKSPACE_BODY_BYTES }, async (request, reply) => {
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body)
        || Object.keys(request.body).some(key => key !== 'creditRateVersion' && (operation !== 'prepare' || key !== 'model'))) throw new ServiceError(400, 'invalid_request', operation === 'prepare' ? 'Provide the selected model and optional credit rate version for preparation.' : 'Run accepts an empty object or an optional credit rate version.');
    const creditRateVersion = request.body.creditRateVersion;
    if (creditRateVersion !== undefined && (typeof creditRateVersion !== 'string' || !/^[a-f0-9]{64}$/.test(creditRateVersion))) throw new ServiceError(400, 'invalid_credit_rate_version', 'Use the published 64-character credit rate version.');
    const selected = request.body.model;
    if (operation === 'prepare' && (typeof selected !== 'string' || !selected.trim() || selected.length > 128 || /[\x00-\x1f]/.test(selected))) throw new ServiceError(400, 'invalid_model', 'Select an approved model for preparation.');
    const result = await tracked(request, tracking => executeWorkspace(request, request.params.id, operation, typeof selected === 'string' ? selected.trim() : undefined, tracking, creditRateVersion as string | undefined), WORKSPACE_TIMEOUT_MS);
    return reply.header('x-xentropy-call-id', result.callId).header('x-xentropy-replayed', String(result.replayed)).send(result);
  });
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/v1/workspaces/:id/cancel', { bodyLimit: WORKSPACE_BODY_BYTES }, async request => {
    const account = accountFor(request);
    workspaceFor(account, request.params.id);
    if (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length) throw new ServiceError(400, 'invalid_request', 'Cancel accepts an empty object.');
    const principal = authenticatedPrincipals.get(request)!;
    const control = workspaceControls.get(`${account.id}:${request.params.id}`);
    if (principal.type === 'agent' && control) {
      const scope = control.operation === 'prepare' ? 'workspaces:prepare' : 'workspaces:run';
      if (!agentGrant(account, principal.agentId)!.scopes.includes(scope)) throw new ServiceError(403, 'insufficient_scope', 'The agent is not approved to cancel this operation.');
    }
    if (control) { control.controller.abort(); await control.done?.catch(() => {}); }
    return workspaceFor(store.snapshot().accounts.find(value => value.id === account.id)!, request.params.id).record;
  });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ServiceError || error instanceof AgentAuthorizationError) { if (error.retryAfter) reply.header('retry-after', error.retryAfter); return reply.code(error.status).send({ code: error.code, error: error.message }); }
    if ((error as { statusCode?: number }).statusCode === 413) return reply.code(413).send({ code: 'body_limit', error: workspacePath(request.url.split('?')[0]) ? 'Workspace request bodies are limited to 16 MiB.' : 'Free request bodies are limited to 16 KiB.' });
    if ((error as { statusCode?: number }).statusCode === 400) return reply.code(400).send({ code: 'invalid_request', error: 'Provide a valid JSON request.' });
    return reply.code(500).send({ code: 'service_error', error: 'The control plane could not persist or serve this operation.' });
  });
  app.addHook('preClose', async () => { closing = true; for (const controller of controllers) controller.abort(); await Promise.allSettled([...pending]); });
  app.addHook('onClose', async () => store.close());
  return app;
}
