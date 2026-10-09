import { Client } from 'eve/client';
import type { Json, ServiceDefinition } from './model.js';
export interface SimulationContext {
    model?: string;
    service: ServiceDefinition;
    operationId: string;
    input: Json;
    state: Json;
    scenario?: string;
}
export interface SimulationResult {
    status: 'running' | 'completed' | 'failed' | 'cancelled';
    output?: Json;
    state?: Json;
    error?: string;
    dispatched?: boolean;
    usage?: {
        inputTokens: number;
        outputTokens: number;
        costUsd?: number;
    };
}
export interface EveRuntime {
    create(model?: string): Promise<string>;
    send(sessionId: string, context: SimulationContext): Promise<void>;
    poll(sessionId: string): Promise<SimulationResult>;
    cancel(sessionId: string): Promise<void>;
}
/** One durable Eve session per invocation. Explicit service state is the only cross-request memory. */
export class HostedEveRuntime implements EveRuntime {
    private client: Client;
    constructor(host: string, token: string) {
        if (!host || !token)
            throw new Error('EVE_RUNTIME_URL and EVE_RUNTIME_TOKEN are required');
        const url = new URL(host);
        if (url.protocol !== 'https:' && ![
            'localhost', '127.0.0.1'
        ].includes(url.hostname))
            throw new Error('Eve runtime requires HTTPS');
        this.client = new Client({
            host, auth: {
                bearer: token
            }, redirect: 'error'
        });
    }
    async create(model?: string) {
        const info = await this.client.info({
            signal: AbortSignal.timeout(20000)
        });
        if (!model || info.agent.model.id !== model)
            throw new Error('Configured Eve model does not match runtime model');
        return (await this.client.sessions.create({
            signal: AbortSignal.timeout(20000)
        })).session.state.sessionId;
    }
    async send(id: string, context: SimulationContext) {
        await this.client.sessions.attach(id).send(JSON.stringify(context), {
            signal: AbortSignal.timeout(20000), outputSchema: {
                type: 'object', properties: {
                    output: {}, state: {}
                }, required: [
                    'output', 'state'
                ], additionalProperties: false
            }
        });
    }
    async poll(id: string): Promise<SimulationResult> {
        let payload: {
            output: Json;
            state: Json;
        } | undefined;
        let completed = false;
        let dispatched = false;
        let terminal = false;
        const usage: {
            inputTokens: number;
            outputTokens: number;
            costUsd?: number;
        } = {
            inputTokens: 0, outputTokens: 0
        };
        for await (const event of this.client.sessions.attach(id).stream({
            follow: false, signal: AbortSignal.timeout(20000)
        })) {
            if (event.type === 'turn.started' || event.type === 'message.received')
                dispatched = true;
            if (event.type === 'result.completed')
                payload = event.data.result as unknown as typeof payload;
            if (event.type === 'step.completed' && event.data.usage) {
                usage.inputTokens += event.data.usage.inputTokens ?? 0;
                usage.outputTokens += event.data.usage.outputTokens ?? 0;
                if (event.data.usage.costUsd !== undefined)
                    usage.costUsd = (usage.costUsd ?? 0) + event.data.usage.costUsd;
            }
            if (event.type === 'input.requested')
                return {
                    status: 'failed', error: 'Eve paused for input or budget approval; unattended service invocation cannot continue'
                };
            if (event.type === 'session.completed')
                terminal = true;
            if (event.type === 'turn.completed')
                completed = true;
            if (event.type === 'turn.failed' || event.type === 'session.failed')
                return {
                    status: 'failed', error: 'Eve could not produce a valid service response'
                };
            if (event.type === 'turn.cancelled')
                return {
                    status: 'cancelled'
                };
        }
        return completed ? payload && Object.hasOwn(payload, 'output') && Object.hasOwn(payload, 'state') ? {
            status: 'completed', ...payload, usage
        } : {
            status: 'failed', error: 'Eve completed without a structured service result'
        } : {
            status: terminal ? 'failed' : 'running', ...(terminal ? {
                error: 'Eve session ended without a completed service response'
            } : {}), dispatched
        };
    }
    async cancel(id: string) {
        await this.client.sessions.attach(id).reset({
            reason: 'xEntropy invocation closed'
        });
    }
}
