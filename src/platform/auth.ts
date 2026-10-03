import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const scopes = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'];
interface Account {
  clientId: string; subject: string; email: string; accessToken?: string; refreshToken?: string;
  idToken?: string; expiresAt: number; scopes: string[];
}
interface Store { hostId: string; active?: string; accounts: Record<string, Account> }
interface Attempt { state: string; nonce: string; verifier: string; callback: string; clientId?: string; created: number }
interface Tokens { access_token: string; refresh_token?: string; id_token?: string; expires_in: number; scope?: string; token_type: string }
export class AuthError extends Error {}
export function validateIdentity(payload: { sub?: string; nonce?: unknown; email?: unknown }, nonce: string, previous?: Account) {
  if (!payload.sub || payload.nonce !== nonce || (previous && payload.sub !== previous.subject)) throw new AuthError('Account identity verification failed. Start sign-in again.');
  return { subject: payload.sub, email: typeof payload.email === 'string' ? payload.email : payload.sub };
}
export function requirePlan(scopes: string[]) {
  if (!scopes.includes('chatgpt.tokens.use.direct') || !scopes.includes('resource.invoke')) throw new AuthError('ChatGPT plan usage was not authorized. Continue with ChatGPT and allow plan usage.');
}
export class AuthManager {
  private store: Store = { hostId: `urn:uuid:${randomUUID()}`, accounts: {} };
  private pending = new Map<string, Attempt>();
  private refreshing = new Map<string, Promise<string>>();
  private discovery?: { issuer: string; jwks_uri: string; revocation_endpoint?: string };
  constructor(private readonly directory: string) {}
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    try { this.store = JSON.parse(await readFile(join(this.directory, 'auth.json'), 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await this.save(); }
  }
  private async save() {
    const file = join(this.directory, 'auth.json');
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(this.store), { mode: 0o600 });
    await rename(temporary, file);
  }
  status() {
    return { active: this.store.active ?? null, accounts: Object.values(this.store.accounts).map(a => ({
      id: a.clientId, email: a.email, label: `${a.email} · ${a.clientId.slice(-6)}`,
      connected: Boolean(a.accessToken), planAuthorized: a.scopes.includes('chatgpt.tokens.use.direct')
    })) };
  }
  activeAccount() {
    const account = this.store.active ? this.store.accounts[this.store.active] : undefined;
    if (!account?.accessToken) throw new AuthError('Continue with ChatGPT before running Codex.');
    requirePlan(account.scopes);
    return account.clientId;
  }
  async begin(callback: string, clientId?: string) {
    const url = new URL(callback);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/auth/callback') throw new AuthError('Sign-in requires the local 127.0.0.1 callback.');
    const previous = clientId && Object.hasOwn(this.store.accounts, clientId) ? this.store.accounts[clientId] : undefined;
    if (clientId && !previous) throw new AuthError('Unknown saved account.');
    for (const [key, value] of this.pending) if (Date.now() - value.created > 600000) this.pending.delete(key);
    if (this.pending.size >= 10) throw new AuthError('Too many pending sign-ins. Try again in ten minutes.');
    const attempt: Attempt = { state: randomBytes(32).toString('base64url'), nonce: randomBytes(32).toString('base64url'), verifier: randomBytes(48).toString('base64url'), callback, clientId, created: Date.now() };
    this.pending.set(attempt.state, attempt);
    const params = new URLSearchParams({ client_id: previous?.clientId ?? 'dynamic_agent_client', ext_agent_host_id: this.store.hostId,
      response_type: 'code', redirect_uri: callback, scope: scopes.join(' '), resource, state: attempt.state, nonce: attempt.nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url') });
    if (!previous) params.set('agent_name_hint', 'Xentropy');
    else { if (previous.idToken) params.set('id_token_hint', previous.idToken); params.set('login_hint', previous.email); }
    return `${issuer}/api/accounts/authorize?${params}`;
  }
  private async getDiscovery() {
    if (!this.discovery) {
      const response = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new AuthError('Could not reach OpenAI sign-in discovery.');
      const data = await response.json() as NonNullable<AuthManager['discovery']>;
      if (data.issuer !== issuer || new URL(data.jwks_uri).origin !== issuer || (data.revocation_endpoint && new URL(data.revocation_endpoint).origin !== issuer)) throw new AuthError('Unexpected authentication endpoints.');
      this.discovery = data;
    }
    return this.discovery;
  }
  private async exchange(params: Record<string, string>): Promise<Tokens> {
    const response = await fetch(`${issuer}/api/accounts/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...params, resource }), signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new AuthError('ChatGPT authorization could not be renewed. Sign in again.');
    const token = await response.json() as Tokens;
    if (!token.access_token || token.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(token.expires_in) || token.expires_in <= 0) throw new AuthError('Invalid token response.');
    return token;
  }
  async callback(query: Record<string, string>) {
    const attempt = this.pending.get(query.state);
    if (!attempt || Date.now() - attempt.created > 600000) throw new AuthError('Sign-in expired or state did not match. Start again.');
    this.pending.delete(query.state);
    if (query.error) throw new AuthError('Sign-in was declined or cancelled.');
    if (!query.code) throw new AuthError('Missing authorization code.');
    const clientId = attempt.clientId ?? query.client_id;
    if (!clientId || clientId === 'dynamic_agent_client' || (attempt.clientId && query.client_id && query.client_id !== attempt.clientId)) throw new AuthError('Registration did not return the expected client ID.');
    const token = await this.exchange({ grant_type: 'authorization_code', client_id: clientId, code: query.code, code_verifier: attempt.verifier, redirect_uri: attempt.callback });
    if (!token.id_token) throw new AuthError('No identity token was returned.');
    const discovery = await this.getDiscovery();
    const { payload } = await jwtVerify(token.id_token, createRemoteJWKSet(new URL(discovery.jwks_uri)), { issuer: discovery.issuer, audience: clientId, requiredClaims: ['exp', 'sub', 'nonce'] });
    const identity = validateIdentity(payload, attempt.nonce, this.store.accounts[clientId]);
    const granted = token.scope?.split(' ') ?? [];
    requirePlan(granted);
    this.store.accounts[clientId] = { clientId, ...identity, accessToken: token.access_token, refreshToken: token.refresh_token,
      idToken: token.id_token, expiresAt: Date.now() + token.expires_in * 1000, scopes: granted };
    this.store.active = clientId;
    await this.save();
  }
  async select(clientId: string) {
    if (!Object.hasOwn(this.store.accounts, clientId)) throw new AuthError('Unknown account.');
    this.store.active = clientId; await this.save();
  }
  async token(clientId: string): Promise<string> {
    const account = this.store.accounts[clientId];
    if (!account?.accessToken) throw new AuthError('Sign in to ChatGPT first.');
    requirePlan(account.scopes);
    if (account.expiresAt > Date.now() + 60000) return account.accessToken;
    const existing = this.refreshing.get(clientId);
    if (existing) return existing;
    const renewal = (async () => {
      if (!account.refreshToken) throw new AuthError('Sign in to renew ChatGPT access.');
      const token = await this.exchange({ grant_type: 'refresh_token', client_id: clientId, refresh_token: account.refreshToken });
      const granted = token.scope?.split(' ') ?? account.scopes;
      requirePlan(granted);
      Object.assign(account, { accessToken: token.access_token, refreshToken: token.refresh_token ?? account.refreshToken,
        idToken: token.id_token ?? account.idToken, expiresAt: Date.now() + token.expires_in * 1000, scopes: granted });
      await this.save(); return token.access_token;
    })();
    this.refreshing.set(clientId, renewal);
    try { return await renewal; } finally { this.refreshing.delete(clientId); }
  }
  async models(clientId: string) {
    const response = await fetch(`${resource}/models`, { headers: { Authorization: `Bearer ${await this.token(clientId)}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new AuthError('Could not load models for this ChatGPT account. Reconnect or check plan access.');
    const body = await response.json() as { models?: { slug: string; display_name: string; visibility: string }[] };
    return (body.models ?? []).filter(m => m.visibility === 'list').map(m => ({ id: m.slug, name: m.display_name }));
  }
  async logout(clientId: string) {
    const account = this.store.accounts[clientId];
    if (!account) throw new AuthError('Unknown account.');
    let revoked = !account.refreshToken;
    try {
      const endpoint = (await this.getDiscovery()).revocation_endpoint;
      if (endpoint && account.refreshToken) {
        const response = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: account.refreshToken, token_type_hint: 'refresh_token', client_id: clientId }), signal: AbortSignal.timeout(15000) });
        revoked = response.ok;
      }
    } catch { /* Always clear local credentials, report unsuccessful revocation. */ }
    delete account.accessToken; delete account.refreshToken; delete account.idToken;
    account.expiresAt = 0;
    await this.save();
    return { revoked, message: revoked ? 'Signed out.' : 'Signed out locally. Remote revocation was not confirmed; disconnect Xentropy in ChatGPT settings.' };
  }
}
