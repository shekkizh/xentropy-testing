import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { PostgresGraphStore } from '../src/graph/store.js';
import { createGraphServer } from '../src/graph/server.js';
import type { EveRuntime, SimulationContext, SimulationResult } from '../src/graph/eve.js';
import { validateWorkflow, type Workflow } from '../src/graph/model.js';
import { GraphClient } from '../src/graph/client.js';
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
async function fixture(limit = 100, maxRuns = 8, maxRunCredits = 4) {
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
        ], invocationCredits: 2, maxRunCredits, model: 'test-model', cronSecret: 'cron-secret'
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

function dependencyWorkflow(): Workflow {
    const w = structuredClone(workflow);
    w.services.push({
        id: 'app', revision: 1, name: 'Real application', instructions: 'Unrelated application behavior',
        files: [], operations: [{ id: 'call', name: 'Call dependencies' }], initialState: { unrelated: 'private' }
    });
    w.services[0].operations[0].inputSchema = {
        type: 'object', properties: { quantity: { type: 'integer', minimum: 1 } }, required: ['quantity'], additionalProperties: false
    };
    w.nodes = [{
        id: 'caller', serviceId: 'app', operationId: 'call', instanceId: 'application', mode: 'real',
        dependsOn: [], input: { start: true }, bindings: [], real: { url: 'http://127.0.0.1:8080/start', method: 'POST' }
    }];
    w.dependencies = [{
        id: 'inventory-endpoint', serviceId: 'stock', operationId: 'reserve', instanceId: 'inventory',
        path: '/inventory/reserve', port: 4319, env: 'INVENTORY_BASE_URL'
    }];
    w.tests[0].assertions = [{ nodeId: 'caller', path: '/answer', equals: 'private expected output' }];
    w.tests[0].scenarios = { inventory: 'Warehouse has stock' };
    return w;
}
async function completeCaller(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
    const url = `/runs/${runId}/nodes/caller`;
    assert.equal((await f.request('PUT', url, { result: {
        nodeId: 'caller', source: 'real', status: 'running', input: { start: true }
    } })).statusCode, 200);
    assert.equal((await f.request('PUT', url, { result: {
        nodeId: 'caller', source: 'real', status: 'passed', input: { start: true },
        httpStatus: 200, output: { answer: 'private expected output' }
    } })).statusCode, 200);
}
test('dependency definitions validate native routes, local ports, names and shared service instances', () => {
    const w = dependencyWorkflow();
    w.tests[0].initialState = { inventory: { count: 5 } };
    assert.deepEqual(validateWorkflow(w), []);
    for (const path of ['missing-slash', '//host', '/a/../b', '/a/./b', '/a?x=1', '/a#part', '/a/*', '/a/:id', '/%2e%2e/', '/a\\b']) {
        const invalid = structuredClone(w);
        invalid.dependencies![0].path = path;
        assert.ok(validateWorkflow(invalid).some(error => error.includes('literal POST path')), path);
    }
    for (const port of [0, 1023, 65536, 4320.5]) {
        const invalid = structuredClone(w);
        invalid.dependencies![0].port = port;
        assert.ok(validateWorkflow(invalid).some(error => error.includes('port')), String(port));
    }
    for (const env of ['HOME', 'PATH', 'CODEX_HOME', 'NODE_OPTIONS', 'NODE_PATH', 'LD_PRELOAD', 'DYLD_LIBRARY_PATH', 'XENTROPY_RUNNER_TOKEN', 'XENTROPY_API_URL']) {
        const invalid = structuredClone(w);
        invalid.dependencies![0].env = env;
        assert.ok(validateWorkflow(invalid).some(error => error.includes('environment name')), env);
    }
    for (const [field, value, pattern] of [
        ['env', 'lower_case', /environment name/],
        ['operationId', 'missing', /Unknown operation/],
        ['serviceId', 'missing', /Unknown operation/],
        ['instanceId', 'application', /multiple services/],
        ['responseMode', 'html', /response mode/]
    ] as const) {
        const invalid = structuredClone(w);
        Object.assign(invalid.dependencies![0], { [field]: value });
        assert.ok(validateWorkflow(invalid).some(error => pattern.test(error)), field);
    }
    for (const duplicate of [
        { ...w.dependencies![0], port: 4320, env: 'SECOND_BASE_URL' },
        { ...w.dependencies![0], id: 'second', env: 'SECOND_BASE_URL' },
        { ...w.dependencies![0], id: 'second', port: 4320 }
    ]) {
        const invalid = structuredClone(w);
        invalid.dependencies!.push(duplicate);
        assert.ok(validateWorkflow(invalid).some(error => /duplicate/.test(error)));
    }
});
test('native dependency calls repeat with dynamic inputs, scoped state, idempotency and retained evidence', async () => {
    const f = await fixture();
    try {
        const w = dependencyWorkflow();
        w.tests[0].initialState = { inventory: { count: 5 } };
        const run = (await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'local' })).json();
        assert.deepEqual(run.dependencyCalls, []);
        const url = `/runs/${run.id}/dependencies/inventory-endpoint/invocations`;
        const first = await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'first-dependency' });
        assert.equal(first.statusCode, 202, first.body);
        assert.equal(first.json().status, 'running');
        const firstId = first.json().id;
        const second = await f.request('POST', url, { input: { quantity: 3 } }, { 'idempotency-key': 'second-dependency' });
        assert.equal(second.statusCode, 202, second.body);
        assert.equal(second.json().status, 'queued');
        assert.equal(f.eve.contexts.length, 1, 'Same-instance requests serialize');
        const queuedRun = (await f.request('GET', `/runs/${run.id}`)).json();
        assert.deepEqual(queuedRun.dependencyCalls.map((call: any) => call.status), ['running', 'queued']);
        assert.deepEqual(queuedRun.nodes, {}, 'Dependency requests do not create DAG nodes');
        await completeCaller(f, run.id);
        assert.equal((await f.request('POST', `/runs/${run.id}/finish`, { status: 'passed' })).statusCode, 409);
        const replay = await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'first-dependency' });
        assert.equal(replay.json().id, firstId);
        assert.deepEqual(replay.json().output, { count: 6 });
        await f.request('GET', `/runs/${run.id}/invocations/${second.json().id}`);
        assert.equal(f.eve.contexts.length, 2);
        assert.deepEqual(f.eve.contexts[1].input, { quantity: 3 });
        assert.deepEqual(f.eve.contexts[1].state, { count: 6 });
        assert.equal(f.eve.contexts[1].scenario, 'Warehouse has stock');
        const providerContext = JSON.stringify(f.eve.contexts);
        assert.doesNotMatch(providerContext, /private expected output|Unrelated application behavior|unrelated|assertions|testCase|inventory-endpoint/);
        await f.request('GET', `/runs/${run.id}/invocations/${second.json().id}`);
        assert.equal((await f.request('POST', url, { input: { quantity: 2 } }, { 'idempotency-key': 'first-dependency' })).statusCode, 409);
        assert.equal((await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'third-dependency' })).statusCode, 402);
        assert.equal((await f.request('POST', url, { input: { quantity: 1 } }, { authorization: 'Bearer other', 'idempotency-key': 'other-account' })).statusCode, 404);
        const finished = await f.request('POST', `/runs/${run.id}/finish`, { status: 'passed' });
        assert.equal(finished.statusCode, 200, finished.body);
        assert.equal(finished.json().creditsUsed, 4);
        assert.equal(finished.json().dependencyCalls.length, 2);
        for (const call of finished.json().dependencyCalls) {
            assert.equal(call.status, 'completed');
            assert.ok(call.createdAt);
            assert.ok(call.finishedAt);
            assert.equal(call.dependencyId, 'inventory-endpoint');
        }
        assert.deepEqual(finished.json().dependencyCalls[1].output, { count: 7 });
        assert.deepEqual(Object.keys(finished.json().nodes), ['caller']);
        await f.store.transaction('account-a', run.id, record => assert.deepEqual(record.states, {}));
        const fresh = (await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'local' })).json();
        await f.request('POST', `/runs/${fresh.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 2 } }, { 'idempotency-key': 'fresh' });
        assert.deepEqual(f.eve.contexts[2].state, { count: 5 });
        assert.equal((await f.request('GET', '/runs')).json().runs.find((item: any) => item.id === run.id).dependencyCalls.length, 2);
    } finally { await f.close(); }
});
test('dependency admissions reject browsers, invalid input, unknown routes, and cross-target idempotency reuse', async () => {
    const f = await fixture();
    try {
        const w = dependencyWorkflow();
        assert.equal((await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'browser' })).statusCode, 400);
        const run = (await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'local' })).json();
        const url = `/runs/${run.id}/dependencies/inventory-endpoint/invocations`;
        for (const input of [{}, { input: { quantity: 0 } }, { input: { quantity: 'wrong' } }, { input: { quantity: 1 }, nodeId: 'caller' }]) {
            assert.equal((await f.request('POST', url, input, { 'idempotency-key': 'invalid' })).statusCode, 400);
        }
        assert.equal((await f.request('POST', url, { input: { quantity: 1 } })).statusCode, 400);
        assert.equal((await f.request('POST', `/runs/${run.id}/dependencies/missing/invocations`, { input: { quantity: 1 } }, { 'idempotency-key': 'missing' })).statusCode, 404);
        assert.equal(f.eve.contexts.length, 0);
        await f.store.transaction('account-a', run.id, record => {
            assert.equal(record.credits, 0);
            assert.equal(record.invocations.length, 0);
        });
        const shared = structuredClone(workflow);
        shared.dependencies = w.dependencies;
        const sharedRun = (await f.request('POST', '/runs', { workflow: shared, testCaseId: 'happy', location: 'local' })).json();
        const sharedNode = (await f.request('POST', `/runs/${sharedRun.id}/invocations`, { nodeId: 'first', input: { quantity: 1 } }, { 'idempotency-key': 'shared-key' })).json();
        assert.equal((await f.request('POST', `/runs/${sharedRun.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 1 } }, { 'idempotency-key': 'shared-key' })).statusCode, 409);
        const sharedDependency = (await f.request('POST', `/runs/${sharedRun.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 4 } }, { 'idempotency-key': 'shared-instance-dependency' })).json();
        assert.equal(sharedDependency.status, 'queued', 'Dependency waits for the DAG node using the same service instance');
        await f.request('GET', `/runs/${sharedRun.id}/invocations/${sharedNode.id}`);
        await f.request('GET', `/runs/${sharedRun.id}/invocations/${sharedDependency.id}`);
        assert.deepEqual(f.eve.contexts.at(-1)?.state, { count: 1 });
        await f.request('GET', `/runs/${sharedRun.id}/invocations/${sharedDependency.id}`);
        const sharedEvidence = (await f.request('GET', `/runs/${sharedRun.id}`)).json();
        assert.deepEqual(sharedEvidence.nodes.first.output, { count: 1 });
        assert.deepEqual(sharedEvidence.dependencyCalls[0].output, { count: 2 });
        assert.deepEqual(Object.keys(sharedEvidence.nodes), ['first']);
        const dependency = (await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'native-key' })).json();
        assert.equal(dependency.status, 'running');
        await f.request('POST', `/runs/${run.id}/cancel`);
        assert.equal((await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'closed' })).statusCode, 409);
    } finally { await f.close(); }
});
test('dependency failures and uncertain work prevent success; cancellation retains evidence and clears state', async () => {
    const f = await fixture();
    try {
        const w = dependencyWorkflow();
        const run = (await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'local' })).json();
        await completeCaller(f, run.id);
        f.eve.uncertain = true;
        const url = `/runs/${run.id}/dependencies/inventory-endpoint/invocations`;
        const first = (await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'uncertain' })).json();
        assert.equal(first.status, 'indeterminate');
        assert.equal((await f.request('POST', `/runs/${run.id}/finish`, { status: 'passed' })).statusCode, 409);
        const replay = (await f.request('POST', url, { input: { quantity: 1 } }, { 'idempotency-key': 'uncertain' })).json();
        assert.equal(replay.id, first.id);
        assert.equal(f.eve.contexts.length, 1);
        const second = (await f.request('POST', url, { input: { quantity: 2 } }, { 'idempotency-key': 'queued' })).json();
        assert.equal(second.status, 'queued');
        const cancelled = (await f.request('POST', `/runs/${run.id}/cancel`)).json();
        assert.deepEqual(cancelled.dependencyCalls.map((call: any) => call.status), ['cancelled', 'cancelled']);
        assert.ok(cancelled.dependencyCalls.every((call: any) => Boolean(call.finishedAt)));
        assert.deepEqual(Object.keys(cancelled.nodes), ['caller']);
        await f.store.transaction('account-a', run.id, record => assert.deepEqual(record.states, {}));
        f.eve.uncertain = false;
        const failedRun = (await f.request('POST', '/runs', { workflow: w, testCaseId: 'happy', location: 'local' })).json();
        const failed = (await f.request('POST', `/runs/${failedRun.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 1 } }, { 'idempotency-key': 'bad-output' })).json();
        const record = await f.store.transaction('account-a', failedRun.id, r => structuredClone(r.invocations[0]));
        f.eve.results.set(record.sessionId!, { status: 'completed', output: { count: 'invalid' }, state: { count: 100 } });
        assert.equal((await f.request('GET', `/runs/${failedRun.id}/invocations/${failed.id}`)).json().status, 'failed');
        await completeCaller(f, failedRun.id);
        assert.equal((await f.request('POST', `/runs/${failedRun.id}/finish`, { status: 'passed' })).statusCode, 409);
        const evidence = (await f.request('GET', `/runs/${failedRun.id}`)).json();
        assert.equal(evidence.dependencyCalls[0].status, 'failed');
        assert.match(evidence.dependencyCalls[0].error, /service contract/);
        assert.ok(evidence.dependencyCalls[0].finishedAt);
        await f.store.transaction('account-a', failedRun.id, record => assert.deepEqual(record.states.inventory, { count: 0 }));
    } finally { await f.close(); }
});
test('dependency admissions retain monthly account budgets and runner workflow scope', async () => {
    const f = await fixture(2);
    try {
        const w = dependencyWorkflow();
        const saved = (await f.request('POST', '/workflows', w)).json();
        const issued = (await f.request('POST', '/tokens', { name: 'dependency runner', workflowId: w.id })).json();
        const headers = { authorization: `Bearer ${issued.token}`, 'idempotency-key': 'dependency' };
        const run = (await f.request('POST', '/runs', { workflow: saved, testCaseId: 'happy', location: 'local' }, { authorization: headers.authorization })).json();
        const first = await f.request('POST', `/runs/${run.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 1 } }, headers);
        assert.equal(first.statusCode, 202, first.body);
        const second = await f.request('POST', `/runs/${run.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 2 } }, { ...headers, 'idempotency-key': 'second' });
        assert.equal(second.statusCode, 402);
        const foreign = (await f.request('POST', '/runs', { workflow: { ...w, id: 'different-workflow' }, testCaseId: 'happy', location: 'local' })).json();
        assert.equal((await f.request('POST', `/runs/${foreign.id}/dependencies/inventory-endpoint/invocations`, { input: { quantity: 1 } }, headers)).statusCode, 403);
        await f.store.transaction('account-a', run.id, record => {
            assert.equal(record.credits, 2);
            assert.equal(record.invocations.length, 1);
            assert.equal(record.run.dependencyCalls?.length, 1);
        });
        await f.request('DELETE', `/tokens/${issued.id}`);
        assert.equal((await f.request('GET', `/runs/${run.id}/invocations/${first.json().id}`, undefined, headers)).statusCode, 401);
    } finally { await f.close(); }
});
test('GraphClient exposes dependency admission and shared invocation polling without exporting its bearer', async () => {
    const f = await fixture();
    try {
        const client = new GraphClient('http://127.0.0.1:4318', 'human', async (input, init) => {
            const url = new URL(String(input));
            const response = await f.app.inject({
                method: init?.method as 'GET' | 'POST', url: url.pathname,
                headers: init?.headers as Record<string, string>, payload: init?.body as string | undefined
            });
            return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } });
        });
        const run = await client.startRun(dependencyWorkflow(), 'happy', 'local');
        const call = await client.invokeDependency(run.id, 'inventory-endpoint', { quantity: 4 }, 'client-call');
        assert.equal(call.status, 'running');
        assert.deepEqual((await client.invocation(run.id, call.id)).output, { count: 1 });
        const evidence = await client.getRun(run.id);
        assert.equal(evidence.dependencyCalls?.[0].id, call.id);
        assert.doesNotMatch(JSON.stringify(evidence), /Bearer human/);
    } finally { await f.close(); }
});
