import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { readJson, saveJson } from './storage.js';

interface AgentRecord { id: string; name: string; tokenHash: string; createdAt: string; revokedAt?: string }
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
export class AgentRegistry {
  private records: AgentRecord[] = [];
  private mutation: Promise<unknown> = Promise.resolve();
  constructor(private readonly directory: string) {}
  async init() {
    const records = await readJson<unknown>(join(this.directory, 'agents.json'), []);
    if (!Array.isArray(records) || records.some(record => !record || typeof record.id !== 'string' || typeof record.name !== 'string'
      || typeof record.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.tokenHash) || typeof record.createdAt !== 'string'
      || (record.revokedAt !== undefined && typeof record.revokedAt !== 'string'))) throw new Error('Stored agent registry is invalid.');
    this.records = records;
  }
  async register(name: string) {
    return this.mutate(async () => {
      if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(name)) throw new Error('Agent name must use 2–64 lowercase letters, numbers, or hyphens.');
      if (this.records.some(a => a.name === name && !a.revokedAt)) throw new Error('Agent name already registered. Reuse its token or revoke it first.');
      if (this.records.filter(a => !a.revokedAt).length >= 50) throw new Error('Workspace agent limit reached.');
      const token = `xen_${randomBytes(32).toString('base64url')}`;
      const record = { id: randomUUID(), name, tokenHash: hash(token), createdAt: new Date().toISOString() };
      const next = [...this.records, record];
      await saveJson(join(this.directory, 'agents.json'), next); this.records = next;
      return { ...this.public(record), token, scope: 'workspace:read workspace:write runs:execute' };
    });
  }
  authenticate(header?: string) {
    if (typeof header !== 'string' || !/^Bearer xen_[A-Za-z0-9_-]{43}$/.test(header)) return undefined;
    const digest = Buffer.from(hash(header.slice(7)), 'hex');
    const agent = this.records.find(a => !a.revokedAt && timingSafeEqual(Buffer.from(a.tokenHash, 'hex'), digest));
    return agent ? this.public(agent) : undefined;
  }
  list() { return this.records.map(a => this.public(a)); }
  async revoke(id: string) {
    return this.mutate(async () => {
      const record = this.records.find(a => a.id === id); if (!record) throw new Error('Agent not found.');
      const next = this.records.map(a => a.id === id ? { ...a, revokedAt: new Date().toISOString() } : a);
      await saveJson(join(this.directory, 'agents.json'), next); this.records = next;
      return { revoked: true };
    });
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(operation);
    this.mutation = result.catch(() => {});
    return result;
  }
  private public({ tokenHash: _tokenHash, ...record }: AgentRecord) { return record; }
}
