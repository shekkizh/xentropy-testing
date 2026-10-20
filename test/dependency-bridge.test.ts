import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { createConnection, createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { PostgresGraphStore } from '../src/graph/store.js';
import { createGraphServer } from '../src/graph/server.js';
import type { EveRuntime, SimulationContext, SimulationResult } from '../src/graph/eve.js';
import { GraphApiError, GraphClient, type RunnerClient } from '../src/graph/client.js';
import { startDependencyBridge } from '../src/graph/dependency-bridge.js';
import { runWorkflow } from '../src/graph/runner.js';
import type { Json, Run, Workflow } from '../src/graph/model.js';

async function availablePort() {
    const socket = createServer();
    await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve));
    const port = (socket.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
    return port;
}
function workflow(port: number, url = 'http://127.0.0.1:1/checkout'): Workflow {
    return {
        id: 'dependency-example', revision: 1, name: 'Real A with simulated B',
        services: [
            { id: 'a', revision: 1, name: 'Checkout', instructions: '', files: [], operations: [{ id: 'checkout', name: 'Checkout' }], initialState: {} },
            { id: 'b', revision: 1, name: 'Counter', instructions: 'Add the requested quantity to the counter and return total.', files: [],
                operations: [{ id: 'add', name: 'Add', inputSchema: { type: 'object', required: ['quantity'], properties: { quantity: { type: 'integer' } } } }],
                initialState: { total: 0 } }
        ],
        nodes: [{ id: 'checkout', serviceId: 'a', operationId: 'checkout', instanceId: 'a', mode: 'real', dependsOn: [], input: {}, bindings: [], real: { url, method: 'POST' } }],
        dependencies: [{ id: 'counter', serviceId: 'b', operationId: 'add', instanceId: 'counter', path: '/add', port, env: 'COUNTER_BASE_URL' }],
        tests: [{ id: 'happy', name: 'Happy', input: {}, assertions: [{ nodeId: 'checkout', path: '/totals', equals: [2, 5] }] }]
    };
}
function runFor(w: Workflow): Run {
    return { id: 'test-run', workflow: w, testCase: w.tests[0], location: 'local', status: 'running', nodes: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
}

test('real A calls simulated B twice through native HTTP, original B receives zero calls, and each run resets state', async () => {
    const db = new PGlite();
    let queue = Promise.resolve();
    const pool = {
        query: async (sql: string, params?: unknown[]) => sql.includes('; CREATE') ? { rows: await db.exec(sql) } : db.query(sql, params),
        connect: async () => {
            const prior = queue;
            let release!: () => void;
            queue = new Promise<void>(resolve => { release = resolve; });
            await prior;
            return { query: (sql: string, params?: unknown[]) => db.query(sql, params), release };
        }
    } as unknown as Pool;
    const contexts: SimulationContext[] = [], results = new Map<string, SimulationResult>();
    // This injected provider verifies transport/state plumbing, not live model fidelity.
    const eve: EveRuntime = {
        async create() { return crypto.randomUUID(); },
        async send(id, context) {
            contexts.push(structuredClone(context));
            const total = (context.state as { total: number }).total + (context.input as { quantity: number }).quantity;
            results.set(id, { status: 'completed', output: { total }, state: { total } });
        },
        async poll(id) { return results.get(id)!; },
        async cancel() {}
    };
    const hosted = await createGraphServer({
        store: new PostgresGraphStore(pool), eve, authenticate: async auth => auth === 'Bearer runner-test' ? 'account' : null,
        origins: [], invocationCredits: 1, maxRunCredits: 10, model: 'test-only'
    });
    const originalB = Fastify(), serviceA = Fastify();
    let originalCalls = 0;
    originalB.post('/add', async () => { originalCalls++; return { total: -1 }; });
    const originalUrl = await originalB.listen({ host: '127.0.0.1', port: 0 });
    const environment = { COUNTER_BASE_URL: originalUrl };
    serviceA.post('/checkout', async () => {
        const totals: Json[] = [];
        for (const quantity of [2, 3]) {
            const response = await fetch(`${environment.COUNTER_BASE_URL}/add`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ quantity })
            });
            assert.equal(response.status, 200);
            totals.push((await response.json() as { total: number }).total);
        }
        return { totals };
    });
    const aUrl = await serviceA.listen({ host: '127.0.0.1', port: 0 });
    const apiUrl = await hosted.listen({ host: '127.0.0.1', port: 0 });
    const client = new GraphClient(apiUrl, 'runner-test');
    const port = await availablePort(), w = workflow(port, `${aUrl}/checkout`);
    try {
        for (let sample = 0; sample < 2; sample++) {
            const run = await client.startRun(w, 'happy', 'local');
            const finished = await runWorkflow(client, run, {
                startDependencies: (session, signal) => startDependencyBridge(client, session, {
                    signal, pollIntervalMs: 1,
                    onReady: addresses => { environment.COUNTER_BASE_URL = addresses[0].baseUrl; }
                })
            });
            assert.equal(finished.status, 'passed', JSON.stringify(finished.runnerErrors));
            assert.deepEqual(finished.nodes.checkout.output, { totals: [2, 5] });
            assert.equal(finished.dependencyCalls?.length, 2);
            assert.ok(finished.dependencyCalls?.every(call => call.status === 'completed'));
            assert.equal(finished.creditsUsed, 2);
            assert.equal(originalCalls, 0);
            await assert.rejects(fetch(`${environment.COUNTER_BASE_URL}/add`, { method: 'POST', body: '{}' }), /fetch failed/);
        }
        assert.deepEqual(contexts.map(context => context.state), [{ total: 0 }, { total: 2 }, { total: 0 }, { total: 2 }]);
        for (const context of contexts) {
            assert.equal(context.service.id, 'b');
            assert.ok(!('testCase' in context));
            assert.ok(!('workflow' in context));
            assert.ok(!JSON.stringify(context).includes('runner-test'));
        }
    } finally {
        await Promise.all([serviceA.close(), originalB.close(), hosted.close()]);
        await db.close();
    }
});

