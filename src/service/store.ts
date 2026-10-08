import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, saveJson } from '../platform/storage.js';
import { servicePlan, type PlanId } from './plans.js';
import type { ServiceRecord, ServiceWorkspaceSpec } from '../platform/service-workspaces.js';
import type { ClerkServiceIdentity } from './auth.js';
import type { HostedServiceWorkspaceResult } from '../hosting/service-workspace.js';
import { PostgresPersistence } from './postgres-store.js';
import { validateAgentLedger, type AgentAuthorization, type AgentGrant, type ServiceActor } from './agent-auth.js';

export const credentialHash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface StoredServiceWorkspace { record: ServiceRecord; spec: ServiceWorkspaceSpec }
export interface ServiceAccount {
  id: string; name: string; credentialHash?: string; identity?: ClerkServiceIdentity; plan: PlanId; createdAt: string;
  workspaces: Record<string, StoredServiceWorkspace>;
  agents?: Record<string, AgentGrant>;
  // Historical unpriced calls conservatively consume this period's allocation.
  legacyCreditPeriods?: string[];
}
export interface ServiceCall {
  id: string; accountId: string; key: string; fingerprint: string;
  model?: string;
  charge: { amountMicroUsd: number; rateVersion: string; period: string } | null;
  workspaceId: string; operation: 'prepare' | 'run';
  durationMs?: number; workspaceResult?: HostedServiceWorkspaceResult; failureHosting?: HostedServiceWorkspaceResult['hosting']; error?: { code: string; message: string; status: number };
  startedAt: string; finishedAt?: string; state: 'running' | 'completed' | 'failed' | 'indeterminate';
  inputSpec?: ServiceWorkspaceSpec; inputRevision?: string;
  events?: { at: string; type: string; message: string }[];
  actor?: ServiceActor;
}
export interface ServiceData { version: 3; accounts: ServiceAccount[]; calls: ServiceCall[]; agentAuthorizations?: AgentAuthorization[] }

function nativeLedger(persisted: Record<string, unknown>): ServiceData {
  if (![2, 3].includes(persisted.version as number) || !Array.isArray(persisted.accounts) || !Array.isArray(persisted.calls)) throw new Error('Unsupported service store. Use a new data directory for the generic workspace platform; existing data has not been changed.');
  // Preserve unknown historical pricing rather than inventing charges.
  if (persisted.version === 2) {
    const legacy = persisted as unknown as Omit<ServiceData, 'version'>;
    for (const account of legacy.accounts) account.legacyCreditPeriods = [...new Set(legacy.calls.filter(call => call.accountId === account.id).map(call => call.startedAt.slice(0, 7)))];
    for (const call of legacy.calls) call.charge = null;
    persisted.version = 3;
  }
  const data = persisted as unknown as ServiceData;
  validateCreditLedger(data);
  return data;
}

/** Explicit migration while the file owner is stopped. Neither the original
 * ledger nor existing database records are overwritten. */
export async function migrateFileLedger(directory: string, databaseUrl: string, schema?: string) {
  const lockId = randomUUID();
  const lockFile = join(directory, 'service.lock');
  let file;
  try { file = await open(lockFile, 'wx', 0o600); }
  catch { throw new Error('Stop the file-store control plane before migrating its ledger.'); }
  let database: PostgresPersistence | undefined;
  try {
    await file.writeFile(JSON.stringify({ pid: process.pid, id: lockId }));
    const data = nativeLedger(JSON.parse(await readFile(join(directory, 'service.json'), 'utf8')));
    database = await PostgresPersistence.open(databaseUrl, { schema });
    await database.importEmpty(data);
    return { accounts: data.accounts.length, workspaces: data.accounts.reduce((count, account) => count + Object.keys(account.workspaces).length, 0), runs: data.calls.length };
  } finally {
    await database?.close(); await file.close();
    const lock = await readJson<{ id?: string }>(lockFile, {});
    if (lock.id === lockId) await rm(lockFile, { force: true });
  }
}

