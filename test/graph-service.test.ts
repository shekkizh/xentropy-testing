import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { PostgresGraphStore } from '../src/graph/store.js';
import { createGraphServer } from '../src/graph/server.js';
import type { EveRuntime, SimulationContext, SimulationResult } from '../src/graph/eve.js';
import type { Workflow } from '../src/graph/model.js';
const workflow: Workflow = {
    id: 'checkout', revision: 1, name: 'Checkout', services: [
        {
            id: 'stock', revision: 1, name: 'Inventory', instructions: 'Reserve stock', files: [], operations: [
                {
                    id: 'reserve', name: 'Reserve', outputSchema: {
                        type: 'object', properties: {
                            count: {
                                type: 'number'
                            }
                        }, required: [
                            'count'
                        ]
                    }
                }
            ], initialState: {
                count: 0
            }
        }
    ], nodes: [
        {
            id: 'first', serviceId: 'stock', operationId: 'reserve', instanceId: 'inventory', mode: 'simulate', dependsOn: [], input: {
                quantity: 1
            }, bindings: []
        }, {
            id: 'second', serviceId: 'stock', operationId: 'reserve', instanceId: 'inventory', mode: 'simulate', dependsOn: [
                'first'
            ], input: {
                quantity: 1
            }, bindings: []
        }
    ], tests: [
        {
            id: 'happy', name: 'Happy', input: {}, assertions: [
                {
                    nodeId: 'second', path: '/count', equals: 2
                }
            ]
        }
    ]
};
class FakeEve implements EveRuntime {
    contexts: SimulationContext[] = [];
    results = new Map<string, SimulationResult>();
    cancelled: string[] = [];
    uncertain = false;
    async create() {
        return `session-${this.results.size}-${this.contexts.length}`;
    }
    async send(id: string, c: SimulationContext) {
        this.contexts.push(structuredClone(c));
        if (this.uncertain)
            throw new Error('disconnect');
        const count = (c.state as {
            count: number;
        }).count + 1;
        this.results.set(id, {
            status: 'completed', output: {
                count
            }, state: {
                count
            }
        });
    }
    async poll(id: string) {
        return this.results.get(id) ?? {
            status: 'running' as const
        };
    }
    async cancel(id: string) {
        this.cancelled.push(id);
    }
}
async function fixture(limit = 100, maxRuns = 8) {
    const db = new PGlite();
    let connectionQueue: Promise<void> = Promise.resolve();
    const pool = {
        query: async (sql: string, params?: unknown[]) => sql.includes('; CREATE') ? {
            rows: await db.exec(sql)
        } : db.query(sql, params), connect: async () => {
            const prior = connectionQueue;
            let release!: () => void;
            connectionQueue = new Promise<void>(resolve => {
                release = resolve;
            });
            await prior;
            return {
                query: (sql: string, params?: unknown[]) => db.query(sql, params), release
            };
        }
    } as unknown as Pool;
    const store = new PostgresGraphStore(pool, limit, maxRuns);
    const eve = new FakeEve();
    const app = await createGraphServer({
        store, eve, authenticate: async (auth) => auth === 'Bearer human' ? 'account-a' : auth === 'Bearer other' ? 'account-b' : null, origins: [
            'https://app.example'
        ], invocationCredits: 2, maxRunCredits: 4, model: 'test-model', cronSecret: 'cron-secret'
    });
    const request = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) => app.inject({
        method, url: `/v1/graph${url}`, payload: payload === undefined ? undefined : JSON.stringify(payload), headers: {
            ...(payload === undefined ? {} : {
                'content-type': 'application/json'
            }), authorization: 'Bearer human', ...headers
        }
    });
    return {
        db, store, eve, app, request, async close() {
            await app.close();
            await db.close();
        }
    };
}
test('durable admission, isolation, state progression, assertions, fresh sessions', async () => {
    const f = await fixture();
    try {
        const saved = await f.request('POST', '/workflows', workflow);
        assert.equal(saved.statusCode, 200);
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'browser'
        })).json();
        const first = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        })).json();
        assert.equal(first.status, 'running');
        const duplicate = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        })).json();
        assert.equal(duplicate.id, first.id);
        assert.equal(f.eve.contexts.length, 1);
        assert.equal(duplicate.status, 'completed');
        assert.equal((await f.request('GET', `/runs/${run.id}`, undefined, {
            authorization: 'Bearer other'
        })).statusCode, 404);
        const second = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'second', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'second'
        })).json();
        assert.deepEqual(f.eve.contexts[1].state, {
            count: 1
        });
        assert.ok(!('testCase' in f.eve.contexts[1]));
        await f.request('GET', `/runs/${run.id}/invocations/${second.id}`);
        const finished = (await f.request('POST', `/runs/${run.id}/finish`, {
            status: 'passed'
        })).json();
        assert.equal(finished.status, 'passed');
        assert.equal(finished.nodes.second.status, 'passed');
        await f.store.transaction('account-a', run.id, r => {
            assert.deepEqual(r.states, {});
            assert.equal(r.credits, 4);
        });
        const fresh = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'browser'
        })).json();
        await f.request('POST', `/runs/${fresh.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        });
        assert.deepEqual(f.eve.contexts[2].state, {
            count: 0
        });
    }
    finally {
        await f.close();
    }
});
test('reject forged output, premature nodes, mismatched input, invalid origins and unauthenticated requests', async () => {
    const f = await fixture();
    try {
        assert.equal((await f.request('GET', '/runs', undefined, {
            authorization: ''
        })).statusCode, 401);
        assert.equal((await f.request('GET', '/capabilities', undefined, {
            origin: 'https://evil.example'
        })).statusCode, 403);
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        assert.equal((await f.request('POST', `/runs/${run.id}/finish`, {
            status: 'passed'
        })).statusCode, 409);
        assert.equal((await f.request('PUT', `/runs/${run.id}/nodes/first`, {
            result: {
                nodeId: 'first', source: 'simulate', status: 'passed'
            }
        })).statusCode, 403);
        assert.equal((await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'second', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'second'
        })).statusCode, 409);
        assert.equal((await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 9
            }
        }, {
            'idempotency-key': 'first'
        })).statusCode, 409);
    }
    finally {
        await f.close();
    }
});
test('uncertain dispatch is never replayed; cancel removes working state', async () => {
    const f = await fixture();
    try {
        f.eve.uncertain = true;
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        const v = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        })).json();
        assert.equal(v.status, 'indeterminate');
        await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        });
        assert.equal(f.eve.contexts.length, 1);
        await f.request('POST', `/runs/${run.id}/cancel`);
        await f.store.transaction('account-a', run.id, r => {
            assert.deepEqual(r.states, {});
            assert.equal(r.invocations[0].status, 'cancelled');
        });
        assert.equal((await f.request('POST', `/runs/${run.id}/finish`, {
            status: 'failed'
        })).json().status, 'failed');
    }
    finally {
        await f.close();
    }
});
test('scoped runner tokens are hashed, expire and revoke; cannot edit or escape workflow', async () => {
    const f = await fixture();
    try {
        const saved = (await f.request('POST', '/workflows', workflow)).json();
        const issued = (await f.request('POST', '/tokens', {
            name: 'local', workflowId: 'checkout'
        })).json();
        const headers = {
            authorization: `Bearer ${issued.token}`
        };
        const listing = (await f.request('GET', '/tokens')).json();
        assert.ok(!JSON.stringify(listing).includes(issued.token));
        assert.equal((await f.request('POST', '/workflows', workflow, headers)).statusCode, 403);
        assert.equal((await f.request('POST', '/runs', {
            workflow: saved, testCaseId: 'happy', location: 'local'
        }, headers)).statusCode, 200);
        assert.equal((await f.request('POST', '/runs', {
            workflow: {
                ...saved, id: 'elsewhere'
            }, testCaseId: 'happy', location: 'local'
        }, headers)).statusCode, 403);
        await f.request('DELETE', `/tokens/${issued.id}`);
        assert.equal((await f.request('GET', '/runs', undefined, headers)).statusCode, 401);
    }
    finally {
        await f.close();
    }
});
test('monthly quota and active-run admission cannot be bypassed with fresh runs', async () => {
    const f = await fixture(2, 2);
    try {
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        });
        const second = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        assert.equal((await f.request('POST', `/runs/${second.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        })).statusCode, 402);
        assert.equal((await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).statusCode, 429);
        assert.deepEqual((await f.request('GET', '/balance')).json(), {
            remaining: 0, monthlyLimit: 2
        });
        assert.equal(f.eve.contexts.length, 1);
        await f.store.transaction('account-a', second.id, r => assert.equal(r.invocations.length, 0));
    }
    finally {
        await f.close();
    }
});
test('maintenance cancels stale sessions and releases state with protected cron authorization', async () => {
    const f = await fixture();
    try {
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        });
        await f.store.transaction('account-a', run.id, r => {
            r.run.updatedAt = '2000-01-01T00:00:00Z';
        });
        assert.equal((await f.request('GET', '/maintenance')).statusCode, 401);
        assert.equal((await f.request('GET', '/maintenance', undefined, {
            authorization: 'Bearer cron-secret'
        })).json().closed, 1);
        await f.store.transaction('account-a', run.id, r => {
            assert.equal(r.run.status, 'cancelled');
            assert.deepEqual(r.states, {});
        });
        assert.equal(f.eve.cancelled.length, 1);
    }
    finally {
        await f.close();
    }
});
test('invalid agent output does not publish state and leaves a failed server observation', async () => {
    const f = await fixture();
    try {
        const run = (await f.request('POST', '/runs', {
            workflow, testCaseId: 'happy', location: 'local'
        })).json();
        const v = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                quantity: 1
            }
        }, {
            'idempotency-key': 'first'
        })).json();
        f.eve.results.set('session-0-0', {
            status: 'completed', output: {
                count: 'wrong'
            }, state: {
                count: 10
            }
        });
        const polled = (await f.request('GET', `/runs/${run.id}/invocations/${v.id}`)).json();
        assert.equal(polled.status, 'failed');
        await f.store.transaction('account-a', run.id, r => {
            assert.deepEqual(r.states.inventory, {
                count: 0
            });
            assert.equal(r.run.nodes.first.status, 'failed');
        });
    }
    finally {
        await f.close();
    }
});
test('JSON object order does not conflict; explicit null state and stale presence survive storage', async () => {
    const f = await fixture();
    try {
        const w = structuredClone(workflow);
        w.nodes[0].input = {
            longkey: 1, a: 2
        };
        const run = (await f.request('POST', '/runs', {
            workflow: w, testCaseId: 'happy', location: 'local'
        })).json();
        const first = (await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                a: 2, longkey: 1
            }
        }, {
            'idempotency-key': 'stable'
        })).json();
        const again = await f.request('POST', `/runs/${run.id}/invocations`, {
            nodeId: 'first', input: {
                longkey: 1, a: 2
            }
        }, {
            'idempotency-key': 'stable'
        });
        assert.equal(again.statusCode, 202);
        assert.equal(again.json().id, first.id);
        w.tests[0].initialState = {
            inventory: null
        };
        const nullRun = (await f.request('POST', '/runs', {
            workflow: w, testCaseId: 'happy', location: 'local'
        })).json();
        await f.store.transaction('account-a', nullRun.id, r => {
            assert.equal(r.states.inventory, null);
            r.runnerHeartbeatAt = '2000-01-01T00:00:00Z';
        });
        assert.equal((await f.request('GET', `/runs/${nullRun.id}`)).json().status, 'interrupted');
        assert.equal((await f.request('POST', `/runs/${nullRun.id}/heartbeat`)).json().status, 'running');
    }
    finally {
        await f.close();
    }
});
test('Eve finite event streams distinguish terminal, approval-wait, and completed structured results', async () => {
    const { HostedEveRuntime } = await import('../src/graph/eve.js');
    const runtime = new HostedEveRuntime('https://runtime.example', 'test-token');
    let events: unknown[] = [];
    (runtime as unknown as {
        client: unknown;
    }).client = {
        sessions: {
            attach: () => ({
                stream: async function* () {
                    for (const event of events)
                        yield event;
                }
            })
        }
    };
    events = [
        {
            type: 'session.completed', data: {}
        }
    ];
    assert.equal((await runtime.poll('id')).status, 'failed');
    events = [
        {
            type: 'input.requested', data: {}
        }
    ];
    assert.match((await runtime.poll('id')).error!, /input or budget/);
    events = [
        {
            type: 'result.completed', data: {
                result: {
                    output: {
                        ok: true
                    }, state: null
                }
            }
        }, {
            type: 'turn.completed', data: {}
        }, {
            type: 'session.completed', data: {}
        }
    ];
    assert.deepEqual(await runtime.poll('id'), {
        status: 'completed', output: {
            ok: true
        }, state: null, usage: {
            inputTokens: 0, outputTokens: 0
        }
    });
});
test('run admission is atomic and recoverable after a lost response, without duplicating or resurrecting sessions', async () => {
    const f = await fixture(100, 1);
    try {
        const body = {
            workflow, testCaseId: 'happy', location: 'browser'
        };
        const headers = {
            'idempotency-key': 'lost-admission'
        };
        const [first, retry] = await Promise.all([
            f.request('POST', '/runs', body, headers), f.request('POST', '/runs', body, headers)
        ]);
        assert.equal(first.statusCode, 200);
        assert.equal(retry.statusCode, 200);
        const id = first.json().id;
        assert.equal(retry.json().id, id);
        assert.equal((await f.request('GET', '/runs')).json().runs.length, 1);
        assert.equal((await f.request('POST', '/runs', {
            ...body, location: 'local'
        }, headers)).statusCode, 409);
        const other = await f.request('POST', '/runs', body, {
            ...headers, authorization: 'Bearer other'
        });
        assert.equal(other.statusCode, 200);
        assert.notEqual(other.json().id, id);
        await f.request('POST', `/runs/${id}/cancel`);
        const recovered = await f.request('POST', '/runs', body, headers);
        assert.equal(recovered.json().id, id);
        assert.equal(recovered.json().status, 'cancelled');
        assert.equal((await f.request('GET', '/runs')).json().runs.length, 1);
    }
    finally {
        await f.close();
    }
});
test('runner can recover admission of a pinned revision after the saved workflow advances', async () => {
    const f = await fixture();
    try {
        const saved = (await f.request('POST', '/workflows', workflow)).json();
        const token = (await f.request('POST', '/tokens', {
            name: 'runner', workflowId: workflow.id
        })).json().token;
        const headers = {
            authorization: `Bearer ${token}`, 'idempotency-key': 'pinned-admission'
        };
        const body = {
            workflow: saved, testCaseId: 'happy', location: 'local'
        };
        const first = await f.request('POST', '/runs', body, headers);
        assert.equal(first.statusCode, 200);
        await f.request('POST', '/workflows', {
            ...workflow, name: 'New revision'
        });
        const retry = await f.request('POST', '/runs', body, headers);
        assert.equal(retry.statusCode, 200);
        assert.equal(retry.json().id, first.json().id);
        assert.equal(retry.json().workflow.revision, 1);
        assert.equal((await f.request('POST', '/runs', body, {
            ...headers, 'idempotency-key': 'different-admission'
        })).statusCode, 403);
    }
    finally {
        await f.close();
    }
});