test('bridge preserves scalar JSON, explicitly maps HTTP errors, isolates idempotency keys, and blocks unknown routes and browser callers', async () => {
    const port = await availablePort(), w = workflow(port);
    let output: Json = 'quoted "string"';
    const calls: { input: Json; key: string }[] = [];
    const client = {
        async invokeDependency(_run: string, _dependency: string, input: Json, key: string) {
            calls.push({ input, key });
            return { id: 'invocation', status: 'completed' as const, output };
        }
    } as unknown as RunnerClient;
    let bridge = await startDependencyBridge(client, runFor(w));
    const url = bridge.addresses[0].url;
    const send = (body = '{"quantity":1}', headers: Record<string, string> = {}) => fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body
    });
    try {
        const response = await send(undefined, { 'idempotency-key': 'native-request', authorization: 'Bearer application-secret' });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('idempotency-key'), 'native-request');
        assert.equal(response.headers.get('x-xentropy-invocation-id'), 'invocation');
        assert.equal(await response.json(), output);
        await send(undefined, { 'idempotency-key': 'native-request' });
        assert.equal(calls[0].key, calls[1].key);
        await send();
        assert.notEqual(calls[1].key, calls[2].key);
        assert.deepEqual(calls[0].input, { quantity: 1 });
        assert.equal((await send(undefined, { origin: 'https://example.com' })).status, 403);
        const badHostStatus = await new Promise<number | undefined>((resolve, reject) => {
            const request = httpRequest(url, { method: 'POST', headers: { host: 'untrusted.example', 'content-type': 'application/json' } }, response => {
                response.resume();
                resolve(response.statusCode);
            });
            request.on('error', reject);
            request.end('{"quantity":1}');
        });
        assert.equal(badHostStatus, 403);
        assert.equal((await fetch(`${bridge.addresses[0].baseUrl}/unknown`, { method: 'POST' })).status, 404);
        assert.equal((await fetch(url)).status, 404);
        assert.equal(calls.length, 3);
        await bridge.close();
        w.dependencies![0].responseMode = 'http';
        bridge = await startDependencyBridge(client, runFor(w));
        output = { status: 409, body: { error: 'not_available' } };
        const conflict = await send();
        assert.equal(conflict.status, 409);
        assert.deepEqual(await conflict.json(), { error: 'not_available' });
        output = { status: 204, body: null };
        assert.equal((await send()).status, 204);
        output = { status: 200, missing: true };
        assert.equal((await send()).status, 502);
        assert.match(bridge.error?.() ?? '', /requires a simulated/);
    } finally { await bridge.close(); }
});