export function validateCreditLedger(data: ServiceData) {
  validateAgentLedger(data);
  const periods = /^\d{4}-(0[1-9]|1[0-2])$/;
  const identities = new Set<string>();
  for (const account of data.accounts) {
    servicePlan(account.plan);
    if (account.identity !== undefined) {
      const identity = account.identity;
      const key = JSON.stringify([identity.issuer, identity.userId]);
      if (identity.provider !== 'clerk' || typeof identity.issuer !== 'string' || typeof identity.userId !== 'string' || !identity.userId
          || account.credentialHash !== undefined || identities.has(key)) throw new Error('Invalid service account identity. Existing data has not been changed.');
      identities.add(key);
    }
    if (!account.workspaces || typeof account.workspaces !== 'object' || Array.isArray(account.workspaces)
        || (account.legacyCreditPeriods !== undefined && (!Array.isArray(account.legacyCreditPeriods) || account.legacyCreditPeriods.some(period => !periods.test(period))))) throw new Error('Invalid service credit ledger. Existing data has not been changed.');
  }
  const accountIds = new Set(data.accounts.map(account => account.id));
  const totals = new Map<string, number>();
  for (const call of data.calls) {
    const account = data.accounts.find(account => account.id === call.accountId);
    const month = typeof call.startedAt === 'string' ? call.startedAt.slice(0, 7) : '';
    if (!accountIds.has(call.accountId) || !periods.test(month) || !Number.isFinite(Date.parse(call.startedAt))) throw new Error('Invalid service credit ledger. Existing data has not been changed.');
    if (call.charge === null) {
      if (!account?.legacyCreditPeriods?.includes(month)) throw new Error('Unpriced service calls require a preserved legacy credit period.');
      continue;
    }
    const charge = call.charge;
    if (!charge || !Number.isSafeInteger(charge.amountMicroUsd) || charge.amountMicroUsd <= 0 || charge.period !== month
        || typeof charge.rateVersion !== 'string' || !/^[a-f0-9]{64}$/.test(charge.rateVersion)) throw new Error('Invalid service credit charge. Existing data has not been changed.');
    const key = `${call.accountId}:${month}`;
    const total = (totals.get(key) ?? 0) + charge.amountMicroUsd;
    if (!Number.isSafeInteger(total) || total > servicePlan(account!.plan).monthlyCreditMicroUsd) throw new Error('Invalid service credit balance. Existing data has not been changed.');
    totals.set(key, total);
  }
}
export function creditBalance(data: ServiceData, account: ServiceAccount, month: string) {
  const includedMicroUsd = servicePlan(account.plan).monthlyCreditMicroUsd;
  const legacyPeriod = account.legacyCreditPeriods?.includes(month) ?? false;
  const usedMicroUsd = legacyPeriod ? includedMicroUsd : data.calls.filter(call => call.accountId === account.id && call.charge?.period === month).reduce((sum, call) => sum + call.charge!.amountMicroUsd, 0);
  const [year, calendarMonth] = month.split('-').map(Number);
  return { unit: 'micro-USD', includedMicroUsd, usedMicroUsd, remainingMicroUsd: Math.max(0, includedMicroUsd - usedMicroUsd),
    resetsAt: new Date(Date.UTC(year, calendarMonth, 1)).toISOString(), rollover: false,
    ...(legacyPeriod ? { migration: 'legacy-unpriced-period-exhausted' } : {}) };
}

/** One long-lived control plane owns this persistent directory. Never use this
 * file store on an ephemeral serverless filesystem or across multiple replicas. */
