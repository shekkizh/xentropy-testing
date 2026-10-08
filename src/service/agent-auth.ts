import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ServiceAccount, ServiceData, ServiceStore } from './store.js';

export const AGENT_SCOPES = ['workspaces:read', 'workspaces:write', 'workspaces:run', 'workspaces:prepare'] as const;
export type AgentScope = typeof AGENT_SCOPES[number];
export type ServiceActor = { type: 'human' } | { type: 'agent'; agentId: string; name: string };
export interface AgentGrant {
  id: string; name: string; credentialHash: string; scopes: AgentScope[];
  createdAt: string; expiresAt: string; revokedAt?: string;
}
export interface AgentAuthorization {
  id: string; name: string; credentialHash: string; userCodeHash: string; scopes: AgentScope[];
  createdAt: string; expiresAt: string; status: 'pending' | 'approved' | 'denied';
  accountId?: string; agentId?: string; decidedAt?: string;
}
export class AgentAuthorizationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfter?: number) { super(message); }
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const HASH = /^[a-f0-9]{64}$/;
const DAY = 86_400_000;
const codeAlphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const validTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
function scopes(value: unknown): AgentScope[] {
  if (!Array.isArray(value) || value.length > AGENT_SCOPES.length || !value.includes('workspaces:read')
      || new Set(value).size !== value.length || value.some(scope => !AGENT_SCOPES.includes(scope))) {
    throw new AgentAuthorizationError(400, 'invalid_scopes', 'Choose unique workspace scopes, including workspaces:read.');
  }
  return [...value].sort();
}
function bodyFields(body: unknown, allowed: string[]): asserts body is Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) {
    throw new AgentAuthorizationError(400, 'invalid_request', 'Provide only the supported authorization fields.');
  }
}
function userCode() {
  let value = BigInt(`0x${randomBytes(5).toString('hex')}`), code = '';
  for (let index = 0; index < 8; index++) { code = codeAlphabet[Number(value & 31n)] + code; value >>= 5n; }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
export function agentTokenHash(authorization: string | undefined) {
  const token = /^Bearer (xent_a_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
  return token ? sha256(token) : undefined;
}
const sameHash = (first: string, second: string) => HASH.test(first) && HASH.test(second) && timingSafeEqual(Buffer.from(first), Buffer.from(second));
export function agentGrant(account: ServiceAccount | undefined, id: string | undefined): AgentGrant | undefined {
  return id && account?.agents && Object.hasOwn(account.agents, id) ? account.agents[id] : undefined;
}
export const activeAgentGrant = (grant: AgentGrant | undefined, now: Date): grant is AgentGrant => Boolean(grant && !grant.revokedAt && Date.parse(grant.expiresAt) > now.getTime());
export function authenticatedAgent(data: ServiceData, authorization: string | undefined, now: Date) {
  const hash = agentTokenHash(authorization);
  if (!hash) return null;
  for (const account of data.accounts) for (const grant of Object.values(account.agents ?? {})) {
    if (sameHash(grant.credentialHash, hash) && activeAgentGrant(grant, now)) return { account, grant };
  }
  return null;
}
export function safeAgent(grant: AgentGrant) {
  return { id: grant.id, name: grant.name, scopes: [...grant.scopes], createdAt: grant.createdAt, expiresAt: grant.expiresAt, revokedAt: grant.revokedAt ?? null };
}
export function safeActor(actor: ServiceActor | undefined): ServiceActor | null {
  if (actor?.type === 'human') return { type: 'human' };
  if (actor?.type === 'agent') return { type: 'agent', agentId: actor.agentId, name: actor.name };
  return null;
}
function duplicateGrant(data: ServiceData, hash: string) {
  return data.accounts.some(account => Object.values(account.agents ?? {}).some(grant => grant.credentialHash === hash));
}
function pendingRequest(data: ServiceData, id: string, now: Date) {
  const entry = data.agentAuthorizations?.find(entry => entry.id === id);
  if (!entry) throw new AgentAuthorizationError(404, 'authorization_not_found', 'Unknown agent authorization.');
  if (entry.status !== 'pending') throw new AgentAuthorizationError(409, 'authorization_decided', 'This authorization has already been decided.');
  if (Date.parse(entry.expiresAt) <= now.getTime()) throw new AgentAuthorizationError(410, 'authorization_expired', 'This authorization has expired. Request a new code.');
  return entry;
}

export class AgentAuthorizations {
  constructor(private readonly store: ServiceStore, private readonly now: () => Date) {}
  async create(body: unknown, approvalOrigin: string) {
    bodyFields(body, ['name', 'scopes', 'credentialHash']);
    if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 120 || /[\x00-\x1f\x7f]/.test(body.name)) throw new AgentAuthorizationError(400, 'invalid_name', 'Use an agent name between 1 and 120 characters.');
    if (typeof body.credentialHash !== 'string' || !HASH.test(body.credentialHash)) throw new AgentAuthorizationError(400, 'invalid_credential_hash', 'Provide the SHA-256 hash of a newly generated agent credential.');
    const requestedScopes = scopes(body.scopes), name = body.name.trim(), credentialHash = body.credentialHash;
    const at = this.now(), code = userCode();
    const request: AgentAuthorization = { id: randomUUID(), name, credentialHash, userCodeHash: sha256(code), scopes: requestedScopes,
      createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + 600_000).toISOString(), status: 'pending' };
    await this.store.update(data => {
      data.agentAuthorizations = (data.agentAuthorizations ?? []).filter(entry => Date.parse(entry.expiresAt) >= at.getTime() - DAY);
      if (duplicateGrant(data, credentialHash) || data.agentAuthorizations.some(entry => entry.credentialHash === credentialHash)) throw new AgentAuthorizationError(409, 'credential_already_registered', 'Generate a new agent credential for this authorization.');
      if (data.agentAuthorizations.filter(entry => entry.status === 'pending' && Date.parse(entry.expiresAt) > at.getTime()).length >= 1000
          || data.agentAuthorizations.length >= 10000) throw new AgentAuthorizationError(429, 'authorization_capacity', 'Agent authorization capacity is temporarily unavailable.', 60);
      if (data.agentAuthorizations.some(entry => entry.userCodeHash === request.userCodeHash)) throw new AgentAuthorizationError(503, 'authorization_retry', 'Request a new authorization code.');
      data.agentAuthorizations.push(request);
    });
    return { id: request.id, userCode: code, expiresAt: request.expiresAt, interval: 5,
      verificationUri: `${approvalOrigin}/services?agent_code=${code}`, status: 'pending', name, scopes: requestedScopes };
  }
  poll(id: string, authorization: string | undefined) {
    const hash = agentTokenHash(authorization), data = this.store.snapshot();
    const request = data.agentAuthorizations?.find(entry => entry.id === id);
    if (!request || !hash || !sameHash(request.credentialHash, hash)) throw new AgentAuthorizationError(401, 'invalid_agent_proof', 'Provide the credential belonging to this authorization.');
    if (request.status === 'denied') return { status: 'denied' };
    if (request.status === 'approved') {
      const grant = agentGrant(data.accounts.find(account => account.id === request.accountId), request.agentId);
      if (grant?.revokedAt) return { status: 'denied' };
      if (!activeAgentGrant(grant, this.now())) return { status: 'expired' };
      return { status: 'approved', agent: safeAgent(grant) };
    }
    return { status: Date.parse(request.expiresAt) <= this.now().getTime() ? 'expired' : 'pending' };
  }
  lookup(account: ServiceAccount, value: unknown) {
    if (typeof value !== 'string' || !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(value.toUpperCase())) throw new AgentAuthorizationError(400, 'invalid_user_code', 'Use the eight-character authorization code.');
    const codeHash = sha256(value.toUpperCase());
    const request = this.store.snapshot().agentAuthorizations?.find(entry => entry.userCodeHash === codeHash);
    if (!request || (request.accountId && request.accountId !== account.id)) throw new AgentAuthorizationError(404, 'authorization_not_found', 'Unknown agent authorization.');
    return { id: request.id, name: request.name, scopes: [...request.scopes], expiresAt: request.expiresAt,
      status: request.status === 'pending' && Date.parse(request.expiresAt) <= this.now().getTime() ? 'expired' : request.status };
  }
  async approve(accountId: string, id: string, body: unknown) {
    bodyFields(body, ['scopes', 'expiresInDays']);
    const approved = scopes(body.scopes), days = body.expiresInDays ?? 30;
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > 30) throw new AgentAuthorizationError(400, 'invalid_expiry', 'Agent access must expire within 1 to 30 days.');
    return this.store.update(data => {
      const at = this.now(), request = pendingRequest(data, id, at), account = data.accounts.find(account => account.id === accountId);
      if (!account?.identity) throw new AgentAuthorizationError(403, 'human_required', 'Sign in as a human to approve agent access.');
      if (approved.some(scope => !request.scopes.includes(scope))) throw new AgentAuthorizationError(400, 'scope_escalation', 'Approve only scopes requested by this agent.');
      if (duplicateGrant(data, request.credentialHash)) throw new AgentAuthorizationError(409, 'credential_already_registered', 'This credential has already been granted access.');
      const grant: AgentGrant = { id: randomUUID(), name: request.name, credentialHash: request.credentialHash, scopes: approved,
        createdAt: at.toISOString(), expiresAt: new Date(at.getTime() + (days as number) * DAY).toISOString() };
      account.agents ??= {}; account.agents[grant.id] = grant;
      request.status = 'approved'; request.accountId = accountId; request.agentId = grant.id; request.decidedAt = at.toISOString();
      return safeAgent(grant);
    });
  }
  async deny(accountId: string, id: string, body: unknown) {
    bodyFields(body, []);
    return this.store.update(data => {
      const at = this.now(), request = pendingRequest(data, id, at);
      request.status = 'denied'; request.accountId = accountId; request.decidedAt = at.toISOString();
      return { status: 'denied' };
    });
  }
  async revoke(accountId: string, id: string, body: unknown) {
    bodyFields(body, []);
    return this.store.update(data => {
      const account = data.accounts.find(account => account.id === accountId);
      const grant = agentGrant(account, id);
      if (!grant) throw new AgentAuthorizationError(404, 'agent_not_found', 'Unknown agent.');
      grant.revokedAt ??= this.now().toISOString();
      return safeAgent(grant);
    });
  }
}

