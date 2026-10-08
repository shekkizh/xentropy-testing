import pg from 'pg';
import type { ServiceAccount, ServiceCall, ServiceData, StoredServiceWorkspace } from './store.js';

export interface DatabaseConnection {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, any>[] }>;
  end(): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** The control plane owns one direct session. Neon transaction pooling cannot
 * retain a session advisory lock, so its pooler hostname is resolved to direct. */
export function databaseConnectionConfig(value: string): pg.ClientConfig {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('DATABASE_URL must be a PostgreSQL connection URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || url.hash) throw new Error('DATABASE_URL must be a PostgreSQL connection URL.');
  if (url.hostname.endsWith('.neon.tech')) url.hostname = url.hostname.replace(/-pooler\./, '.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  const mode = url.searchParams.get('sslmode');
  if (!local && mode === 'disable') throw new Error('Remote PostgreSQL storage requires verified TLS.');
  // Explicit ssl settings must not be replaced by pg-connection-string options.
  for (const key of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) url.searchParams.delete(key);
  return { connectionString: url.toString(), ssl: local && (!mode || mode === 'disable') ? false : { rejectUnauthorized: true },
    enableChannelBinding: true, connectionTimeoutMillis: 10_000, statement_timeout: 15_000, application_name: 'xentropy-service' };
}

const empty = (): ServiceData => ({ version: 3, accounts: [], calls: [] });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const accountData = ({ workspaces: _workspaces, ...account }: ServiceAccount) => account;
type StoredAgentAuthorization = NonNullable<ServiceData['agentAuthorizations']>[number];

/** Shared durable storage with exactly one control-plane owner per schema.
 * Never reconnect transparently: a lost session also loses its ownership lock. */
export class PostgresPersistence {
  private healthy = true;
  private closed = false;
  private ownsLock = false;
  private constructor(private readonly client: DatabaseConnection, readonly schema: string) {
    client.on('error', () => { this.healthy = false; });
    client.on('end', () => { this.healthy = false; });
  }
  private table(name: string) { return `"${this.schema}"."${name}"`; }
  assertHealthy() {
    if (!this.healthy || this.closed) throw new Error('Database ownership was lost. Restart the control plane before admitting more operations.');
  }
  private async query(text: string, values?: unknown[]) {
    this.assertHealthy();
    try { return await this.client.query(text, values); }
    catch { this.healthy = false; throw new Error('PostgreSQL persistence failed. Restart the control plane and inspect retained evidence.'); }
  }
  static async open(connectionUrl: string, options: { schema?: string; connection?: DatabaseConnection } = {}) {
    const schema = options.schema ?? 'xentropy';
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Use a short lowercase database schema name.');
    const configuration = databaseConnectionConfig(connectionUrl);
    const store = new PostgresPersistence(options.connection ?? new pg.Client(configuration), schema);
    try {
      await store.client.connect();
      const lock = await store.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [`xentropy-store:${schema}`]);
      if (lock.rows[0]?.locked !== true) throw new Error('The database ledger is owned by another control plane. Stop its owner before starting this service.');
      store.ownsLock = true;
      await store.query('BEGIN');
      await store.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await store.query(`CREATE TABLE IF NOT EXISTS ${store.table('ledger_state')} (
        singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton), version INTEGER NOT NULL CHECK (version = 3))`);
      await store.query(`INSERT INTO ${store.table('ledger_state')} (singleton,version) VALUES (TRUE,3) ON CONFLICT (singleton) DO NOTHING`);
      await store.query(`CREATE TABLE IF NOT EXISTS ${store.table('accounts')} (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, identity_issuer TEXT, identity_user_id TEXT,
        data TEXT NOT NULL CHECK (json_typeof(data::json) = 'object'), UNIQUE(identity_issuer,identity_user_id))`);
      await store.query(`CREATE TABLE IF NOT EXISTS ${store.table('workspaces')} (
        account_id TEXT NOT NULL REFERENCES ${store.table('accounts')}(id), id TEXT NOT NULL,
        record TEXT NOT NULL CHECK (json_typeof(record::json) = 'object'), spec TEXT NOT NULL CHECK (json_typeof(spec::json) = 'object'), PRIMARY KEY(account_id,id))`);
      await store.query(`CREATE TABLE IF NOT EXISTS ${store.table('runs')} (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES ${store.table('accounts')}(id), workspace_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('prepare','run')), state TEXT NOT NULL,
        started_at TIMESTAMPTZ NOT NULL, position BIGINT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL, data TEXT NOT NULL CHECK (json_typeof(data::json) = 'object'),
        UNIQUE(account_id,idempotency_key))`);
      await store.query(`CREATE INDEX IF NOT EXISTS runs_account_history ON ${store.table('runs')} (account_id,position DESC)`);
      await store.query(`CREATE INDEX IF NOT EXISTS runs_workspace_history ON ${store.table('runs')} (account_id,workspace_id,started_at DESC)`);
      await store.query(`CREATE TABLE IF NOT EXISTS ${store.table('agent_authorizations')} (
        id TEXT PRIMARY KEY,
        credential_hash TEXT NOT NULL UNIQUE CHECK (credential_hash ~ '^[a-f0-9]{64}$'),
        code_hash TEXT NOT NULL UNIQUE CHECK (code_hash ~ '^[a-f0-9]{64}$'),
        status TEXT NOT NULL CHECK (status IN ('pending','approved','denied')),
        expires_at TIMESTAMPTZ NOT NULL, position BIGINT NOT NULL CHECK (position >= 0),
        data TEXT NOT NULL CHECK (json_typeof(data::json) = 'object'))`);
      await store.query(`CREATE INDEX IF NOT EXISTS agent_authorizations_expiry ON ${store.table('agent_authorizations')} (expires_at)`);
      await store.query('COMMIT');
      return store;
    } catch (error) {
      await store.client.query('ROLLBACK').catch(() => {});
      await store.close();
      // Configuration and ownership errors are ours; driver errors may contain secrets.
      if (error instanceof Error && /^(The database ledger|PostgreSQL persistence)/.test(error.message)) throw error;
      throw new Error('Could not initialize PostgreSQL storage. Check DATABASE_URL and database permissions.');
    }
  }
  async load(): Promise<ServiceData> {
    const state = await this.query(`SELECT version FROM ${this.table('ledger_state')} WHERE singleton = TRUE`);
    if (state.rows[0]?.version !== 3) throw new Error('Unsupported database ledger version.');
    const accounts = await this.query(`SELECT data FROM ${this.table('accounts')} ORDER BY id`);
    const workspaces = await this.query(`SELECT account_id,id,record,spec FROM ${this.table('workspaces')} ORDER BY account_id,id`);
    const runs = await this.query(`SELECT data FROM ${this.table('runs')} ORDER BY position`);
    const authorizations = await this.query(`SELECT data FROM ${this.table('agent_authorizations')} ORDER BY position,id`);
    const data = empty();
    data.accounts = accounts.rows.map(row => ({ ...JSON.parse(row.data), workspaces: {} }));
    const owners = new Map(data.accounts.map(account => [account.id, account]));
    for (const row of workspaces.rows) {
      const owner = owners.get(row.account_id);
      if (!owner) throw new Error('A database workspace has no account owner.');
      owner.workspaces[row.id] = { record: JSON.parse(row.record), spec: JSON.parse(row.spec) };
    }
    data.calls = runs.rows.map(row => JSON.parse(row.data));
    if (authorizations.rows.length) data.agentAuthorizations = authorizations.rows.map(row => JSON.parse(row.data));
    return data;
  }
  async save(next: ServiceData, previous: ServiceData) {
    this.assertHealthy();
    if (next.version !== 3 || next.accounts.length < previous.accounts.length || next.calls.length < previous.calls.length) throw new Error('Ledger deletion or incompatible version is unsupported.');
    try {
      await this.query('BEGIN');
      const previousAccounts = new Map(previous.accounts.map(account => [account.id, account]));
      for (const account of next.accounts) {
        const before = previousAccounts.get(account.id);
        const payload = accountData(account);
        if (!before || !same(payload, accountData(before))) {
          await this.query(`INSERT INTO ${this.table('accounts')} (id,name,identity_issuer,identity_user_id,data) VALUES ($1,$2,$3,$4,$5)
            ON CONFLICT(id) DO UPDATE SET name=EXCLUDED.name,identity_issuer=EXCLUDED.identity_issuer,identity_user_id=EXCLUDED.identity_user_id,data=EXCLUDED.data`,
          [account.id, account.name, account.identity ? JSON.stringify(account.identity.issuer) : null, account.identity ? JSON.stringify(account.identity.userId) : null, JSON.stringify(payload)]);
        }
        for (const [id, workspace] of Object.entries(account.workspaces)) {
          if (!same(workspace, before?.workspaces[id])) await this.saveWorkspace(account.id, id, workspace);
        }
      }
      const previousCalls = new Map(previous.calls.map(call => [call.id, call]));
      for (const [position, call] of next.calls.entries()) {
        if (!same(call, previousCalls.get(call.id))) await this.saveCall(call, position);
      }
      const previousAuthorizations = new Map((previous.agentAuthorizations ?? []).map((authorization, position) => [authorization.id, { authorization, position }]));
      const retainedAuthorizations = new Set((next.agentAuthorizations ?? []).map(authorization => authorization.id));
      // Only short-lived approval requests may be pruned. Account grants and
      // execution evidence remain retained under their existing ledger rules.
      for (const id of previousAuthorizations.keys()) if (!retainedAuthorizations.has(id)) {
        await this.query(`DELETE FROM ${this.table('agent_authorizations')} WHERE id = $1`, [id]);
      }
      for (const [position, authorization] of (next.agentAuthorizations ?? []).entries()) {
        const before = previousAuthorizations.get(authorization.id);
        if (!same(authorization, before?.authorization) || before?.position !== position) await this.saveAgentAuthorization(authorization, position);
      }
      await this.query('COMMIT');
    } catch {
      // Even a COMMIT whose reply was lost may have succeeded. Do not admit from
      // an obsolete in-memory balance or retry the write on another connection.
      this.healthy = false;
      await this.client.query('ROLLBACK').catch(() => {});
      throw new Error('PostgreSQL persistence failed. Restart the control plane and inspect retained evidence.');
    }
  }
  private saveWorkspace(accountId: string, id: string, workspace: StoredServiceWorkspace) {
    return this.query(`INSERT INTO ${this.table('workspaces')} (account_id,id,record,spec) VALUES ($1,$2,$3,$4)
      ON CONFLICT(account_id,id) DO UPDATE SET record=EXCLUDED.record,spec=EXCLUDED.spec`,
    [accountId, id, JSON.stringify(workspace.record), JSON.stringify(workspace.spec)]);
  }
  private saveCall(call: ServiceCall, position: number) {
    return this.query(`INSERT INTO ${this.table('runs')} (id,account_id,workspace_id,operation,state,started_at,position,idempotency_key,data)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT(id) DO UPDATE SET state=EXCLUDED.state,data=EXCLUDED.data`,
    [call.id, call.accountId, call.workspaceId, call.operation, call.state, call.startedAt, position, call.key, JSON.stringify(call)]);
  }
  private saveAgentAuthorization(authorization: StoredAgentAuthorization, position: number) {
    return this.query(`INSERT INTO ${this.table('agent_authorizations')} (id,credential_hash,code_hash,status,expires_at,position,data)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT(id) DO UPDATE SET credential_hash=EXCLUDED.credential_hash,code_hash=EXCLUDED.code_hash,
        status=EXCLUDED.status,expires_at=EXCLUDED.expires_at,position=EXCLUDED.position,data=EXCLUDED.data`,
    [authorization.id, authorization.credentialHash, authorization.userCodeHash, authorization.status, authorization.expiresAt, position, JSON.stringify(authorization)]);
  }
  async importEmpty(data: ServiceData) {
    const existing = await this.load();
    if (existing.accounts.length || existing.calls.length || existing.agentAuthorizations?.length) throw new Error('Import requires an empty database ledger. Existing database records have not been replaced.');
    await this.save(data, existing);
  }
  async close() {
    if (this.closed) return;
    if (this.ownsLock && this.healthy) await this.client.query('SELECT pg_advisory_unlock(hashtext($1))', [`xentropy-store:${this.schema}`]).catch(() => {});
    this.closed = true;
    this.healthy = false;
    await this.client.end().catch(() => {});
  }
}