export class ServiceStore {
  private data: ServiceData = { version: 3, accounts: [], calls: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lockId = randomUUID();
  private constructor(readonly directory: string, private readonly database?: PostgresPersistence) {}
  get storage() { return this.database ? 'postgres-single-owner' : 'single-process-persistent-volume'; }
  static async open(directory: string, options: { databaseUrl?: string; schema?: string } = {}) {
    const database = options.databaseUrl ? await PostgresPersistence.open(options.databaseUrl, { schema: options.schema }) : undefined;
    const store = new ServiceStore(directory, database);
    if (database) {
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        store.data = await database.load();
        validateCreditLedger(store.data);
        await store.recover();
        return store;
      } catch (error) { await database.close(); throw error; }
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const lockFile = join(directory, 'service.lock');
    try {
      const file = await open(lockFile, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify({ pid: process.pid, id: store.lockId })); }
      finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // Do not reap stale locks automatically: two starters could remove a new
      // owner's lock between inspection and unlink and both enter the ledger.
      throw new Error('The service data directory is locked. Stop its owner; after a crash, confirm no process uses this directory before removing service.lock.');
    }
    try {
      store.data = nativeLedger(await readJson<Record<string, unknown>>(join(directory, 'service.json'), store.data as unknown as Record<string, unknown>));
      await store.recover();
      return store;
    } catch (error) { await store.close(); throw error; }
  }
  private async recover() {
    // A worker may have executed before the control plane died. Preserve its
    // admission and prohibit a replay from allocating another billable worker.
    await this.update(data => {
        for (const account of data.accounts) {
          for (const workspace of Object.values(account.workspaces)) if (['preparing', 'running'].includes(workspace.record.state)) {
            workspace.record.state = 'failed';
            workspace.record.error = 'The service stopped before this workspace operation completed. Inspect provider evidence before submitting a new request.';
            workspace.record.finishedAt = new Date().toISOString();
          }
        }
        for (const call of data.calls) if (call.state === 'running') {
          call.state = 'indeterminate'; call.finishedAt = new Date().toISOString();
          call.error = { status: 409, code: 'execution_indeterminate', message: 'Execution was interrupted. Inspect provider evidence before submitting a new request.' };
          if (call.events) call.events.push({ at: call.finishedAt, type: 'indeterminate', message: call.error.message });
        }
      });
  }
  snapshot() { this.database?.assertHealthy(); return structuredClone(this.data); }
  async update<T>(change: (data: ServiceData) => T): Promise<T> {
    const operation = this.queue.then(async () => {
      const next = structuredClone(this.data);
      const result = change(next);
      if (this.database) await this.database.save(next, this.data);
      else await saveJson(join(this.directory, 'service.json'), next);
      this.data = next;
      return structuredClone(result);
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
  async createAccount(name: string, plan: PlanId) {
    servicePlan(plan);
    if (!/^[a-z][a-z0-9-]{1,63}$/.test(name)) throw new Error('Use a 2–64 character lowercase account name.');
    const token = `xent_s_${randomBytes(32).toString('base64url')}`;
    const account = await this.update(data => {
      if (data.accounts.some(account => account.name === name)) throw new Error('Account name already exists.');
      const account: ServiceAccount = { id: randomUUID(), name, plan, credentialHash: credentialHash(token), createdAt: new Date().toISOString(), workspaces: {} };
      data.accounts.push(account);
      return { id: account.id, name, plan };
    });
    return { ...account, token };
  }
  async accountForIdentity(identity: ClerkServiceIdentity) {
    const existing = this.data.accounts.find(account => account.identity?.provider === identity.provider && account.identity.issuer === identity.issuer && account.identity.userId === identity.userId);
    if (existing) return structuredClone(existing);
    return this.update(data => {
      const existing = data.accounts.find(account => account.identity?.provider === identity.provider && account.identity.issuer === identity.issuer && account.identity.userId === identity.userId);
      if (existing) return existing;
      const account: ServiceAccount = { id: randomUUID(), name: `clerk-${credentialHash(JSON.stringify([identity.issuer, identity.userId])).slice(0, 58)}`,
        identity: { ...identity }, plan: 'free', createdAt: new Date().toISOString(), workspaces: {} };
      data.accounts.push(account);
      return account;
    });
  }
  async rotateCredential(id: string) {
    const token = `xent_s_${randomBytes(32).toString('base64url')}`;
    await this.update(data => {
      const account = data.accounts.find(account => account.id === id);
      if (!account) throw new Error('Unknown account.');
      if (account.identity) throw new Error('Clerk accounts authenticate through Clerk sessions.');
      account.credentialHash = credentialHash(token);
    });
    return { id, token };
  }
  async close() {
    await this.queue;
    if (this.database) { await this.database.close(); return; }
    const file = join(this.directory, 'service.lock');
    try {
      const lock = JSON.parse(await readFile(file, 'utf8'));
      if (lock.id === this.lockId) await rm(file);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