test('bridge redacts known credentials, bounds waits, and closes on cancellation', async () => {
    const port = await availablePort(), w = workflow(port), controller = new AbortController();
    let calls = 0;
    const client = {
        async invokeDependency() { calls++; return { id: 'slow', status: 'running' }; },
        async invocation() { return { id: 'slow', status: 'running' }; }
    } as unknown as RunnerClient;
    const bridge = await startDependencyBridge(client, runFor(w), {
        signal: controller.signal, pollIntervalMs: 1, requestTimeoutMs: 40, secrets: ['private-runner-token']
    });
    const send = (body: string) => fetch(bridge.addresses[0].url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    try {
        assert.equal((await send('{"quantity":1,"secret":"private-runner-token"}')).status, 400);
        assert.equal(calls, 0);
        assert.equal((await send('{"quantity":1}')).status, 504);
        assert.equal(calls, 1, 'Timeout must not automatically admit a replacement request');
        controller.abort();
        await bridge.close();
        await assert.rejects(send('{"quantity":1}'), /fetch failed/);
    } finally { await bridge.close(); }
});

test('closing a bridge does not wait indefinitely for a partial JSON upload', async () => {
    const port = await availablePort();
    const client = { async invokeDependency() { throw new Error('Partial request must never be admitted'); } } as unknown as RunnerClient;
    const bridge = await startDependencyBridge(client, runFor(workflow(port)));
    const socket = createConnection({ host: '127.0.0.1', port });
    try {
        await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
        socket.write(`POST /add HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{`);
        await new Promise(resolve => setTimeout(resolve, 20));
        await Promise.race([
            Promise.all([bridge.close(), bridge.close()]),
            new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('Partial upload blocked shutdown')), 500); timer.unref(); })
        ]);
    } finally { socket.destroy(); await bridge.close(); }
});

test('cancellation during listener startup leaves no bound ports', async () => {
    const ports = await Promise.all([availablePort(), availablePort(), availablePort()]);
    const w = workflow(ports[0]);
    w.dependencies = ports.map((port, index) => ({ ...w.dependencies![0], id: `dependency-${index}`, env: `DEPENDENCY_${index}_URL`, port }));
    const client = { async invokeDependency() { throw new Error('No invocation expected'); } } as unknown as RunnerClient;
    const controller = new AbortController();
    const starting = startDependencyBridge(client, runFor(w), { signal: controller.signal });
    queueMicrotask(() => controller.abort());
    await assert.rejects(starting, /abort/i);
    for (const port of ports) {
        const socket = createServer();
        await new Promise<void>((resolve, reject) => {
            socket.once('error', reject);
            socket.listen(port, '127.0.0.1', resolve);
        });
        await new Promise<void>(resolve => socket.close(() => resolve()));
    }
});

test('hosted admission failures remain run failures even if A handles their HTTP response', async () => {
    const port = await availablePort(), w = workflow(port);
    w.nodes.push({ ...w.nodes[0], id: 'followup', dependsOn: ['checkout'] });
    w.tests[0].assertions = [];
    const run = runFor(w);
    const client = {
        async invokeDependency() { throw new GraphApiError('Admission rate limited', 429); },
        async heartbeat() {},
        async recordNode(_id: string, result: Run['nodes'][string]) { run.nodes[result.nodeId] = structuredClone(result); },
        async cancelRun() {},
        async finishRun(_id: string, status: Run['status'], runnerErrors?: Run['runnerErrors']) { return { ...run, status, runnerErrors }; }
    } as unknown as RunnerClient;
    let url = '', realCalls = 0;
    const finished = await runWorkflow(client, run, {
        startDependencies: (session, signal) => startDependencyBridge(client, session, { signal, onReady: addresses => { url = addresses[0].url; } }),
        fetch: async () => {
            realCalls++;
            const response = await fetch(url, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"quantity":1}'
            });
            assert.equal(response.status, 429);
            await response.json();
            return new Response('{"handled":true}', { status: 200 });
        }
    });
    assert.equal(finished.status, 'failed');
    assert.match(finished.runnerErrors?.[0].message ?? '', /Admission rate limited/);
    assert.equal(realCalls, 1, 'Downstream real work must not start after a dependency runtime failure');
});
