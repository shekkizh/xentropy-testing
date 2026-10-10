import test from 'node:test';
import assert from 'node:assert/strict';
import { assertWorkflow, jsonEqual, readPointer, resolveInput, validateSchema, validateWorkflow, type Invocation, type Json, type NodeResult, type Run, type Workflow } from '../src/graph/model.js';
import { exampleWorkflow } from '../src/graph/example.js';
import { runWorkflow } from '../src/graph/runner.js';
import type { RunnerClient } from '../src/graph/client.js';
function fixture(): Run {
    return {
        id: 'run-1', workflow: structuredClone(exampleWorkflow), testCase: structuredClone(exampleWorkflow.tests[0]), location: 'local', status: 'running', nodes: {}, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    };
}
class FakeClient implements RunnerClient {
    calls: {
        nodeId: string;
        input: Json;
        key: string;
    }[] = [];
    events: string[] = [];
    max = 0;
    active = 0;
    cancelled = false;
    handler: (node: string, input: Json) => Promise<Json> = async (node, input): Promise<Json> => {
        await new Promise(r => setTimeout(r, 5));
        return node === 'reserve' ? {
            reserved: true
        } : node === 'quote' ? {
            cost: 5, currency: 'USD'
        } : {
            accepted: true, total: 45
        };
    };
    constructor(readonly run: Run) {
    }
    async invoke(_id: string, nodeId: string, input: Json, key: string): Promise<Invocation> {
        this.calls.push({
            nodeId, input, key
        });
        this.events.push(`start:${nodeId}`);
        this.max = Math.max(this.max, ++this.active);
        try {
            const output = await this.handler(nodeId, input);
            this.run.nodes[nodeId] = {
                nodeId, source: 'simulate', status: 'passed', input, output
            };
            return {
                id: nodeId, status: 'completed', output
            };
        }
        finally {
            --this.active;
            this.events.push(`end:${nodeId}`);
        }
    }
    async invocation(): Promise<Invocation> {
        throw new Error('Unexpected poll');
    }
    async recordNode(_id: string, result: NodeResult) {
        assert.equal(result.source, 'real');
        this.run.nodes[result.nodeId] = structuredClone(result);
    }
    async finishRun(_id: string, status: Run['status'], runnerErrors?: Run['runnerErrors']) {
        this.run.status = status;
        this.run.runnerErrors = runnerErrors;
        return this.run;
    }
    async cancelRun() {
        this.cancelled = true;
    }
    async heartbeat() {
    }
}
test('parallel branches join using actual nested outputs', async () => {
    const run = fixture(), client = new FakeClient(run);
    const result = await runWorkflow(client, run);
    assert.equal(result.status, 'passed');
    assert.equal(client.max, 2);
    assert.deepEqual(client.calls.find(c => c.nodeId === 'checkout')?.input, {
        reservation: true, quantity: 2, shippingCost: 5
    });
    assert.ok(client.events.indexOf('start:checkout') > client.events.indexOf('end:quote'));
    assert.equal(client.calls[0].key, 'run-1:reserve');
});
test('same instance serializes unrelated calls', async () => {
    const run = fixture();
    run.workflow.nodes = [
        run.workflow.nodes[0], {
            ...run.workflow.nodes[0], id: 'reserve-again'
        }
    ];
    run.testCase.assertions = [];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run);
    assert.equal(client.max, 1);
});
test('terminal selection excludes downstream and unrelated branches', async () => {
    const run = fixture();
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        run.testCase.assertions[0]
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run);
    assert.deepEqual(client.calls.map(c => c.nodeId), [
        'reserve'
    ]);
});
test('assertion failure stops downstream work and cancels requests', async () => {
    const run = fixture();
    run.testCase.assertions[0] = {
        nodeId: 'reserve', path: '/reserved', equals: false
    };
    const client = new FakeClient(run);
    const result = await runWorkflow(client, run);
    assert.equal(result.status, 'failed');
    assert.equal(client.cancelled, true);
    assert.ok(!client.calls.some(c => c.nodeId === 'checkout'));
});
test('resume reuses stable invocation id and successful nodes', async () => {
    const run = fixture();
    run.status = 'interrupted';
    run.nodes.reserve = {
        nodeId: 'reserve', source: 'simulate', status: 'passed', output: {
            reserved: true
        }
    };
    run.nodes.quote = {
        nodeId: 'quote', source: 'simulate', status: 'running'
    };
    const client = new FakeClient(run);
    await runWorkflow(client, run);
    assert.deepEqual(client.calls.map(c => c.nodeId), [
        'quote', 'checkout'
    ]);
    assert.equal(client.calls[0].key, 'run-1:quote');
});
test('uncertain real requests are never replayed on resume', async () => {
    const run = fixture();
    const node = run.workflow.nodes[0];
    node.mode = 'real';
    node.real = {
        url: 'https://example.test/reserve', method: 'POST'
    };
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        run.testCase.assertions[0]
    ];
    run.workflow.tests = [
        run.testCase
    ];
    run.nodes.reserve = {
        nodeId: 'reserve', source: 'real', status: 'running'
    };
    const client = new FakeClient(run);
    let requests = 0;
    const result = await runWorkflow(client, run, {
        fetch: async () => {
            requests++;
            return new Response('{}');
        }
    });
    assert.equal(requests, 0);
    assert.equal(result.status, 'failed');
    assert.match(result.nodes.reserve.error!, /uncertain/);
});
test('browser refuses real-service secret references before network I/O', async () => {
    const run = fixture();
    run.location = 'browser';
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST', secretHeaders: {
            Authorization: 'PAYMENT_TOKEN'
        }
    };
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        run.testCase.assertions[0]
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    let fetched = false;
    await runWorkflow(client, run, {
        fetch: async () => {
            fetched = true;
            return new Response('{}');
        }
    });
    assert.equal(fetched, false);
    assert.match(run.nodes.reserve.error!, /local runner/);
});
test('real service uses local secrets without persisting them', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST', secretHeaders: {
            Authorization: 'PAYMENT_TOKEN'
        }
    };
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        run.testCase.assertions[0]
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run, {
        secrets: {
            PAYMENT_TOKEN: 'super-secret'
        }, fetch: async (_url, init) => {
            assert.equal((init!.headers as Record<string, string>).Authorization, 'super-secret');
            return new Response('{"reserved":true}');
        }
    });
    assert.equal(run.status, 'passed');
    assert.ok(!JSON.stringify(run).includes('super-secret'));
});
test('network interruption preserves simulation for resumable recovery', async () => {
    const run = fixture(), client = new FakeClient(run);
    client.invoke = async () => {
        throw new Error('Network disconnected');
    };
    await assert.rejects(runWorkflow(client, run), /Network disconnected/);
    assert.equal(run.status, 'interrupted');
    assert.equal(client.cancelled, false);
});
test('schema, pointer and graph validation reject dangerous or invalid input', () => {
    const workflow = structuredClone(exampleWorkflow);
    assertWorkflow(workflow);
    workflow.nodes[0].dependsOn = [
        'checkout'
    ];
    assert.match(validateWorkflow(workflow).join(','), /cycle/);
    assert.throws(() => readPointer({}, '/__proto__/polluted'));
    assert.equal(validateSchema({
        n: 0
    }, {
        type: 'object', properties: {
            n: {
                type: 'integer', minimum: 1
            }
        }
    }).length, 1);
    assert.match(validateSchema('x', {
        pattern: '.*'
    }).join(','), /unsupported/);
    assert.equal(jsonEqual({
        a: 1, b: 2
    }, {
        b: 2, a: 1
    }), true);
    assert.equal(readPointer({
        'a/b': {
            '~': 2
        }
    }, '/a~1b/~0'), 2);
});
test('JSON Pointer bindings do not mutate stored workflow input', () => {
    const node = structuredClone(exampleWorkflow.nodes[0]);
    node.input = {
        payload: {}
    };
    node.bindings = [
        {
            source: '$input', path: '/value', target: '/payload/sku'
        }
    ];
    assert.deepEqual(resolveInput(node, {
        value: 'abc'
    }, {}), {
        payload: {
            sku: 'abc'
        }
    });
    assert.deepEqual(node.input, {
        payload: {}
    });
});
test('durable simulation is polled without resubmission', async () => {
    const run = fixture();
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        run.testCase.assertions[0]
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    let submissions = 0, polls = 0;
    client.invoke = async () => {
        submissions++;
        return {
            id: 'durable-1', status: 'running'
        };
    };
    client.invocation = async () => {
        polls++;
        return polls < 4 ? {
            id: 'durable-1', status: 'running'
        } : {
            id: 'durable-1', status: 'completed', output: {
                reserved: true
            }
        };
    };
    await runWorkflow(client, run, {
        pollIntervalMs: 1
    });
    assert.equal(submissions, 1);
    assert.equal(polls, 4);
});
test('cancellation aborts polling and closes the run', async () => {
    const run = fixture(), client = new FakeClient(run), controller = new AbortController();
    client.invoke = async () => ({
        id: 'durable-1', status: 'running'
    });
    client.invocation = async () => ({
        id: 'durable-1', status: 'running'
    });
    setTimeout(() => controller.abort(), 5);
    const result = await runWorkflow(client, run, {
        signal: controller.signal, pollIntervalMs: 1
    });
    assert.equal(result.status, 'cancelled');
    assert.equal(client.cancelled, true);
});
test('budget admission failure is terminal rather than a network interruption', async () => {
    const { GraphApiError } = await import('../src/graph/client.js');
    const run = fixture(), client = new FakeClient(run);
    client.invoke = async () => {
        throw new GraphApiError('Run credit budget exhausted', 402);
    };
    const result = await runWorkflow(client, run);
    assert.equal(result.status, 'failed');
    assert.equal(client.cancelled, true);
    assert.deepEqual(result.runnerErrors, ['reserve', 'quote'].map(nodeId => ({ nodeId, message: 'Run credit budget exhausted' })));
});
test('API client requires TLS except loopback and refuses redirects', async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    assert.throws(() => new GraphClient('http://example.com', 'token'), /HTTPS/);
    assert.throws(() => new GraphClient('https://user:pass@example.com', 'token'), /HTTPS/);
    let seen = false;
    const client = new GraphClient('http://127.0.0.1:3000', 'secret', async (_url, init) => {
        seen = true;
        assert.equal(init?.redirect, 'error');
        return Response.json({
            workflows: []
        });
    });
    assert.deepEqual(await client.listWorkflows(), []);
    assert.equal(seen, true);
});
test('API client validates fetched workflow before local secret use', async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const run = fixture();
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST', secretHeaders: {
            Authorization: 'BAD REF'
        }
    };
    const client = new GraphClient('https://api.example.test', 'secret', async () => Response.json(run));
    await assert.rejects(client.getRun(run.id), /secret environment reference/);
});
test('executed and skipped assertions work across terminal subgraphs', async () => {
    const run = fixture();
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        {
            nodeId: 'reserve', status: 'executed'
        }, {
            nodeId: 'quote', status: 'skipped'
        }, {
            nodeId: 'checkout', status: 'skipped'
        }
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    assert.equal((await runWorkflow(client, run)).status, 'passed');
});
test('incorrect execution status assertion fails run', async () => {
    const run = fixture();
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        {
            nodeId: 'quote', status: 'executed'
        }
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    assert.equal((await runWorkflow(client, run)).status, 'failed');
});
test('parallel branch failure never schedules a join after sibling completes', async () => {
    const run = fixture(), client = new FakeClient(run);
    client.handler = async (node) => {
        await new Promise(r => setTimeout(r, node === 'reserve' ? 1 : 15));
        if (node === 'reserve')
            throw new Error('Lost upstream connection');
        return {
            cost: 5, currency: 'USD'
        };
    };
    await assert.rejects(runWorkflow(client, run), /Lost upstream connection/);
    assert.ok(!client.calls.some(c => c.nodeId === 'checkout'));
    assert.equal(run.status, 'interrupted');
});
test('unexpected HTTP failure fails despite a valid response body', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST'
    };
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        {
            nodeId: 'reserve', path: '/reserved', equals: true
        }
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run, {
        fetch: async (_url, init) => {
            assert.equal(init?.redirect, 'error');
            assert.equal(init?.credentials, 'omit');
            return Response.json({
                reserved: true
            }, {
                status: 500
            });
        }
    });
    assert.equal(run.status, 'failed');
    assert.equal(run.nodes.reserve.httpStatus, 500);
});
test('explicit expected HTTP error can pass while preserving its body', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST'
    };
    run.testCase.terminalNodes = [
        'reserve'
    ];
    run.testCase.assertions = [
        {
            nodeId: 'reserve', path: '/reserved', equals: false
        }, {
            nodeId: 'reserve', httpStatus: 409
        }
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run, {
        fetch: async () => Response.json({
            reserved: false
        }, {
            status: 409
        })
    });
    assert.equal(run.status, 'passed');
    assert.equal(run.nodes.reserve.httpStatus, 409);
});
test('blank graphs, malformed nested schemas and non-JSON state are rejected', () => {
    const empty: Workflow = {
        id: 'empty', revision: 1, name: 'Empty', services: [], nodes: [], tests: []
    };
    assert.match(validateWorkflow(empty).join(';'), /at least one/);
    const workflow = structuredClone(exampleWorkflow);
    workflow.services[0].operations[0].inputSchema = {
        type: 'object', properties: {
            id: {
                type: 'string', pattern: '.*'
            }
        }
    };
    assert.match(validateWorkflow(workflow).join(';'), /unsupported schema keyword pattern/);
    workflow.services[0].initialState = Number.NaN;
    assert.match(validateWorkflow(workflow).join(';'), /Invalid service/);
});
test('HTTP status assertion fails before scheduling dependent requests', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST'
    };
    run.testCase.assertions = [
        {
            nodeId: 'reserve', httpStatus: 201
        }
    ];
    run.workflow.tests = [
        run.testCase
    ];
    const client = new FakeClient(run);
    await runWorkflow(client, run, {
        fetch: async () => Response.json({
            reserved: true
        }, {
            status: 200
        })
    });
    assert.equal(run.status, 'failed');
    assert.ok(!client.calls.some(c => c.nodeId === 'checkout'));
});
test('cancelling an in-flight API submission aborts fetch and sends cancellation immediately', {
    timeout: 1000
}, async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const run = fixture(), controller = new AbortController();
    let held = false, cancelled = false, aborted = false;
    const client = new GraphClient('https://api.example.test', 'token', async (url, init) => {
        const path = String(url);
        if (path.endsWith('/heartbeat'))
            return Response.json(run);
        if (path.endsWith('/cancel')) {
            cancelled = true;
            return Response.json({
                ...run, status: 'cancelled'
            });
        }
        if (path.endsWith('/invocations')) {
            held = true;
            setTimeout(() => controller.abort(), 5);
            return new Promise<Response>((_resolve, reject) => {
                init!.signal!.addEventListener('abort', () => {
                    aborted = true;
                    reject(new DOMException('Aborted', 'AbortError'));
                }, {
                    once: true
                });
            });
        }
        throw new Error('Unexpected request');
    });
    const result = await runWorkflow(client, run, {
        signal: controller.signal
    });
    assert.equal(result.status, 'cancelled');
    assert.equal(held, true);
    assert.equal(aborted, true);
    assert.equal(cancelled, true);
});
test('a real response echoing local credentials is discarded before evidence or downstream requests', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST', secretHeaders: {
            Authorization: 'SECRET'
        }
    };
    const client = new FakeClient(run);
    const result = await runWorkflow(client, run, {
        secrets: {
            SECRET: 'sensitive-token-123'
        }, fetch: async () => Response.json({
            reserved: true, authorization: 'sensitive-token-123'
        })
    });
    assert.equal(result.status, 'failed');
    assert.equal(result.nodes.reserve.output, undefined);
    assert.match(result.nodes.reserve.error!, /credential/);
    assert.ok(!JSON.stringify(result).includes('sensitive-token-123'));
    assert.ok(!client.calls.some(c => c.nodeId === 'checkout'));
});
test('real transport errors redact local credentials before recording', async () => {
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://example.test', method: 'POST', secretHeaders: {
            Authorization: 'SECRET'
        }
    };
    const client = new FakeClient(run);
    const result = await runWorkflow(client, run, {
        secrets: {
            SECRET: 'sensitive-token-123'
        }, fetch: async () => {
            throw new Error('Request included sensitive-token-123');
        }
    });
    assert.equal(result.status, 'failed');
    assert.ok(!JSON.stringify(result).includes('sensitive-token-123'));
    assert.match(result.nodes.reserve.error!, /redacted/);
});
test('immediate binding failure does not admit a later independent node', async () => {
    const run = fixture();
    run.workflow.nodes[0].bindings = [
        {
            target: '', source: '$input', path: '/missing'
        }
    ];
    const client = new FakeClient(run);
    const result = await runWorkflow(client, run);
    assert.equal(result.status, 'failed');
    assert.equal(client.calls.length, 0);
});
test('API timeout also bounds an unresponsive injected transport', {
    timeout: 1000
}, async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const keepAlive = setTimeout(() => {
    }, 200);
    try {
        const client = new GraphClient('https://api.example.test', 'token', () => new Promise<Response>(() => {
        }), 5);
        await assert.rejects(client.listWorkflows(), /timeout|timed out/i);
    }
    finally {
        clearTimeout(keepAlive);
    }
});
test('real branch failure cancels pending simulated admission without turning the run into an interruption', {
    timeout: 1000
}, async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const run = fixture();
    run.workflow.nodes[0].mode = 'real';
    run.workflow.nodes[0].real = {
        url: 'https://real.example.test', method: 'POST'
    };
    let admitted = false, cancelled = false;
    const finishes: string[] = [];
    let signalAdmission!: () => void;
    const admissionStarted = new Promise<void>(resolve => {
        signalAdmission = resolve;
    });
    const client = new GraphClient('https://api.example.test', 'token', async (url, init) => {
        const path = String(url);
        if (path.endsWith('/heartbeat'))
            return Response.json(run);
        if (path.includes('/nodes/')) {
            const { result } = JSON.parse(String(init!.body));
            run.nodes[result.nodeId] = result;
            return Response.json(run);
        }
        if (path.endsWith('/invocations')) {
            admitted = true;
            signalAdmission();
            return new Promise<Response>((_resolve, reject) => {
                init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), {
                    once: true
                });
            });
        }
        if (path.endsWith('/cancel')) {
            cancelled = true;
            return Response.json({
                ...run, status: 'cancelled'
            });
        }
        if (path.endsWith('/finish')) {
            const { status } = JSON.parse(String(init!.body));
            finishes.push(status);
            return Response.json({
                ...run, status
            });
        }
        throw new Error('Unexpected request');
    });
    const result = await runWorkflow(client, run, {
        fetch: async () => {
            await admissionStarted;
            return Response.json({
                reserved: false
            }, {
                status: 500
            });
        }
    });
    assert.equal(admitted, true);
    assert.equal(cancelled, true);
    assert.equal(result.status, 'failed');
    assert.deepEqual(finishes, [
        'failed'
    ]);
    assert.match(result.nodes.reserve.error!, /HTTP 500/);
});
test('service instance identifiers must be strings to prevent numeric state-key aliases', () => {
    const workflow = structuredClone(exampleWorkflow);
    (workflow.nodes[0] as unknown as {
        instanceId: unknown;
    }).instanceId = 1;
    workflow.nodes[1].instanceId = '1';
    assert.match(validateWorkflow(workflow).join(';'), /Invalid node reserve/);
    assert.throws(() => assertWorkflow(workflow), /Invalid node reserve/);
});
test('run admission sends a stable supplied idempotency key and fresh defaults', async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const run = fixture();
    const keys: string[] = [];
    const client = new GraphClient('https://api.example.test', 'token', async (_url, init) => {
        keys.push((init!.headers as Record<string, string>)['Idempotency-Key']);
        return Response.json(run);
    });
    await client.startRun(run.workflow, run.testCase.id, 'local', {
        idempotencyKey: 'admission-1'
    });
    await client.startRun(run.workflow, run.testCase.id, 'local', {
        idempotencyKey: 'admission-1'
    });
    await client.startRun(run.workflow, run.testCase.id, 'local');
    await client.startRun(run.workflow, run.testCase.id, 'local');
    assert.deepEqual(keys.slice(0, 2), [
        'admission-1', 'admission-1'
    ]);
    assert.ok(keys[2]);
    assert.notEqual(keys[2], keys[3]);
});
test('run admission propagates caller cancellation', async () => {
    const { GraphClient } = await import('../src/graph/client.js');
    const run = fixture(), controller = new AbortController();
    let fetched = false;
    const client = new GraphClient('https://api.example.test', 'token', async () => {
        fetched = true;
        return Response.json(run);
    });
    controller.abort();
    await assert.rejects(client.startRun(run.workflow, run.testCase.id, 'local', {
        idempotencyKey: 'admission-1', signal: controller.signal
    }), /abort/i);
    assert.equal(fetched, false);
});

test('runner diagnostics redact secrets even when a request fails before node evidence exists', async () => {
    const { GraphApiError } = await import('../src/graph/client.js');
    const run = fixture(), client = new FakeClient(run);
    client.invoke = async () => { throw new GraphApiError('Rejected private-value', 402); };
    const finished = await runWorkflow(client, run, { secrets: { API_KEY: 'private-value' } });
    assert.deepEqual(finished.runnerErrors, ['reserve', 'quote'].map(nodeId => ({ nodeId, message: 'Rejected [redacted]' })));
});