test('runner diagnostics survive cancellation and history without changing simulation evidence', async () => {
    const f = await fixture();
    try {
        const run = (await f.request('POST', '/runs', { workflow, testCaseId: 'happy', location: 'browser' })).json();
        const runnerErrors = [{ nodeId: 'first', message: 'Run credit budget exhausted' }];
        const invalid = await f.request('POST', `/runs/${run.id}/finish`, { status: 'interrupted', runnerErrors: [{ nodeId: 'foreign-node', message: 'Invalid' }] });
        assert.equal(invalid.statusCode, 400);
        assert.equal((await f.request('POST', `/runs/${run.id}/finish`, { status: 'interrupted', runnerErrors: [{ message: 'x'.repeat(4001) }] })).statusCode, 400);
        await f.request('POST', `/runs/${run.id}/cancel`);
        const finished = (await f.request('POST', `/runs/${run.id}/finish`, { status: 'failed', runnerErrors })).json();
        assert.deepEqual(finished.runnerErrors, runnerErrors);
        assert.equal(finished.status, 'failed');
        assert.equal(finished.nodes.first.status, 'skipped');
        assert.equal(finished.nodes.first.output, undefined);
        const saved = (await f.request('GET', `/runs/${run.id}`)).json();
        assert.deepEqual(saved.runnerErrors, runnerErrors);
        const history = (await f.request('GET', '/runs')).json();
        assert.deepEqual(history.runs.find((item: any) => item.id === run.id).runnerErrors, runnerErrors);
        const recoverable = (await f.request('POST', '/runs', { workflow, testCaseId: 'happy', location: 'browser' })).json();
        await f.request('POST', `/runs/${recoverable.id}/finish`, { status: 'interrupted', runnerErrors: [{ message: 'Connection interrupted' }] });
        const cleared = (await f.request('POST', `/runs/${recoverable.id}/finish`, { status: 'cancelled', runnerErrors: [] })).json();
        assert.deepEqual(cleared.runnerErrors, []);
    } finally { await f.close(); }
});
