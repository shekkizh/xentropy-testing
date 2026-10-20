import { Pool, type PoolClient } from 'pg';
import { jsonEqual, type Json, type Run, type Workflow } from './model.js';
export interface Invocation {
    id: string;
    nodeId?: string;
    dependencyId?: string;
    instanceId: string;
    input: Json;
    key: string;
    status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'indeterminate';
    output?: Json;
    error?: string;
    sessionId?: string;
    dispatchAt?: string;
    acceptedAt?: string;
    cleanupPending?: boolean;
    usage?: {
        inputTokens: number;
        outputTokens: number;
        costUsd?: number;
    };
    createdAt: string;
    finishedAt?: string;
}
export interface RunRecord {
    run: Run;
    states: Record<string, Json>;
    invocations: Invocation[];
    credits: number;
    runnerHeartbeatAt?: string;
    pricing: {
        invocationCredits: number;
        maxRunCredits: number;
        model: string;
    };
}
export interface RunnerToken {
    id: string;
    account: string;
    hash: string;
    name: string;
    workflowId?: string;
    createdAt: string;
    expiresAt: string;
}
export interface GraphStore {
    initialize(): Promise<void>;
    staleRuns(): Promise<{
        account: string;
        id: string;
    }[]>;
    cleanupRuns(): Promise<{
        account: string;
        id: string;
    }[]>;
    balance(account: string): Promise<{
        remaining: number;
        monthlyLimit: number;
    }>;
    saveWorkflow(account: string, workflow: Workflow): Promise<Workflow>;
    workflows(account: string): Promise<Workflow[]>;
    createRun(account: string, record: RunRecord, savedOnly?: boolean): Promise<Run>;
    runs(account: string): Promise<Run[]>;
    transaction<T>(account: string, id: string, fn: (record: RunRecord) => T | Promise<T>): Promise<T>;
    token(hash: string): Promise<RunnerToken | undefined>;
    tokens(account: string): Promise<RunnerToken[]>;
    saveToken(token: RunnerToken): Promise<void>;
    revokeToken(account: string, id: string): Promise<void>;
}
/** Each session locks only its own row. Never holds a DB transaction across inference. */
export class PostgresGraphStore implements GraphStore {
    constructor(readonly pool: Pool, readonly monthlyLimit = 100, readonly maxActiveRuns = 8) {
        if (!Number.isSafeInteger(monthlyLimit) || monthlyLimit < 1 || !Number.isSafeInteger(maxActiveRuns) || maxActiveRuns < 1)
            throw new Error("Invalid account limits");
    }
    async initialize() {
        await this.pool.query(`CREATE TABLE IF NOT EXISTS graph_accounts(account text PRIMARY KEY,month text NOT NULL,spent integer NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS graph_workflows(account text NOT NULL,id text NOT NULL,revision integer NOT NULL,body jsonb NOT NULL,PRIMARY KEY(account,id)); CREATE TABLE IF NOT EXISTS graph_runs(account text NOT NULL,id text NOT NULL,body jsonb NOT NULL,PRIMARY KEY(account,id)); CREATE TABLE IF NOT EXISTS graph_tokens(id text PRIMARY KEY,account text NOT NULL,hash text UNIQUE NOT NULL,body jsonb NOT NULL);`);
    }
    async saveWorkflow(account: string, w: Workflow) {
        const result = await this.pool.query(`INSERT INTO graph_workflows(account,id,revision,body) VALUES($1,$2,1,jsonb_set($3::jsonb,'{revision}','1')) ON CONFLICT(account,id) DO UPDATE SET revision=graph_workflows.revision+1, body=jsonb_set($3::jsonb,'{revision}',to_jsonb(graph_workflows.revision+1)) RETURNING body`, [
            account, w.id, JSON.stringify(w)
        ]);
        return result.rows[0].body as Workflow;
    }
    async workflows(account: string) {
        return (await this.pool.query('SELECT body FROM graph_workflows WHERE account=$1 ORDER BY id', [
            account
        ])).rows.map(r => r.body as Workflow);
    }
    private async accountLock(c: PoolClient, account: string) {
        const month = new Date().toISOString().slice(0, 7);
        await c.query('INSERT INTO graph_accounts(account,month,spent) VALUES($1,$2,0) ON CONFLICT(account) DO NOTHING', [
            account, month
        ]);
        const row = (await c.query('SELECT month,spent FROM graph_accounts WHERE account=$1 FOR UPDATE', [
            account
        ])).rows[0];
        if (row.month !== month) {
            await c.query('UPDATE graph_accounts SET month=$2,spent=0 WHERE account=$1', [
                account, month
            ]);
            row.spent = 0;
        }
        return Number(row.spent);
    }
    async balance(account: string) {
        const result = await this.pool.query('SELECT month,spent FROM graph_accounts WHERE account=$1', [
            account
        ]);
        const spent = result.rows[0]?.month === new Date().toISOString().slice(0, 7) ? Number(result.rows[0].spent) : 0;
        return {
            remaining: Math.max(0, this.monthlyLimit - spent), monthlyLimit: this.monthlyLimit
        };
    }
    async cleanupRuns() {
        return (await this.pool.query("SELECT account,id FROM graph_runs WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(body->'invocations') v WHERE v->>'cleanupPending'='true' AND v->>'status' NOT IN ('queued','running','indeterminate')) LIMIT 100")).rows as {
            account: string;
            id: string;
        }[];
    }
    async staleRuns() {
        return (await this.pool.query("SELECT account,id FROM graph_runs WHERE body->'run'->>'status' IN ('running','interrupted') AND (body->'run'->>'updatedAt')::timestamptz < now() - interval '24 hours' LIMIT 100")).rows as {
            account: string;
            id: string;
        }[];
    }
    async createRun(account: string, record: RunRecord, savedOnly = false): Promise<Run> {
        const c = await this.pool.connect();
        try {
            await c.query('BEGIN');
            await this.accountLock(c, account);
            const existing = (await c.query('SELECT body FROM graph_runs WHERE account=$1 AND id=$2', [
                account, record.run.id
            ])).rows[0]?.body as RunRecord | undefined;
            if (existing) {
                if (existing.run.location !== record.run.location || !jsonEqual(existing.run.workflow as unknown as Json, record.run.workflow as unknown as Json) || !jsonEqual(existing.run.testCase as unknown as Json, record.run.testCase as unknown as Json))
                    throw Object.assign(new Error('Run admission idempotency key conflict'), {
                        statusCode: 409
                    });
                await c.query('COMMIT');
                return existing.run;
            }
            if (savedOnly) {
                const saved = (await c.query('SELECT body FROM graph_workflows WHERE account=$1 AND id=$2', [
                    account, record.run.workflow.id
                ])).rows[0]?.body as Workflow | undefined;
                if (!saved || !jsonEqual(saved as unknown as Json, record.run.workflow as unknown as Json))
                    throw Object.assign(new Error('Runner requires the saved workflow revision'), {
                        statusCode: 403
                    });
            }
            const count = await c.query("SELECT count(*) FROM graph_runs WHERE account=$1 AND body->'run'->>'status' IN ('running','interrupted')", [
                account
            ]);
            if (Number(count.rows[0].count) >= this.maxActiveRuns)
                throw Object.assign(new Error('Active run limit reached; close an existing run'), {
                    statusCode: 429
                });
            await c.query('INSERT INTO graph_runs(account,id,body) VALUES($1,$2,$3)', [
                account, record.run.id, JSON.stringify(record)
            ]);
            await c.query('COMMIT');
            return record.run;
        }
        catch (e) {
            await c.query('ROLLBACK');
            throw e;
        }
        finally {
            c.release();
        }
    }
    async runs(account: string) {
        return (await this.pool.query("SELECT body FROM graph_runs WHERE account=$1 ORDER BY (body->'run'->>'createdAt')::timestamptz DESC, id DESC LIMIT 100", [
            account
        ])).rows.map(r => (r.body as RunRecord).run);
    }
    async transaction<T>(account: string, id: string, fn: (record: RunRecord) => T | Promise<T>): Promise<T> {
        const c: PoolClient = await this.pool.connect();
        try {
            await c.query('BEGIN');
            const spent = await this.accountLock(c, account);
            const r = await c.query('SELECT body FROM graph_runs WHERE account=$1 AND id=$2 FOR UPDATE', [
                account, id
            ]);
            if (!r.rows[0])
                throw Object.assign(new Error('Run not found'), {
                    statusCode: 404
                });
            const record = r.rows[0].body as RunRecord;
            const before = record.credits;
            const result = await fn(record);
            const charge = record.credits - before;
            if (charge > 0) {
                const pending = await c.query("SELECT count(*) FROM graph_runs, jsonb_array_elements(body->'invocations') v WHERE account=$1 AND v->>'status' IN ('queued','running','indeterminate')", [
                    account
                ]);
                if (Number(pending.rows[0].count) >= 32)
                    throw Object.assign(new Error('Concurrent invocation limit reached'), {
                        statusCode: 429
                    });
                if (spent + charge > this.monthlyLimit)
                    throw Object.assign(new Error('Monthly account credit budget exhausted'), {
                        statusCode: 402
                    });
                await c.query('UPDATE graph_accounts SET spent=spent+$2 WHERE account=$1', [
                    account, charge
                ]);
            }
            await c.query('UPDATE graph_runs SET body=$3 WHERE account=$1 AND id=$2', [
                account, id, JSON.stringify(record)
            ]);
            await c.query('COMMIT');
            return result;
        }
        catch (e) {
            await c.query('ROLLBACK');
            throw e;
        }
        finally {
            c.release();
        }
    }
    async token(hash: string) {
        return (await this.pool.query('SELECT body FROM graph_tokens WHERE hash=$1', [
            hash
        ])).rows[0]?.body as RunnerToken | undefined;
    }
    async tokens(account: string) {
        return (await this.pool.query('SELECT body FROM graph_tokens WHERE account=$1', [
            account
        ])).rows.map(r => r.body as RunnerToken);
    }
    async saveToken(t: RunnerToken) {
        await this.pool.query('INSERT INTO graph_tokens(id,account,hash,body) VALUES($1,$2,$3,$4)', [
            t.id, t.account, t.hash, JSON.stringify(t)
        ]);
    }
    async revokeToken(account: string, id: string) {
        await this.pool.query('DELETE FROM graph_tokens WHERE account=$1 AND id=$2', [
            account, id
        ]);
    }
}
