import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { createHash, randomUUID } from 'node:crypto';
import { GraphApiError, type RunnerClient } from './client.js';
import { assertWorkflow, type Json, type Run } from './model.js';
import type { DependencySession } from './runner.js';

export interface DependencyAddress {
    id: string;
    env: string;
    baseUrl: string;
    url: string;
}
export interface DependencyBridgeOptions {
    signal?: AbortSignal;
    pollIntervalMs?: number;
    requestTimeoutMs?: number;
    /** Known credentials must not enter simulation inputs or native responses. */
    secrets?: string[];
    onReady?: (addresses: DependencyAddress[]) => void | Promise<void>;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', stop);
            resolve();
        }, ms);
        signal.addEventListener('abort', stop, { once: true });
        if (signal.aborted) stop();
    });
}

/** Native listeners only invoke declared simulated dependencies; no real target exists. */
export async function startDependencyBridge(client: RunnerClient, run: Run, options: DependencyBridgeOptions = {}): Promise<DependencySession & { addresses: DependencyAddress[] }> {
    assertWorkflow(run.workflow);
    if (run.location !== 'local') throw new Error('Dependency endpoints require the local runner');
    if (!client.invokeDependency) throw new Error('The API client does not support dependency endpoints');
    const invoke = client.invokeDependency.bind(client);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const listeners: ReturnType<typeof Fastify>[] = [];
    const addresses: DependencyAddress[] = [];
    const inFlight = new Set<Promise<unknown>>();
    let closed = false;
    let starting = true;
    let closing: Promise<void> | undefined;
    let failure: string | undefined;
    const redact = (message: string) => (options.secrets ?? []).reduce((text, secret) => secret ? text.split(secret).join('[redacted]') : text, message);
    const containsSecret = (value: Json) => {
        const text = JSON.stringify(value);
        return (options.secrets ?? []).some(secret => secret && text.includes(JSON.stringify(secret).slice(1, -1)));
    };
    function close(): Promise<void> {
        if (closing) return closing;
        closed = true;
        closing = (async () => {
            // Drain admitted work, then close every connection, including partial uploads
            // that never reached the handler. New requests cannot enter during draining.
            await Promise.allSettled(inFlight);
            await Promise.all(listeners.map(listener => listener.close()));
            controller.abort();
        })();
        return closing;
    }
    const aborted = () => {
        controller.abort();
        // Setup owns cleanup until all pending listen() calls have settled.
        if (!starting) void close();
    };
    options.signal?.addEventListener('abort', aborted, { once: true });
    try {
        signal.throwIfAborted();
        for (const dependency of run.workflow.dependencies ?? []) {
            signal.throwIfAborted();
            const app = Fastify({ bodyLimit: 2_000_000, logger: false, forceCloseConnections: true,
                requestTimeout: options.requestTimeoutMs ?? 300_000, connectionTimeout: (options.requestTimeoutMs ?? 300_000) + 1000 });
            listeners.push(app);
            app.addHook('onRequest', async (request, reply) => {
                // Listeners restart between sessions; clients must not reuse an old socket.
                reply.header('connection', 'close');
                // Reject browser requests and DNS rebinding to a non-loopback authority.
                if (request.headers.origin !== undefined || request.headers.host !== `127.0.0.1:${dependency.port}`)
                    return reply.code(403).send({ error: 'This endpoint accepts local service requests only' });
                if (closed || signal.aborted) return reply.code(503).send({ error: 'Simulation session is closing' });
            });
            async function handle(request: FastifyRequest, reply: FastifyReply) {
                if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? ''))
                    return reply.code(415).send({ error: 'Dependency endpoints require application/json' });
                const suppliedKey = request.headers['idempotency-key'];
                if (suppliedKey !== undefined && (typeof suppliedKey !== 'string' || !suppliedKey.trim() || suppliedKey.length > 200))
                    return reply.code(400).send({ error: 'Idempotency-Key must be a nonempty string of at most 200 characters' });
                if (request.body === undefined) return reply.code(400).send({ error: 'A JSON request body is required' });
                const input = request.body as Json;
                if (containsSecret(input)) return reply.code(400).send({ error: 'Request contains a local credential; it was not sent to the simulator' });
                const key = suppliedKey ?? randomUUID();
                // A caller can reuse its native key across different dependency services.
                const admissionKey = createHash('sha256').update(JSON.stringify([run.id, dependency.id, key])).digest('hex');
                reply.header('idempotency-key', key).header('x-xentropy-run-id', run.id);
                const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(options.requestTimeoutMs ?? 300_000)]);
                try {
                    let invocation = await invoke(run.id, dependency.id, input, admissionKey, requestSignal);
                    reply.header('x-xentropy-invocation-id', invocation.id);
                    while (invocation.status === 'queued' || invocation.status === 'running') {
                        await pause(options.pollIntervalMs ?? 1000, requestSignal);
                        invocation = await client.invocation(run.id, invocation.id, requestSignal);
                    }
                    if (invocation.status !== 'completed' || invocation.output === undefined)
                        throw new Error(invocation.error ?? `Dependency simulation ${invocation.status}`);
                    if (containsSecret(invocation.output)) throw new Error('Simulation response contains a local credential and was discarded');
                    let status = 200, body = invocation.output;
                    if (dependency.responseMode === 'http') {
                        const envelope = invocation.output;
                        if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) ||
                            !Number.isInteger(envelope.status) || (envelope.status as number) < 200 || (envelope.status as number) > 599 ||
                            !Object.hasOwn(envelope, 'body'))
                            throw new Error('HTTP response mode requires a simulated {status: 200..599, body: JSON} result');
                        status = envelope.status as number;
                        body = envelope.body;
                        if ((status === 204 || status === 304) && body !== null)
                            throw new Error('HTTP 204 and 304 responses must have a null body');
                    }
                    reply.header('x-xentropy-source', 'simulate').code(status);
                    if (status === 204 || status === 304) return reply.send();
                    // Explicit serialization preserves strings and null as JSON.
                    return reply.type('application/json').send(JSON.stringify(body));
                } catch (error) {
                    const message = redact(error instanceof Error ? error.message : 'Dependency simulation failed');
                    const status = error instanceof GraphApiError ? error.status : requestSignal.aborted ? 504 : 502;
                    failure ??= `Dependency ${dependency.id}: ${message}`;
                    return reply.code(status).send({ error: message });
                }
            }
            app.post(dependency.path, (request, reply) => {
                if (closed || signal.aborted) return reply.code(503).send({ error: 'Simulation session is closing' });
                const task = handle(request, reply);
                inFlight.add(task);
                return task.finally(() => { inFlight.delete(task); });
            });
            const baseUrl = await app.listen({ host: '127.0.0.1', port: dependency.port });
            signal.throwIfAborted();
            addresses.push({ id: dependency.id, env: dependency.env, baseUrl, url: `${baseUrl}${dependency.path}` });
        }
        await options.onReady?.(addresses);
        signal.throwIfAborted();
        starting = false;
        return {
            addresses,
            error: () => failure,
            close: async () => {
                try { await close(); }
                finally { options.signal?.removeEventListener('abort', aborted); }
            }
        };
    } catch (error) {
        starting = false;
        controller.abort();
        await close();
        options.signal?.removeEventListener('abort', aborted);
        throw error;
    }
}