/** Optional fields preserve existing ledgers; malformed grants fail closed. */
export function validateAgentLedger(data: ServiceData) {
  const credentials = new Set<string>(), ids = new Set<string>();
  for (const account of data.accounts) {
    if (account.agents !== undefined && (!account.agents || typeof account.agents !== 'object' || Array.isArray(account.agents))) throw new Error('Invalid agent grant ledger.');
    for (const [id, grant] of Object.entries(account.agents ?? {})) {
      if (!account.identity || !grant || id !== grant.id || ids.has(id) || !HASH.test(grant.credentialHash) || credentials.has(grant.credentialHash)
          || typeof grant.name !== 'string' || !grant.name || grant.name.length > 120 || !validTime(grant.createdAt) || !validTime(grant.expiresAt)
          || Date.parse(grant.expiresAt) <= Date.parse(grant.createdAt) || Date.parse(grant.expiresAt) - Date.parse(grant.createdAt) > 30 * DAY
          || (grant.revokedAt !== undefined && !validTime(grant.revokedAt))) throw new Error('Invalid agent grant ledger.');
      scopes(grant.scopes); credentials.add(grant.credentialHash); ids.add(id);
    }
  }
  if (data.agentAuthorizations !== undefined && !Array.isArray(data.agentAuthorizations)) throw new Error('Invalid agent authorization ledger.');
  const requestIds = new Set<string>(), hashes = new Set<string>(), codes = new Set<string>();
  for (const request of data.agentAuthorizations ?? []) {
    if (!request || typeof request.id !== 'string' || requestIds.has(request.id) || !HASH.test(request.credentialHash) || hashes.has(request.credentialHash)
        || !HASH.test(request.userCodeHash) || codes.has(request.userCodeHash) || typeof request.name !== 'string' || !request.name || request.name.length > 120
        || !validTime(request.createdAt) || !validTime(request.expiresAt) || !['pending', 'approved', 'denied'].includes(request.status)) throw new Error('Invalid agent authorization ledger.');
    scopes(request.scopes); requestIds.add(request.id); hashes.add(request.credentialHash); codes.add(request.userCodeHash);
    if (request.status !== 'pending') {
      const account = data.accounts.find(account => account.id === request.accountId);
      if (!account?.identity || !validTime(request.decidedAt)) throw new Error('Invalid agent authorization decision.');
      if (request.status === 'approved' && agentGrant(account, request.agentId)?.credentialHash !== request.credentialHash) throw new Error('Invalid approved agent authorization.');
    } else if (request.accountId || request.agentId || credentials.has(request.credentialHash)) throw new Error('Invalid pending agent authorization.');
  }
}
