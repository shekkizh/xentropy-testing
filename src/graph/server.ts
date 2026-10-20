import Fastify from 'fastify';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assertWorkflow, assertionErrors, validateSchema, jsonEqual, readPointer, selectedNodes, resolveInput, type Json, type Run, type Workflow, type NodeResult } from './model.js';
import type { EveRuntime, SimulationContext } from './eve.js';
import type { GraphStore, Invocation, RunRecord } from './store.js';
export interface GraphConfiguration {
    store: GraphStore;
    eve: EveRuntime;
    authenticate: (authorization: string | undefined) => Promise<string | null>;
    origins: string[];
    publishableKey?: string;
    invocationCredits: number;
    maxRunCredits: number;
    model: string;
    cronSecret?: string;
}
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const fail = (message: string, statusCode = 400): never => {
    throw Object.assign(new Error(message), {
        statusCode
    });
};
const publicInvocation = ({ id, status, output, error, usage }: Invocation) => ({
    id, status, ...(usage ? {
        usage
    } : {}), ...(output === undefined ? {} : {
        output
    }), ...(error ? {
        error
    } : {})
});
function isJson(v: unknown, depth = 0): v is Json {
    if (depth > 100)
        return false;
    if (v === null || typeof v === 'string' || typeof v === 'boolean')
        return true;
    if (typeof v === 'number')
        return Number.isFinite(v);
    if (Array.isArray(v))
        return v.every(x => isJson(x, depth + 1));
    return typeof v === 'object' && v !== null && Object.values(v).every(x => isJson(x, depth + 1));
}
const active = (r: RunRecord) => [
    'running', 'interrupted'
].includes(r.run.status);
const now = () => new Date().toISOString();
function invocationTarget(r: RunRecord, v: Invocation) {
    const target = v.dependencyId === undefined
        ? r.run.workflow.nodes.find(node => node.id === v.nodeId)
        : r.run.workflow.dependencies?.find(dependency => dependency.id === v.dependencyId);
    return target ?? fail('Invocation target not found', 404);
}
function syncDependencyEvidence(r: RunRecord) {
    if (!r.run.workflow.dependencies?.length && !r.invocations.some(v => v.dependencyId !== undefined))
        return;
    r.run.dependencyCalls = r.invocations.filter(v => v.dependencyId !== undefined).map(v => {
        if (['completed', 'failed', 'cancelled'].includes(v.status))
            v.finishedAt ??= now();
        return {
            id: v.id, dependencyId: v.dependencyId!, status: v.status, input: structuredClone(v.input), createdAt: v.createdAt,
            ...(v.output === undefined ? {} : { output: structuredClone(v.output) }),
            ...(v.error ? { error: v.error } : {}),
            ...(v.finishedAt ? { finishedAt: v.finishedAt } : {})
        };
    });
}
function recordInvocationNode(r: RunRecord, v: Invocation) {
    if (v.nodeId === undefined)
        return;
    const observation: NodeResult = {
        nodeId: v.nodeId, source: 'simulate', input: v.input, startedAt: v.dispatchAt,
        status: v.status === 'completed' ? 'passed' : v.status === 'running' ? 'running' : 'failed',
        ...(v.status === 'running' ? {} : { finishedAt: now() }),
        ...(v.output === undefined ? {} : { output: v.output }),
        ...(v.error ? { error: v.error } : {})
    };
    if (v.status === 'completed')
        try {
            for (const a of r.run.testCase.assertions.filter(a => a.nodeId === v.nodeId))
                if ('path' in a && !jsonEqual(readPointer(v.output!, a.path), a.equals))
                    throw new Error('Assertion failed at ' + a.path);
        }
        catch (e) {
            observation.status = 'failed';
            observation.error = (e as Error).message;
        }
    r.run.nodes[v.nodeId] = observation;
}
export async function createGraphServer(config: GraphConfiguration) {
    const { store, eve } = config;
    if (!Number.isSafeInteger(config.invocationCredits) || config.invocationCredits < 1 || !Number.isSafeInteger(config.maxRunCredits) || config.maxRunCredits < config.invocationCredits)
        throw new Error('Configure positive priced invocation and run credit limits');
    if (!config.model.trim())
        throw new Error('EVE_MODEL is required');
    await store.initialize();
    const app = Fastify({
        bodyLimit: 2000000, logger: false
    });
    app.setErrorHandler((error, _request, reply) => {
        const e = error as Error & {
            statusCode?: number;
        };
        reply.code(e.statusCode ?? 500).send({
            error: e.statusCode && e.statusCode < 500 ? e.message : 'Service unavailable'
        });
    });
    app.addHook('onRequest', async (req, reply) => {
        const origin = req.headers.origin;
        if (origin && !config.origins.includes(origin))
            return reply.code(403).send({
                error: 'Origin not allowed'
            });
        if (origin)
            reply.header('Access-Control-Allow-Origin', origin).header('Vary', 'Origin');
        if (req.method === 'OPTIONS')
            return reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS').header('Access-Control-Allow-Headers', 'Authorization,Content-Type,Idempotency-Key').code(204).send();
    });
    type Identity = {
        account: string;
        workflowId?: string;
        runner: boolean;
    };
    async function identity(authorization: string | undefined): Promise<Identity> {
        if (authorization?.startsWith('Bearer xe_')) {
            const token = await store.token(hash(authorization.slice(7)));
            if (!token || Date.parse(token.expiresAt) <= Date.now())
                return fail('Invalid runner token', 401);
            return {
                account: token.account, workflowId: token.workflowId, runner: true
            };
        }
        const account = await config.authenticate(authorization);
        if (!account)
            return fail('Authentication required', 401);
        return {
            account, runner: false
        };
    }
    function scope(i: Identity, workflowId: string) {
        if (i.workflowId && i.workflowId !== workflowId)
            fail('Workflow outside token scope', 403);
    }
    async function runTx<T>(i: Identity, id: string, fn: (r: RunRecord) => T | Promise<T>) {
        return store.transaction(i.account, id, async (r) => {
            scope(i, r.run.workflow.id);
            const result = await fn(r);
            syncDependencyEvidence(r);
            return result;
        });
    }
    const p = '/v1/graph';
    app.get(`${p}/capabilities`, async () => ({
        auth: {
            provider: 'clerk', publishableKey: config.publishableKey
        }, invocationCredits: config.invocationCredits, maxRunCredits: config.maxRunCredits, model: config.model, abandonedRunHours: 24, maxBodyBytes: 2000000, executionLocations: [
            'browser', 'local'
        ]
    }));
    app.get(`${p}/workflows`, async (req) => {
        const i = await identity(req.headers.authorization);
        return {
            workflows: (await store.workflows(i.account)).filter(w => !i.workflowId || w.id === i.workflowId)
        };
    });
    app.get<{
        Params: {
            id: string;
        };
    }>(`${p}/workflows/:id`, async (req) => {
        const i = await identity(req.headers.authorization);
        scope(i, req.params.id);
        return (await store.workflows(i.account)).find(w => w.id === req.params.id) ?? fail('Workflow not found', 404);
    });
    app.post(`${p}/workflows`, async (req) => {
        const i = await identity(req.headers.authorization);
        if (i.runner)
            fail('Sign in to edit workflows', 403);
        try {
            assertWorkflow(req.body);
        }
        catch (e) {
            fail((e as Error).message);
        }
        return store.saveWorkflow(i.account, req.body as Workflow);
    });
    app.get(`${p}/balance`, async (req) => store.balance((await identity(req.headers.authorization)).account));
    app.get(`${p}/runs`, async (req) => {
        const i = await identity(req.headers.authorization);
        return {
            runs: (await store.runs(i.account)).filter(r => !i.workflowId || r.workflow.id === i.workflowId)
        };
    });
    app.post<{
        Body: {
            workflow: unknown;
            testCaseId: string;
            location: 'browser' | 'local';
        };
    }>(`${p}/runs`, async (req) => {
        const i = await identity(req.headers.authorization);
        const body = req.body;
        if (!body || ![
            'browser', 'local'
        ].includes(body.location))
            fail('Invalid run location');
        try {
            assertWorkflow(body.workflow);
        }
        catch (e) {
            fail((e as Error).message);
        }
        const workflow = body.workflow as Workflow;
        if (body.location !== 'local' && workflow.dependencies?.length)
            fail('Dependency endpoints require the local runner');
        scope(i, workflow.id);
        const admissionKey = req.headers['idempotency-key'];
        if (admissionKey !== undefined && (typeof admissionKey !== 'string' || !admissionKey || admissionKey.length > 200))
            fail('Invalid Idempotency-Key');
        const runId = typeof admissionKey === 'string' ? hash(JSON.stringify([
            i.account, admissionKey
        ])) : randomUUID();
        const testCase = workflow.tests.find(t => t.id === body.testCaseId) ?? fail('Test case not found');
        const time = now();
        const run: Run = {
            pricing: {
                invocationCredits: config.invocationCredits, maxRunCredits: config.maxRunCredits, model: config.model
            }, creditsUsed: 0, id: runId, workflow: structuredClone(workflow), testCase: structuredClone(testCase), location: body.location, status: 'running', nodes: {}, createdAt: time, updatedAt: time,
            ...(workflow.dependencies?.length ? { dependencyCalls: [] } : {})
        };
        const states: Record<string, Json> = {};
        for (const n of [...workflow.nodes, ...(workflow.dependencies ?? [])])
            states[n.instanceId] = structuredClone(testCase.initialState && Object.hasOwn(testCase.initialState, n.instanceId) ? testCase.initialState[n.instanceId] : workflow.services.find(s => s.id === n.serviceId)!.initialState);
        return store.createRun(i.account, {
            run, states, invocations: [], credits: 0, runnerHeartbeatAt: time, pricing: {
                invocationCredits: config.invocationCredits, maxRunCredits: config.maxRunCredits, model: config.model
            }
        }, i.runner);
    });
    app.get<{
        Params: {
            id: string;
        };
    }>(`${p}/runs/:id`, async (req) => runTx(await identity(req.headers.authorization), req.params.id, r => {
        if (r.run.status === 'running' && Date.now() - Date.parse(r.runnerHeartbeatAt ?? r.run.createdAt) > 30000)
            r.run.status = 'interrupted';
        return r.run;
    }));
    app.post<{
        Params: {
            id: string;
        };
    }>(`${p}/runs/:id/heartbeat`, async (req) => runTx(await identity(req.headers.authorization), req.params.id, r => {
        if (!active(r))
            fail('Run is closed', 409);
        r.run.updatedAt = now();
        r.runnerHeartbeatAt = now();
        r.run.status = 'running';
        return r.run;
    }));
    app.put<{
        Params: {
            id: string;
            nodeId: string;
        };
        Body: {
            result: NodeResult;
        };
    }>(`${p}/runs/:id/nodes/:nodeId`, async (req) => runTx(await identity(req.headers.authorization), req.params.id, r => {
        if (!active(r))
            fail('Run is closed', 409);
        const node = r.run.workflow.nodes.find(n => n.id === req.params.nodeId) ?? fail('Node not found', 404);
        const result = req.body?.result;
        if (!result || result.nodeId !== node.id || ![
            'running', 'passed', 'failed', 'skipped'
        ].includes(result.status))
            fail('Invalid node observation');
        const mode = r.run.testCase.modes?.[node.id] ?? node.mode;
        if (result.source !== mode)
            fail('Invalid observation source');
        if (mode === 'simulate')
            fail('Simulation observations are server-owned', 403);
        if (result.status === 'running') {
            if (r.run.nodes[node.id])
                fail('Node execution already claimed; real requests are never replayed', 409);
            if (!node.dependsOn.every(id => r.run.nodes[id]?.status === 'passed'))
                fail('Dependencies are not ready', 409);
            if (!jsonEqual(resolveInput(node, r.run.testCase.input, r.run.nodes), result.input!))
                fail('Input differs from workflow bindings', 409);
        }
        if (result.status === 'passed') {
            if (!Number.isInteger(result.httpStatus) || result.httpStatus! < 100 || result.httpStatus! > 599)
                fail('HTTP status required for real evidence');
            const expected = r.run.testCase.assertions.find(a => a.nodeId === node.id && 'httpStatus' in a);
            if ((result.httpStatus! < 200 || result.httpStatus! >= 300) && (!expected || !('httpStatus' in expected) || expected.httpStatus !== result.httpStatus))
                fail('Unexpected real HTTP error status');
            const operation = r.run.workflow.services.find(s => s.id === node.serviceId)!.operations.find(o => o.id === node.operationId)!;
            if (result.output === undefined || validateSchema(result.output, operation.outputSchema).length)
                fail('Invalid real node output');
            for (const a of r.run.testCase.assertions.filter(a => a.nodeId === node.id))
                if ('path' in a && !jsonEqual(readPointer(result.output!, a.path), a.equals))
                    fail('Assertion did not pass');
        }
        r.run.nodes[node.id] = structuredClone(result);
        r.run.updatedAt = now();
        return r.run;
    }));
    function recordRunnerErrors(run: Run, errors?: Run['runnerErrors']) {
        if (errors === undefined) return;
        if (!Array.isArray(errors) || errors.length > 201 || errors.some(error => !error || typeof error.message !== 'string' || !error.message.trim() || error.message.length > 4000 || (error.nodeId !== undefined && !run.workflow.nodes.some(node => node.id === error.nodeId))))
            fail('Invalid runner diagnostics');
        run.runnerErrors = errors.map(({ nodeId, message }) => ({ ...(nodeId === undefined ? {} : { nodeId }), message }));
    }
    async function close(i: Identity, id: string, status: Run['status'], runnerErrors?: Run['runnerErrors']) {
        const sessions = await runTx(i, id, r => {
            if (active(r) || (r.run.status === 'cancelled' && status === 'failed'))
                recordRunnerErrors(r.run, runnerErrors);
            if (!active(r)) {
                if (r.run.status === 'cancelled' && status === 'failed') {
                    r.run.status = 'failed';
                    r.run.updatedAt = now();
                }
                return [];
            }
            const selected = selectedNodes(r.run.workflow, r.run.testCase);
            if (status === 'passed' && [
                ...selected
            ].some(id => r.run.nodes[id]?.status !== 'passed'))
                fail('Run has unfinished or failed nodes', 409);
            if (status === 'passed' && r.invocations.some(v => v.dependencyId !== undefined && v.status !== 'completed'))
                fail('Run has unfinished or failed dependency calls', 409);
            for (const node of r.run.workflow.nodes)
                if (!r.run.nodes[node.id])
                    r.run.nodes[node.id] = {
                        nodeId: node.id, status: 'skipped', source: r.run.testCase.modes?.[node.id] ?? node.mode
                    };
            if (status === 'passed' && assertionErrors(r.run.testCase, r.run.nodes).length)
                fail('Run assertions did not pass', 409);
            r.run.status = status;
            r.run.updatedAt = now();
            r.states = {};
            const ids: string[] = [];
            for (const v of r.invocations) {
                if (v.sessionId) {
                    ids.push(v.sessionId);
                    v.cleanupPending = true;
                }
                if ([
                    'queued', 'running', 'indeterminate'
                ].includes(v.status))
                    v.status = 'cancelled';
            }
            return ids;
        });
        await Promise.allSettled(sessions.map(async (sessionId) => {
            await eve.cancel(sessionId);
            await runTx(i, id, r => {
                const v = r.invocations.find(v => v.sessionId === sessionId);
                if (v)
                    v.cleanupPending = false;
            });
        }));
        return runTx(i, id, r => r.run);
    }
    app.post<{
        Params: {
            id: string;
        };
        Body: {
            status: Run['status'];
            runnerErrors?: Run['runnerErrors'];
        };
    }>(`${p}/runs/:id/finish`, async (req) => {
        if (![
            'passed', 'failed', 'cancelled', 'interrupted'
        ].includes(req.body?.status))
            fail('Invalid finish status');
        const i = await identity(req.headers.authorization);
        if (req.body.status === 'interrupted')
            return runTx(i, req.params.id, r => {
                if (!active(r))
                    fail('Run is closed', 409);
                recordRunnerErrors(r.run, req.body.runnerErrors);
                r.run.status = 'interrupted';
                r.run.updatedAt = now();
                return r.run;
            });
        return close(i, req.params.id, req.body.status, req.body.runnerErrors);
    });
    app.post<{
        Params: {
            id: string;
        };
    }>(`${p}/runs/:id/cancel`, async (req) => close(await identity(req.headers.authorization), req.params.id, 'cancelled'));
    async function advance(i: Identity, runId: string, invocationId: string) {
        const claim = await runTx(i, runId, r => {
            const v = r.invocations.find(v => v.id === invocationId) ?? fail('Invocation not found', 404);
            if (!active(r))
                return {
                    v: structuredClone(v)
                };
            if (Date.now() - Date.parse(r.run.updatedAt) > 86400000) {
                r.run.status = 'cancelled';
                r.states = {};
                for (const q of r.invocations)
                    if ([
                        'queued', 'running', 'indeterminate'
                    ].includes(q.status))
                        q.status = 'cancelled';
                return {
                    v: structuredClone(v)
                };
            }
            if (v.status !== 'queued')
                return {
                    v: structuredClone(v)
                };
            if (r.invocations.some(q => q.instanceId === v.instanceId && q.id !== v.id && [
                'running', 'indeterminate'
            ].includes(q.status)))
                return {
                    v: structuredClone(v)
                };
            v.status = 'running';
            v.dispatchAt = now();
            recordInvocationNode(r, v);
            const target = invocationTarget(r, v);
            const context: SimulationContext = {
                model: r.pricing.model, service: r.run.workflow.services.find(s => s.id === target.serviceId)!, operationId: target.operationId, input: v.input, state: r.states[v.instanceId], scenario: r.run.testCase.scenarios?.[v.instanceId]
            };
            return {
                v: structuredClone(v), context
            };
        });
        if (claim.context) {
            let dispatching = false;
            try {
                const sessionId = await eve.create(claim.context.model);
                await runTx(i, runId, r => {
                    const v = r.invocations.find(v => v.id === invocationId)!;
                    v.sessionId = sessionId;
                    v.cleanupPending = true;
                });
                const stillActive = await runTx(i, runId, r => active(r));
                if (!stillActive) {
                    await eve.cancel(sessionId);
                    return;
                }
                dispatching = true;
                await eve.send(sessionId, claim.context);
                await runTx(i, runId, r => {
                    r.invocations.find(v => v.id === invocationId)!.acceptedAt = now();
                });
            }
            catch {
                await runTx(i, runId, r => {
                    const v = r.invocations.find(v => v.id === invocationId)!;
                    if (v.status === 'running') {
                        v.status = dispatching ? 'indeterminate' : 'failed';
                        v.error = dispatching ? 'Agent dispatch outcome unknown; inspect or cancel this run. It will not be submitted again.' : 'Agent session unavailable or model configuration mismatch; request was not dispatched.';
                        recordInvocationNode(r, v);
                    }
                });
            }
            return;
        }
        if (![
            'running', 'indeterminate'
        ].includes(claim.v.status))
            return;
        if (!claim.v.sessionId) {
            if (Date.now() - Date.parse(claim.v.dispatchAt!) > 60000)
                await runTx(i, runId, r => {
                    const v = r.invocations.find(v => v.id === invocationId)!;
                    v.status = 'failed';
                    v.error = 'Agent session creation was interrupted before input dispatch.';
                    recordInvocationNode(r, v);
                });
            return;
        }
        let result;
        try {
            result = await eve.poll(claim.v.sessionId);
        }
        catch {
            return;
        }
        if (result.status === 'running') {
            if (!claim.v.acceptedAt && result.dispatched === false && Date.now() - Date.parse(claim.v.dispatchAt!) > 60000)
                await runTx(i, runId, r => {
                    const v = r.invocations.find(v => v.id === invocationId)!;
                    if (v.status === 'running') {
                        v.status = 'indeterminate';
                        v.error = 'Dispatch was interrupted before acknowledgement; request will not be replayed.';
                    }
                });
            return;
        }
        await runTx(i, runId, r => {
            const v = r.invocations.find(v => v.id === invocationId)!;
            if (!active(r) || ![
                'running', 'indeterminate'
            ].includes(v.status))
                return;
            if (result.status === 'completed') {
                const target = invocationTarget(r, v);
                const operation = r.run.workflow.services.find(s => s.id === target.serviceId)!.operations.find(o => o.id === target.operationId)!;
                const errors = validateSchema(result.output as Json, operation.outputSchema ?? {});
                if (!isJson(result.output) || !isJson(result.state) || JSON.stringify(result).length > 2000000 || errors.length) {
                    v.status = 'failed';
                    v.error = 'Agent output failed the service contract';
                }
                else {
                    v.output = result.output;
                    v.usage = result.usage;
                    r.states[v.instanceId] = result.state;
                    v.status = 'completed';
                    delete v.error;
                }
            }
            else {
                v.status = result.status;
                v.error = result.error;
            }
            recordInvocationNode(r, v);
            r.run.updatedAt = now();
        });
        try {
            await eve.cancel(claim.v.sessionId);
            await runTx(i, runId, r => {
                r.invocations.find(v => v.id === invocationId)!.cleanupPending = false;
            });
        }
        catch { /* maintenance retries resource cleanup */
        }
    }
    app.post<{
        Params: {
            id: string;
        };
        Body: {
            nodeId: string;
            input: Json;
        };
    }>(`${p}/runs/:id/invocations`, async (req, reply) => {
        const i = await identity(req.headers.authorization);
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !key || key.length > 200)
            fail('Idempotency-Key required');
        const v = await runTx(i, req.params.id, r => {
            if (!active(r))
                fail('Run is closed', 409);
            const node = r.run.workflow.nodes.find(n => n.id === req.body?.nodeId) ?? fail('Node not found', 404);
            if ((r.run.testCase.modes?.[node.id] ?? node.mode) !== 'simulate')
                fail('Real nodes execute on the runner');
            if (!Object.hasOwn(req.body, 'input'))
                fail('Input required');
            const existing = r.invocations.find(v => v.key === key);
            if (existing) {
                if (existing.dependencyId !== undefined || existing.nodeId !== node.id || !jsonEqual(existing.input, req.body.input))
                    fail('Idempotency key conflict', 409);
                return structuredClone(existing);
            }
            if (!selectedNodes(r.run.workflow, r.run.testCase).has(node.id) || !node.dependsOn.every(id => r.run.nodes[id]?.status === 'passed'))
                fail('Node dependencies are not ready', 409);
            if (!jsonEqual(resolveInput(node, r.run.testCase.input, r.run.nodes), req.body.input))
                fail('Input differs from workflow bindings', 409);
            if (r.invocations.some(v => v.nodeId === node.id))
                fail('Node already invoked; resume the original invocation', 409);
            const operation = r.run.workflow.services.find(s => s.id === node.serviceId)!.operations.find(o => o.id === node.operationId)!;
            if (validateSchema(req.body.input, operation.inputSchema ?? {}).length)
                fail('Input failed the service contract');
            if (r.credits + r.pricing.invocationCredits > r.pricing.maxRunCredits)
                fail('Run credit budget exhausted', 402);
            r.credits += r.pricing.invocationCredits;
            r.run.creditsUsed = r.credits;
            const v: Invocation = {
                id: randomUUID(), key: key as string, nodeId: node.id, instanceId: node.instanceId, input: structuredClone(req.body.input), status: 'queued', createdAt: now()
            };
            r.invocations.push(v);
            r.run.updatedAt = now();
            return structuredClone(v);
        });
        await advance(i, req.params.id, v.id);
        reply.code(202);
        return runTx(i, req.params.id, r => publicInvocation(r.invocations.find(q => q.id === v.id)!));
    });
    app.post<{
        Params: { id: string; dependencyId: string };
        Body: { input: Json };
    }>(`${p}/runs/:id/dependencies/:dependencyId/invocations`, async (req, reply) => {
        const i = await identity(req.headers.authorization);
        const key = req.headers['idempotency-key'];
        if (typeof key !== 'string' || !key || key.length > 200)
            fail('Idempotency-Key required');
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)
            || !Object.hasOwn(req.body, 'input') || Object.keys(req.body).some(key => key !== 'input') || !isJson(req.body.input))
            fail('Provide a JSON input');
        const v = await runTx(i, req.params.id, r => {
            if (!active(r))
                fail('Run is closed', 409);
            if (r.run.location !== 'local')
                fail('Dependency endpoints require the local runner', 409);
            const dependency = r.run.workflow.dependencies?.find(item => item.id === req.params.dependencyId)
                ?? fail('Dependency endpoint not found', 404);
            const existing = r.invocations.find(item => item.key === key);
            if (existing) {
                if (existing.nodeId !== undefined || existing.dependencyId !== dependency.id || !jsonEqual(existing.input, req.body.input))
                    fail('Idempotency key conflict', 409);
                return structuredClone(existing);
            }
            const operation = r.run.workflow.services.find(service => service.id === dependency.serviceId)!.operations.find(item => item.id === dependency.operationId)!;
            if (validateSchema(req.body.input, operation.inputSchema ?? {}).length)
                fail('Input failed the service contract');
            if (r.credits + r.pricing.invocationCredits > r.pricing.maxRunCredits)
                fail('Run credit budget exhausted', 402);
            r.credits += r.pricing.invocationCredits;
            r.run.creditsUsed = r.credits;
            const invocation: Invocation = {
                id: randomUUID(), key: key as string, dependencyId: dependency.id, instanceId: dependency.instanceId,
                input: structuredClone(req.body.input), status: 'queued', createdAt: now()
            };
            r.invocations.push(invocation);
            r.run.updatedAt = now();
            return structuredClone(invocation);
        });
        await advance(i, req.params.id, v.id);
        reply.code(202);
        return runTx(i, req.params.id, r => publicInvocation(r.invocations.find(item => item.id === v.id)!));
    });
    app.get<{
        Params: {
            id: string;
            invocationId: string;
        };
    }>(`${p}/runs/:id/invocations/:invocationId`, async (req) => {
        const i = await identity(req.headers.authorization);
        await advance(i, req.params.id, req.params.invocationId);
        return runTx(i, req.params.id, r => publicInvocation(r.invocations.find(v => v.id === req.params.invocationId) ?? fail('Invocation not found', 404)));
    });
    app.get(`${p}/tokens`, async (req) => {
        const i = await identity(req.headers.authorization);
        if (i.runner)
            fail('Sign in to manage tokens', 403);
        return {
            tokens: (await store.tokens(i.account)).map(({ hash, account, ...t }) => t)
        };
    });
    app.post<{
        Body: {
            name: string;
            workflowId?: string;
        };
    }>(`${p}/tokens`, async (req) => {
        const i = await identity(req.headers.authorization);
        if (i.runner)
            fail('Sign in to manage tokens', 403);
        if (!req.body?.name || req.body.name.length > 100)
            fail('Token name required');
        if (req.body.workflowId && !(await store.workflows(i.account)).some(w => w.id === req.body.workflowId))
            fail('Workflow not found', 404);
        const token = `xe_${randomBytes(32).toString('base64url')}`;
        const record = {
            id: randomUUID(), account: i.account, hash: hash(token), name: req.body.name, workflowId: req.body.workflowId, createdAt: now(), expiresAt: new Date(Date.now() + 30 * 86400000).toISOString()
        };
        await store.saveToken(record);
        return {
            id: record.id, token, expiresAt: record.expiresAt
        };
    });
    app.delete<{
        Params: {
            id: string;
        };
    }>(`${p}/tokens/:id`, async (req) => {
        const i = await identity(req.headers.authorization);
        if (i.runner)
            fail('Sign in to manage tokens', 403);
        await store.revokeToken(i.account, req.params.id);
        return {
            revoked: true
        };
    });
    app.get(`${p}/maintenance`, async (req) => {
        if (!config.cronSecret || req.headers.authorization !== `Bearer ${config.cronSecret}`)
            fail('Authentication required', 401);
        const stale = await store.staleRuns();
        for (const r of stale)
            await close({
                account: r.account, runner: false
            }, r.id, 'cancelled');
        const pending = await store.cleanupRuns();
        for (const q of pending) {
            const i: Identity = {
                account: q.account, runner: false
            };
            const sessions = await runTx(i, q.id, r => r.invocations.filter(v => v.cleanupPending && v.sessionId && ![
                'queued', 'running', 'indeterminate'
            ].includes(v.status)).map(v => v.sessionId!));
            for (const sessionId of sessions)
                try {
                    await eve.cancel(sessionId);
                    await runTx(i, q.id, r => {
                        r.invocations.find(v => v.sessionId === sessionId)!.cleanupPending = false;
                    });
                }
                catch { /* retain for next scheduled attempt */
                }
        }
        return {
            closed: stale.length
        };
    });
    return app;
}
