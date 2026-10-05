import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, saveJson } from '../platform/storage.js';
import type { ComponentPackage } from '@xentropy/service-core';
import { servicePlan, type PlanId } from './plans.js';
import type { HostedComponentRecord } from '../hosting/vercel.js';
import type { ServiceRecord, ServiceWorkspaceSpec } from '../platform/service-workspaces.js';
import type { HostedServiceWorkspaceResult } from '../hosting/service-workspace.js';

export const credentialHash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface PublishedComponent { latest: string; revisions: Record<string, ComponentPackage> }
export interface StoredServiceWorkspace { record: ServiceRecord; spec: ServiceWorkspaceSpec }
export interface ServiceAccount {
  id: string; name: string; credentialHash: string; plan: PlanId; createdAt: string;
  components: Record<string, PublishedComponent>;
  workspaces: Record<string, StoredServiceWorkspace>;
}
export interface ServiceCall {
  id: string; accountId: string; key: string; fingerprint: string;
  componentId?: string; revision?: string; model?: string;
  kind?: 'component' | 'workspace'; workspaceId?: string; operation?: 'prepare' | 'run';
  startedAt: string; finishedAt?: string; state: 'running' | 'completed' | 'failed' | 'indeterminate';
  durationMs?: number; record?: HostedComponentRecord; workspaceResult?: HostedServiceWorkspaceResult; error?: { code: string; message: string; status: number };
}
export interface ServiceData { version: 1; accounts: ServiceAccount[]; calls: ServiceCall[] }

/** One long-lived control plane owns this persistent directory. Never use this
 * file store on an ephemeral serverless filesystem or across multiple replicas. */
export class ServiceStore {
  private data: ServiceData = { version: 1, accounts: [], calls: [] };
  private queue: Promise<unknown> = Promise.resolve();
  private readonly lockId = randomUUID();
  private constructor(readonly directory: string) {}
  static async open(directory: string) {
    const store = new ServiceStore(directory);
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
      store.data = await readJson(join(directory, 'service.json'), store.data);
      if (store.data.version !== 1 || !Array.isArray(store.data.accounts) || !Array.isArray(store.data.calls)) throw new Error('Unsupported service store.');
      // A worker may have executed before the control plane died. Preserve its
      // admission and prohibit a replay from allocating another billable worker.
      await store.update(data => {
        for (const account of data.accounts) {
          account.workspaces ??= {};
          for (const workspace of Object.values(account.workspaces)) if (['preparing', 'running'].includes(workspace.record.state)) {
            workspace.record.state = 'failed';
            workspace.record.error = 'The service stopped before this workspace operation completed. Inspect provider evidence before submitting a new request.';
            workspace.record.finishedAt = new Date().toISOString();
          }
        }
        for (const call of data.calls) if (call.state === 'running') {
          call.state = 'indeterminate'; call.finishedAt = new Date().toISOString();
          call.error = { status: 409, code: 'execution_indeterminate', message: 'Execution was interrupted. Inspect provider evidence before submitting a new request.' };
        }
      });
      return store;
    } catch (error) { await store.close(); throw error; }
  }
  snapshot() { return structuredClone(this.data); }
  async update<T>(change: (data: ServiceData) => T): Promise<T> {
    const operation = this.queue.then(async () => {
      const next = structuredClone(this.data);
      const result = change(next);
      await saveJson(join(this.directory, 'service.json'), next);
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
      const account: ServiceAccount = { id: randomUUID(), name, plan, credentialHash: credentialHash(token), createdAt: new Date().toISOString(), components: {}, workspaces: {} };
      data.accounts.push(account);
      return { id: account.id, name, plan };
    });
    return { ...account, token };
  }
  async rotateCredential(id: string) {
    const token = `xent_s_${randomBytes(32).toString('base64url')}`;
    await this.update(data => {
      const account = data.accounts.find(account => account.id === id);
      if (!account) throw new Error('Unknown account.');
      account.credentialHash = credentialHash(token);
    });
    return { id, token };
  }
  async close() {
    await this.queue;
    const file = join(this.directory, 'service.lock');
    try {
      const lock = JSON.parse(await readFile(file, 'utf8'));
      if (lock.id === this.lockId) await rm(file);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}
