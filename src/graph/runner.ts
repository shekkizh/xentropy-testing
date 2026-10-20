import { assertionErrors, assertWorkflow, resolveInput, selectedNodes, validateSchema, type Json, type NodeResult, type Run, type WorkflowNode } from './model.js';
import { GraphApiError, type RunnerClient } from './client.js';
export interface DependencySession {
    close(): Promise<void>;
    error?(): string | undefined;
}
export interface RunnerOptions {
    signal?: AbortSignal;
    concurrency?: number;
    pollIntervalMs?: number;
    onUpdate?: (run: Run) => void;
    secrets?: Record<string, string>;
    fetch?: typeof fetch;
    /** Injected only by the local entrypoint; browser code never opens listeners. */
    startDependencies?: (run: Run, signal: AbortSignal) => Promise<DependencySession>;
}
const now = () => new Date().toISOString();
function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(new Error('Cancelled'));
            return;
        }
        const stop = () => {
            clearTimeout(timer);
            reject(new Error('Cancelled'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', stop);
            resolve();
        }, ms);
        signal.addEventListener('abort', stop, {
            once: true
        });
    });
}
async function realCall(node: WorkflowNode, input: Json, run: Run, options: RunnerOptions, signal: AbortSignal): Promise<{
    output: Json;
    httpStatus: number;
}> {
    const config = node.real;
    if (!config)
        throw new Error('Real service HTTP configuration missing');
    const headers = {
        ...config.headers
    };
    for (const [header, ref] of Object.entries(config.secretHeaders ?? {})) {
        if (run.location === 'browser')
            throw new Error('This service uses secrets; execute it with the local runner');
        const secret = options.secrets?.[ref];
        if (!secret)
            throw new Error(`Missing local secret ${ref}`);
        headers[header] = secret;
    }
    const url = new URL(config.url), method = config.method.toUpperCase();
    let body: string | undefined;
    if (method === 'GET' || method === 'HEAD') {
        if (input !== null) {
            if (typeof input !== 'object' || Array.isArray(input))
                throw new Error('GET/HEAD input must be an object or null');
            for (const [key, value] of Object.entries(input))
                url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
        }
    }
    else {
        headers['Content-Type'] ??= 'application/json';
        body = JSON.stringify(input);
    }
    const timeout = AbortSignal.timeout(config.timeoutMs ?? 60000);
    const response = await (options.fetch ?? fetch)(url, {
        method, headers, body, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([
            signal, timeout
        ])
    });
    const content = await response.text();
    if (content.length > 2000000)
        throw new Error('Service response exceeded 2 MB');
    let output: Json;
    try {
        output = JSON.parse(content) as Json;
    }
    catch {
        output = content;
    }
    const serializedOutput = JSON.stringify(output);
    for (const ref of Object.values(config.secretHeaders ?? {})) {
        const secret = options.secrets?.[ref];
        if (secret && (content.includes(secret) || serializedOutput.includes(JSON.stringify(secret).slice(1, -1))))
            throw new Error('Real service echoed a local credential; response was discarded before recording or forwarding');
    }
    // HTTP error bodies are valid service outputs and may be asserted by a test.
    return {
        output, httpStatus: response.status
    };
}
/** One DAG execution owns one session. Simulated results are written only by the server. */
export async function runWorkflow(client: RunnerClient, original: Run, options: RunnerOptions = {}): Promise<Run> {
    assertWorkflow(original.workflow);
    if (![
        'running', 'interrupted'
    ].includes(original.status))
        return original;
    const run = structuredClone(original);
    run.status = 'running';
    delete run.runnerErrors;
    const selected = selectedNodes(run.workflow, run.testCase);
    const controller = new AbortController();
    let stopped = false, failed = false, transportFailure: unknown;
    const active = new Map<string, Promise<void>>(), instances = new Set<string>();
    let dependencies: DependencySession | undefined;
    const diagnostics = (error?: unknown): NonNullable<Run['runnerErrors']> => {
        const errors = Object.values(run.nodes).flatMap(result => result.error ? [{ nodeId: result.nodeId, message: result.error }] : []);
        const message = error instanceof Error ? error.message : error === undefined ? undefined : String(error);
        const combined: NonNullable<Run['runnerErrors']> = message && !errors.some(entry => entry.message === message) ? [...errors, { message }] : errors;
        return combined.map(entry => {
            let message = entry.message;
            for (const secret of Object.values(options.secrets ?? {}))
                if (secret) message = message.split(secret).join('[redacted]');
            return { ...entry, message: message.slice(0, 4000) || 'Execution failed without an error message.' };
        });
    };
    const notify = () => options.onUpdate?.(structuredClone(run));
    let cancellation: Promise<unknown> | undefined;
    const abort = () => {
        stopped = true;
        controller.abort();
        cancellation ??= client.cancelRun(run.id).catch(() => undefined);
    };
    options.signal?.addEventListener('abort', abort, {
        once: true
    });
    if (options.signal?.aborted)
        abort();
    const isRunnerAbort = (error: unknown) => controller.signal.aborted && (error === controller.signal.reason || (error instanceof Error && error.name === 'AbortError'));
    const heartbeat = setInterval(() => {
        void client.heartbeat(run.id, controller.signal).catch(error => {
            if (isRunnerAbort(error))
                return;
            transportFailure = error;
            stopped = true;
            controller.abort();
        });
    }, 30000);
    const source = (node: WorkflowNode) => run.testCase.modes?.[node.id] ?? node.mode;
    async function execute(node: WorkflowNode): Promise<void> {
        const mode = source(node);
        const previous = run.nodes[node.id];
        const result: NodeResult = {
            nodeId: node.id, status: 'running', source: mode, startedAt: previous?.startedAt ?? now()
        };
        run.nodes[node.id] = result;
        notify();
        try {
            if (mode === 'real' && (previous?.status === 'running' || previous?.status === 'failed'))
                throw new Error('Interrupted real request has an uncertain outcome; it will not be replayed. Start a new run after checking the service.');
            result.input = resolveInput(node, run.testCase.input, run.nodes);
            const operation = run.workflow.services.find(s => s.id === node.serviceId)!.operations.find(o => o.id === node.operationId)!;
            const inputErrors = validateSchema(result.input, operation.inputSchema);
            if (inputErrors.length)
                throw new Error(inputErrors.join('; '));
            if (mode === 'simulate') {
                let invocation;
                try {
                    invocation = await client.invoke(run.id, node.id, result.input, `${run.id}:${node.id}`, controller.signal);
                }
                catch (error) {
                    if (!isRunnerAbort(error) && (!(error instanceof GraphApiError) || error.status >= 500))
                        transportFailure = error;
                    throw error;
                }
                while (invocation.status === 'queued' || invocation.status === 'running') {
                    await pause(options.pollIntervalMs ?? 1000, controller.signal);
                    try {
                        invocation = await client.invocation(run.id, invocation.id, controller.signal);
                    }
                    catch (error) {
                        if (!isRunnerAbort(error) && (!(error instanceof GraphApiError) || error.status >= 500))
                            transportFailure = error;
                        throw error;
                    }
                }
                if (invocation.status !== 'completed')
                    throw new Error(invocation.error ?? `Simulation ${invocation.status}`);
                if (invocation.output === undefined)
                    throw new Error('Simulation completed without output');
                result.output = invocation.output;
            }
            else {
                await client.recordNode(run.id, result);
                const response = await realCall(node, result.input, run, options, controller.signal);
                result.output = response.output;
                result.httpStatus = response.httpStatus;
                if ((response.httpStatus < 200 || response.httpStatus >= 300) && !run.testCase.assertions.some(a => a.nodeId === node.id && 'httpStatus' in a && a.httpStatus === response.httpStatus))
                    throw new Error(`Unexpected HTTP ${response.httpStatus}`);
            }
            const dependencyError = dependencies?.error?.();
            if (dependencyError)
                throw new Error(dependencyError);
            const outputErrors = validateSchema(result.output, operation.outputSchema);
            if (outputErrors.length)
                throw new Error(outputErrors.join('; '));
            const nodeAssertions = assertionErrors({
                ...run.testCase, assertions: run.testCase.assertions.filter(a => a.nodeId === node.id)
            }, run.nodes);
            if (nodeAssertions.length)
                throw new Error(nodeAssertions.join('; '));
            result.status = 'passed';
            result.finishedAt = now();
            if (mode === 'real')
                await client.recordNode(run.id, result);
        }
        catch (error) {
            result.status = 'failed';
            result.error = error instanceof Error ? error.message : 'Execution failed';
            for (const ref of Object.values(node.real?.secretHeaders ?? {})) {
                const secret = options.secrets?.[ref];
                if (secret)
                    result.error = result.error.split(secret).join('[redacted]');
            }
            result.finishedAt = now();
            failed = true;
            stopped = true;
            controller.abort();
            if (mode === 'real') {
                try {
                    await client.recordNode(run.id, result);
                }
                catch (e) {
                    transportFailure = e;
                }
            }
        }
        finally {
            instances.delete(node.instanceId);
            notify();
        }
    }
    try {
        if (run.workflow.dependencies?.length) {
            if (run.location !== 'local' || !options.startDependencies)
                throw new Error('This workflow exposes dependency endpoints; execute it with the local runner');
            dependencies = await options.startDependencies(run, controller.signal);
        }
        await client.heartbeat(run.id, controller.signal);
        // Persist skipped real-node evidence; hosted simulation evidence remains server-owned.
        for (const node of run.workflow.nodes)
            if (!selected.has(node.id)) {
                const result: NodeResult = {
                    nodeId: node.id, status: 'skipped', source: source(node)
                };
                run.nodes[node.id] = result;
                if (result.source === 'real')
                    await client.recordNode(run.id, result);
            }
        const pending = new Set([
            ...selected
        ].filter(id => run.nodes[id]?.status !== 'passed'));
        const concurrency = Math.max(1, Math.min(32, Math.floor(options.concurrency ?? 4)));
        while (pending.size || active.size) {
            if (!stopped)
                for (const node of run.workflow.nodes) {
                    if (stopped || active.size >= concurrency)
                        break;
                    if (!pending.has(node.id) || instances.has(node.instanceId) || !node.dependsOn.every(id => run.nodes[id]?.status === 'passed'))
                        continue;
                    pending.delete(node.id);
                    instances.add(node.instanceId);
                    const task = execute(node).finally(() => {
                        active.delete(node.id);
                    });
                    active.set(node.id, task);
                }
            if (active.size)
                await Promise.race(active.values());
            else {
                if (pending.size && !stopped) {
                    failed = true;
                    stopped = true;
                }
                break;
            }
        }
        if (stopped && !transportFailure) {
            await (cancellation ?? client.cancelRun(run.id));
            for (const id of pending) {
                const node = run.workflow.nodes.find(n => n.id === id)!;
                run.nodes[id] = {
                    nodeId: id, status: 'skipped', source: source(node)
                };
            }
        }
        if (transportFailure)
            throw transportFailure;
        if (!stopped && assertionErrors(run.testCase, run.nodes).length)
            failed = true;
        await dependencies?.close();
        const dependencyError = dependencies?.error?.();
        if (dependencyError) failed = true;
        const status = options.signal?.aborted ? 'cancelled' : failed ? 'failed' : 'passed';
        run.runnerErrors = diagnostics(dependencyError);
        const finished = await client.finishRun(run.id, status, run.runnerErrors);
        Object.assign(run, finished);
        notify();
        return finished;
    }
    catch (error) {
        run.runnerErrors = diagnostics(error);
        run.status = options.signal?.aborted ? 'cancelled' : 'interrupted';
        run.updatedAt = now();
        notify();
        if (options.signal?.aborted) {
            await (cancellation ?? client.cancelRun(run.id)).catch(() => {
            });
            return run;
        }
        await client.finishRun(run.id, 'interrupted', run.runnerErrors).catch(() => {
        });
        throw error;
    }
    finally {
        await dependencies?.close();
        clearInterval(heartbeat);
        options.signal?.removeEventListener('abort', abort);
    }
}
