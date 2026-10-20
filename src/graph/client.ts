import { assertWorkflow, jsonEqual, type Invocation, type Json, type NodeResult, type Run, type Workflow } from './model.js';
export interface RunnerClient {
    invoke(runId: string, nodeId: string, input: Json, key: string, signal?: AbortSignal): Promise<Invocation>;
    invokeDependency?(runId: string, dependencyId: string, input: Json, key: string, signal?: AbortSignal): Promise<Invocation>;
    invocation(runId: string, id: string, signal?: AbortSignal): Promise<Invocation>;
    recordNode(runId: string, result: NodeResult): Promise<unknown>;
    finishRun(runId: string, status: 'passed' | 'failed' | 'cancelled' | 'interrupted', runnerErrors?: Run['runnerErrors']): Promise<Run>;
    cancelRun(runId: string): Promise<unknown>;
    heartbeat(runId: string, signal?: AbortSignal): Promise<unknown>;
}
export interface RunnerToken {
    id: string;
    name: string;
    workflowId?: string;
    createdAt: string;
    revokedAt?: string;
}
export class GraphApiError extends Error {
    constructor(message: string, readonly status: number) {
        super(message);
        this.name = 'GraphApiError';
    }
}
function withSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
        const aborted = () => reject(signal.reason ?? new Error('Request aborted'));
        operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
        if (signal.aborted) {
            aborted();
            return;
        }
        signal.addEventListener('abort', aborted, {
            once: true
        });
    });
}
export class GraphClient implements RunnerClient {
    constructor(readonly baseUrl: string, private readonly token: string | (() => Promise<string>), private readonly transport: typeof fetch = globalThis.fetch.bind(globalThis), private readonly requestTimeoutMs = 60000) {
        const url = new URL(baseUrl);
        if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && [
            'localhost', '127.0.0.1', '[::1]'
        ].includes(url.hostname))) || url.username || url.password || url.search || url.hash)
            throw new Error('xEntropy API must use HTTPS (HTTP is permitted only on loopback) without URL credentials, query or fragment');
    }
    private async request<T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, callerSignal?: AbortSignal): Promise<T> {
        const signal = callerSignal ? AbortSignal.any([
            callerSignal, AbortSignal.timeout(this.requestTimeoutMs)
        ]) : AbortSignal.timeout(this.requestTimeoutMs);
        signal.throwIfAborted();
        const token = typeof this.token === 'string' ? this.token : await withSignal(this.token(), signal);
        const transport = this.transport;
        const response = await withSignal(transport(`${this.baseUrl.replace(/\/$/, '')}/v1/graph${path}`, {
            method, redirect: 'error', credentials: 'omit', signal, headers: {
                ...(body === undefined ? {} : {
                    'Content-Type': 'application/json'
                }), Authorization: `Bearer ${token}`, ...headers
            }, ...(body === undefined ? {} : {
                body: JSON.stringify(body)
            })
        }), signal);
        const result = await withSignal(response.json(), signal) as any;
        if (!response.ok)
            throw new GraphApiError(typeof result.error === 'string' ? result.error : `Request failed (${response.status})`, response.status);
        return result as T;
    }
    async listWorkflows(): Promise<Workflow[]> {
        const r = await this.request<Workflow[] | {
            workflows: Workflow[];
        }>('/workflows');
        return Array.isArray(r) ? r : r.workflows;
    }
    saveWorkflow(workflow: Workflow): Promise<Workflow> {
        return this.request('/workflows', 'POST', workflow);
    }
    getWorkflow(id: string): Promise<Workflow> {
        return this.request(`/workflows/${encodeURIComponent(id)}`);
    }
    async startRun(workflow: Workflow, testCaseId: string, location: 'browser' | 'local', options: {
        idempotencyKey?: string;
        signal?: AbortSignal;
    } = {}): Promise<Run> {
        const run = await this.request<Run>('/runs', 'POST', {
            workflow, testCaseId, location
        }, {
            'Idempotency-Key': options.idempotencyKey ?? globalThis.crypto.randomUUID()
        }, options.signal);
        assertRun(run);
        return run;
    }
    async listRuns(): Promise<Run[]> {
        const r = await this.request<Run[] | {
            runs: Run[];
        }>('/runs');
        return Array.isArray(r) ? r : r.runs;
    }
    async getRun(id: string): Promise<Run> {
        const run = await this.request<Run>(`/runs/${encodeURIComponent(id)}`);
        assertRun(run);
        return run;
    }
    recordNode(id: string, result: NodeResult): Promise<unknown> {
        return this.request(`/runs/${encodeURIComponent(id)}/nodes/${encodeURIComponent(result.nodeId)}`, 'PUT', {
            result
        });
    }
    finishRun(id: string, status: 'passed' | 'failed' | 'cancelled' | 'interrupted', runnerErrors?: Run['runnerErrors']): Promise<Run> {
        return this.request(`/runs/${encodeURIComponent(id)}/finish`, 'POST', {
            status, ...(runnerErrors === undefined ? {} : { runnerErrors })
        });
    }
    cancelRun(id: string): Promise<Run> {
        return this.request(`/runs/${encodeURIComponent(id)}/cancel`, 'POST', {});
    }
    heartbeat(id: string, signal?: AbortSignal): Promise<unknown> {
        return this.request(`/runs/${encodeURIComponent(id)}/heartbeat`, 'POST', {}, {}, signal);
    }
    invoke(id: string, nodeId: string, input: Json, key: string, signal?: AbortSignal): Promise<Invocation> {
        return this.request(`/runs/${encodeURIComponent(id)}/invocations`, 'POST', {
            nodeId, input
        }, {
            'Idempotency-Key': key
        }, signal);
    }
    invokeDependency(id: string, dependencyId: string, input: Json, key: string, signal?: AbortSignal): Promise<Invocation> {
        return this.request(`/runs/${encodeURIComponent(id)}/dependencies/${encodeURIComponent(dependencyId)}/invocations`, 'POST', {
            input
        }, {
            'Idempotency-Key': key
        }, signal);
    }
    invocation(id: string, invocationId: string, signal?: AbortSignal): Promise<Invocation> {
        return this.request(`/runs/${encodeURIComponent(id)}/invocations/${encodeURIComponent(invocationId)}`, 'GET', undefined, {}, signal);
    }
    async listTokens(): Promise<RunnerToken[]> {
        const r = await this.request<RunnerToken[] | {
            tokens: RunnerToken[];
        }>('/tokens');
        return Array.isArray(r) ? r : r.tokens;
    }
    createToken(name: string, workflowId?: string): Promise<{
        id: string;
        token: string;
        expiresAt: string;
    }> {
        return this.request('/tokens', 'POST', {
            name, workflowId
        });
    }
    revokeToken(id: string): Promise<unknown> {
        return this.request(`/tokens/${encodeURIComponent(id)}`, 'DELETE');
    }
}
function assertRun(run: Run): void {
    if (!run || typeof run.id !== 'string' || ![
        'local', 'browser'
    ].includes(run.location) || ![
        'running', 'passed', 'failed', 'cancelled', 'interrupted'
    ].includes(run.status) || !run.nodes || typeof run.nodes !== 'object')
        throw new Error('Invalid run response');
    assertWorkflow(run.workflow);
    const expected = run.workflow.tests.find(t => t.id === run.testCase?.id);
    if (!expected || !jsonEqual(expected as unknown as Json, run.testCase as unknown as Json))
        throw new Error('Run test case does not match workflow snapshot');
}
