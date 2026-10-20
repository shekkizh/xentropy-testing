/** Browser-safe contract shared by the graph editor, local runner and hosted API. */
export type Json = null | boolean | number | string | Json[] | {
    [key: string]: Json;
};
export interface ServiceDefinition {
    id: string;
    revision: number;
    name: string;
    instructions: string;
    files: {
        path: string;
        content: string;
        encoding?: 'utf8' | 'base64';
    }[];
    operations: {
        id: string;
        name: string;
        inputSchema?: object;
        outputSchema?: object;
    }[];
    initialState: Json;
}
export interface WorkflowNode {
    id: string;
    serviceId: string;
    operationId: string;
    instanceId: string;
    mode: 'real' | 'simulate';
    dependsOn: string[];
    input: Json;
    bindings: {
        target: string;
        source: string;
        path: string;
    }[];
    real?: {
        url: string;
        method: string;
        headers?: Record<string, string>;
        secretHeaders?: Record<string, string>;
        timeoutMs?: number;
    };
}
/** A simulated service called by application code, rather than scheduled as a DAG node. */
export interface DependencyEndpoint {
    id: string;
    serviceId: string;
    operationId: string;
    instanceId: string;
    path: string;
    port: number;
    env: string;
    responseMode?: 'body' | 'http';
}
export type Assertion = {
    nodeId: string;
    httpStatus: number;
} | {
    nodeId: string;
    path: string;
    equals: Json;
} | {
    nodeId: string;
    status: 'executed' | 'skipped';
};
export interface TestCase {
    id: string;
    name: string;
    input: Json;
    initialState?: Record<string, Json>;
    scenarios?: Record<string, string>;
    modes?: Record<string, 'real' | 'simulate'>;
    assertions: Assertion[];
    terminalNodes?: string[];
}
export interface Workflow {
    id: string;
    revision: number;
    name: string;
    services: ServiceDefinition[];
    nodes: WorkflowNode[];
    dependencies?: DependencyEndpoint[];
    tests: TestCase[];
}
export interface NodeResult {
    httpStatus?: number;
    nodeId: string;
    status: 'running' | 'passed' | 'failed' | 'skipped';
    input?: Json;
    output?: Json;
    error?: string;
    startedAt?: string;
    finishedAt?: string;
    source: 'real' | 'simulate';
}
export interface Run {
    /** Server-owned evidence for native calls received by the local dependency bridge. */
    dependencyCalls?: DependencyCall[];
    /** Runner-reported diagnostics; never replace server-owned simulation evidence. */
    runnerErrors?: { nodeId?: string; message: string }[];
    pricing?: {
        invocationCredits: number;
        maxRunCredits: number;
        model: string;
    };
    creditsUsed?: number;
    id: string;
    workflow: Workflow;
    testCase: TestCase;
    location: 'browser' | 'local';
    status: 'running' | 'passed' | 'failed' | 'cancelled' | 'interrupted';
    nodes: Record<string, NodeResult>;
    createdAt: string;
    updatedAt: string;
}
export interface Invocation {
    id: string;
    status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'indeterminate';
    output?: Json;
    error?: string;
}
export interface DependencyCall extends Invocation {
    dependencyId: string;
    input: Json;
    createdAt: string;
    finishedAt?: string;
}
const dangerous = new Set([
    '__proto__', 'prototype', 'constructor'
]);
const reservedDependencyEnvs = new Set([
    'HOME', 'PATH', 'CODEX_HOME', 'SHELL', 'PWD', 'OLDPWD', 'ENV', 'BASH_ENV', 'ZDOTDIR',
    'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'XENTROPY_API_URL', 'XENTROPY_RUNNER_TOKEN', 'EVE_RUNTIME_URL', 'EVE_RUNTIME_TOKEN'
]);
function pointerParts(pointer: string): string[] {
    if (pointer === '')
        return [];
    if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer))
        throw new Error(`Invalid JSON Pointer: ${pointer}`);
    const parts = pointer.slice(1).split('/').map(p => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    if (parts.some(p => dangerous.has(p)))
        throw new Error('Unsafe JSON Pointer');
    return parts;
}
export function readPointer(value: Json, pointer: string): Json {
    let current = value;
    for (const key of pointerParts(pointer)) {
        if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key))
            throw new Error(`Missing JSON Pointer ${pointer}`);
        current = (current as Record<string, Json>)[key];
    }
    return current;
}
function writePointer(value: Json, pointer: string, replacement: Json): Json {
    const parts = pointerParts(pointer);
    if (!parts.length)
        return structuredClone(replacement);
    let current = value;
    for (const [index, key] of parts.entries()) {
        if (current === null || typeof current !== 'object')
            throw new Error(`Binding target is not an object: ${pointer}`);
        if (Array.isArray(current) && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= current.length))
            throw new Error(`Invalid array binding target: ${pointer}`);
        if (index === parts.length - 1)
            (current as Record<string, Json>)[key] = structuredClone(replacement);
        else {
            if (!Object.hasOwn(current, key))
                (current as Record<string, Json>)[key] = {};
            current = (current as Record<string, Json>)[key];
        }
    }
    return value;
}
export function resolveInput(node: WorkflowNode, input: Json, results: Record<string, NodeResult>): Json {
    let value = structuredClone(node.input);
    for (const binding of node.bindings) {
        const source = binding.source === '$input' ? input : results[binding.source]?.output;
        if (source === undefined)
            throw new Error(`No output for ${binding.source}`);
        value = writePointer(value, binding.target, readPointer(source, binding.path));
    }
    return value;
}
export function jsonEqual(a: Json, b: Json): boolean {
    if (a === b)
        return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
        return false;
    const ak = Object.keys(a), bk = Object.keys(b);
    return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && jsonEqual((a as Record<string, Json>)[k], (b as Record<string, Json>)[k]));
}
const schemaKeywords = new Set([
    'type', 'properties', 'required', 'items', 'enum', 'const', 'additionalProperties', 'description', 'title', '$schema', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'
]);
export function validateSchemaDefinition(schema: unknown, path = '$schema', depth = 0): string[] {
    if (depth > 32)
        return [
            `${path}: schema nesting exceeds 32 levels`
        ];
    if (!schema || typeof schema !== 'object' || Array.isArray(schema))
        return [
            `${path}: schema must be an object`
        ];
    const s = schema as Record<string, unknown>, errors: string[] = [];
    for (const key of Object.keys(s))
        if (!schemaKeywords.has(key))
            errors.push(`${path}: unsupported schema keyword ${key}`);
    if (s.type !== undefined && ![
        'null', 'boolean', 'number', 'integer', 'string', 'array', 'object'
    ].includes(s.type as string))
        errors.push(`${path}: unsupported type`);
    for (const key of [
        'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'
    ])
        if (s[key] !== undefined && (typeof s[key] !== 'number' || !Number.isFinite(s[key]) || (key !== 'minimum' && key !== 'maximum' && (!Number.isInteger(s[key]) || (s[key] as number) < 0))))
            errors.push(`${path}: invalid ${key}`);
    if (s.required !== undefined && (!Array.isArray(s.required) || s.required.some(v => typeof v !== 'string')))
        errors.push(`${path}: required must list property names`);
    if (s.enum !== undefined && (!Array.isArray(s.enum) || !s.enum.length))
        errors.push(`${path}: enum must be nonempty`);
    if (s.properties !== undefined) {
        if (!s.properties || typeof s.properties !== 'object' || Array.isArray(s.properties))
            errors.push(`${path}: properties must be an object`);
        else
            for (const [key, value] of Object.entries(s.properties))
                errors.push(...validateSchemaDefinition(value, `${path}/properties/${key}`, depth + 1));
    }
    if (s.items !== undefined)
        errors.push(...validateSchemaDefinition(s.items, `${path}/items`, depth + 1));
    if (s.additionalProperties !== undefined && typeof s.additionalProperties !== 'boolean')
        errors.push(...validateSchemaDefinition(s.additionalProperties, `${path}/additionalProperties`, depth + 1));
    return errors;
}
/** Deliberately supported JSON Schema subset; unsupported constraints fail validation. */
export function validateSchema(value: Json, schema?: object, path = '$'): string[] {
    if (!schema)
        return [];
    const definitionErrors = validateSchemaDefinition(schema);
    if (definitionErrors.length)
        return definitionErrors;
    const s = schema as Record<string, unknown>;
    const errors: string[] = [];
    const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (s.type && !(s.type === type || (s.type === 'integer' && typeof value === 'number' && Number.isInteger(value))))
        errors.push(`${path}: expected ${String(s.type)}, received ${type}`);
    if (Array.isArray(s.enum) && !s.enum.some(v => jsonEqual(value, v)))
        errors.push(`${path}: value is outside enum`);
    if (Object.hasOwn(s, 'const') && !jsonEqual(value, s.const as Json))
        errors.push(`${path}: value does not match const`);
    if (typeof value === 'number') {
        if (typeof s.minimum === 'number' && value < s.minimum)
            errors.push(`${path}: below minimum`);
        if (typeof s.maximum === 'number' && value > s.maximum)
            errors.push(`${path}: above maximum`);
    }
    if (typeof value === 'string') {
        if (typeof s.minLength === 'number' && value.length < s.minLength)
            errors.push(`${path}: too short`);
        if (typeof s.maxLength === 'number' && value.length > s.maxLength)
            errors.push(`${path}: too long`);
    }
    if (Array.isArray(value)) {
        if (typeof s.minItems === 'number' && value.length < s.minItems)
            errors.push(`${path}: too few items`);
        if (typeof s.maxItems === 'number' && value.length > s.maxItems)
            errors.push(`${path}: too many items`);
        if (s.items && typeof s.items === 'object')
            value.forEach((v, i) => errors.push(...validateSchema(v, s.items as object, `${path}/${i}`)));
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const props = (s.properties ?? {}) as Record<string, object>;
        if (Array.isArray(s.required))
            for (const key of s.required)
                if (typeof key === 'string' && !Object.hasOwn(value, key))
                    errors.push(`${path}: missing ${key}`);
        for (const [key, v] of Object.entries(value)) {
            if (Object.hasOwn(props, key))
                errors.push(...validateSchema(v, props[key], `${path}/${key}`));
            else if (s.additionalProperties === false)
                errors.push(`${path}: unexpected ${key}`);
            else if (s.additionalProperties && typeof s.additionalProperties === 'object')
                errors.push(...validateSchema(v, s.additionalProperties as object, `${path}/${key}`));
        }
    }
    return errors;
}
export function selectedNodes(workflow: Workflow, test: TestCase): Set<string> {
    const selected = new Set<string>();
    function include(id: string) {
        if (selected.has(id))
            return;
        const node = workflow.nodes.find(n => n.id === id);
        if (!node)
            throw new Error(`Unknown node ${id}`);
        selected.add(id);
        node.dependsOn.forEach(include);
    }
    (test.terminalNodes ?? workflow.nodes.map(n => n.id)).forEach(include);
    return selected;
}
function validJson(value: unknown, depth = 0, ancestors = new Set<object>()): boolean {
    if (depth > 64)
        return false;
    if (value === null || typeof value === 'string' || typeof value === 'boolean')
        return true;
    if (typeof value === 'number')
        return Number.isFinite(value);
    if (typeof value !== 'object' || ancestors.has(value))
        return false;
    if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
        return false;
    ancestors.add(value);
    const valid = Object.values(value).every(item => validJson(item, depth + 1, ancestors));
    ancestors.delete(value);
    return valid;
}
export function validateWorkflow(workflow: Workflow): string[] {
    const errors: string[] = [];
    try {
        if (!workflow || typeof workflow.id !== 'string' || !workflow.id || typeof workflow.name !== 'string' || !Number.isInteger(workflow.revision) || workflow.revision < 1 || !Array.isArray(workflow.services) || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.tests))
            return [
                'Invalid workflow structure'
            ];
        if (!workflow.nodes.length || !workflow.services.length || !workflow.tests.length)
            errors.push('Workflow needs at least one service, node and test case');
        if (workflow.nodes.length > 200 || workflow.services.length > 100 || workflow.tests.length > 500)
            errors.push('Workflow exceeds 200 nodes, 100 services or 500 test cases');
        if (workflow.dependencies !== undefined && !Array.isArray(workflow.dependencies))
            return [...errors, 'Invalid dependency endpoints'];
        if ((workflow.dependencies?.length ?? 0) > 100)
            errors.push('Workflow exceeds 100 dependency endpoints');
        const unique = (items: {
            id: string;
        }[], kind: string) => {
            const set = new Set<string>();
            for (const i of items) {
                if (!i || typeof i.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(i.id) || dangerous.has(i.id) || set.has(i.id))
                    errors.push(`Invalid or duplicate ${kind} id`);
                set.add(i.id);
            }
        };
        unique(workflow.services, 'service');
        unique(workflow.nodes, 'node');
        unique(workflow.dependencies ?? [], 'dependency endpoint');
        unique(workflow.tests, 'test');
        for (const service of workflow.services) {
            if (!Number.isInteger(service.revision) || service.revision < 1 || typeof service.instructions !== 'string' || typeof service.name !== 'string' || !Array.isArray(service.files) || !Array.isArray(service.operations) || !validJson(service.initialState))
                errors.push(`Invalid service ${service.id}`);
            unique(service.operations, 'operation');
            for (const operation of service.operations) {
                if (operation.inputSchema !== undefined)
                    errors.push(...validateSchemaDefinition(operation.inputSchema));
                if (operation.outputSchema !== undefined)
                    errors.push(...validateSchemaDefinition(operation.outputSchema));
            }
            for (const f of service.files)
                if (typeof f.path !== 'string' || typeof f.content !== 'string' || (f.encoding && ![
                    'utf8', 'base64'
                ].includes(f.encoding)))
                    errors.push(`Invalid file in ${service.id}`);
        }
        const ids = new Set(workflow.nodes.map(n => n.id));
        const instances = new Map<string, string>();
        for (const node of workflow.nodes) {
            const service = workflow.services.find(s => s.id === node.serviceId);
            if (!service?.operations.some(o => o.id === node.operationId))
                errors.push(`Unknown operation at ${node.id}`);
            if (typeof node.instanceId !== 'string' || !node.instanceId || dangerous.has(node.instanceId) || ![
                'real', 'simulate'
            ].includes(node.mode) || !Array.isArray(node.dependsOn) || !Array.isArray(node.bindings) || !validJson(node.input))
                errors.push(`Invalid node ${node.id}`);
            if (instances.has(node.instanceId) && instances.get(node.instanceId) !== node.serviceId)
                errors.push(`Instance ${node.instanceId} references multiple services`);
            instances.set(node.instanceId, node.serviceId);
            for (const dep of node.dependsOn)
                if (!ids.has(dep) || dep === node.id)
                    errors.push(`Invalid dependency ${dep} at ${node.id}`);
            for (const b of node.bindings) {
                pointerParts(b.path);
                pointerParts(b.target);
                if (b.source !== '$input' && !node.dependsOn.includes(b.source))
                    errors.push(`Binding ${b.source} must be a dependency of ${node.id}`);
            }
            if (node.real) {
                const url = new URL(node.real.url);
                if (![
                    'http:', 'https:'
                ].includes(url.protocol) || url.username || url.password)
                    errors.push(`Invalid real URL at ${node.id}`);
                if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(node.real.method))
                    errors.push(`Invalid HTTP method at ${node.id}`);
                if (node.real.timeoutMs !== undefined && (!Number.isFinite(node.real.timeoutMs) || node.real.timeoutMs <= 0))
                    errors.push(`Invalid timeout at ${node.id}`);
                if (Object.keys(node.real.headers ?? {}).some(k => /^(authorization|proxy-authorization|cookie|x-api-key|api-key)$/i.test(k)))
                    errors.push(`Use secretHeaders for credentials at ${node.id}`);
                for (const ref of Object.values(node.real.secretHeaders ?? {}))
                    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref))
                        errors.push(`Invalid secret environment reference at ${node.id}`);
            }
            if (node.mode === 'real' && !node.real)
                errors.push(`Real node ${node.id} needs HTTP configuration`);
        }
        const dependencyPorts = new Set<number>(), dependencyEnvs = new Set<string>();
        for (const dependency of workflow.dependencies ?? []) {
            const service = workflow.services.find(s => s.id === dependency.serviceId);
            if (!service?.operations.some(operation => operation.id === dependency.operationId))
                errors.push(`Unknown operation at dependency ${dependency.id}`);
            if (typeof dependency.instanceId !== 'string' || !dependency.instanceId || dangerous.has(dependency.instanceId))
                errors.push(`Invalid instance at dependency ${dependency.id}`);
            if (instances.has(dependency.instanceId) && instances.get(dependency.instanceId) !== dependency.serviceId)
                errors.push(`Instance ${dependency.instanceId} references multiple services`);
            instances.set(dependency.instanceId, dependency.serviceId);
            if (typeof dependency.path !== 'string' || !/^\/[A-Za-z0-9_~./-]*$/.test(dependency.path)
                || dependency.path.includes('//') || dependency.path.split('/').some(part => part === '.' || part === '..'))
                errors.push(`Invalid literal POST path at dependency ${dependency.id}`);
            if (!Number.isInteger(dependency.port) || dependency.port < 1024 || dependency.port > 65535 || dependencyPorts.has(dependency.port))
                errors.push(`Invalid or duplicate port at dependency ${dependency.id}`);
            dependencyPorts.add(dependency.port);
            if (typeof dependency.env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(dependency.env) || dependencyEnvs.has(dependency.env)
                || reservedDependencyEnvs.has(dependency.env) || /^(LD_|DYLD_)/.test(dependency.env))
                errors.push(`Invalid or duplicate environment name at dependency ${dependency.id}`);
            dependencyEnvs.add(dependency.env);
            if (dependency.responseMode !== undefined && !['body', 'http'].includes(dependency.responseMode))
                errors.push(`Invalid response mode at dependency ${dependency.id}`);
        }
        const visiting = new Set<string>(), visited = new Set<string>();
        function visit(id: string) {
            if (visiting.has(id)) {
                errors.push('Workflow contains a cycle');
                return;
            }
            if (visited.has(id))
                return;
            visiting.add(id);
            workflow.nodes.find(n => n.id === id)?.dependsOn.forEach(visit);
            visiting.delete(id);
            visited.add(id);
        }
        ids.forEach(visit);
        for (const test of workflow.tests) {
            if (!validJson(test.input) || !Array.isArray(test.assertions) || typeof test.name !== 'string')
                errors.push(`Invalid test ${test.id}`);
            for (const a of test.assertions) {
                if (!ids.has(a.nodeId))
                    errors.push(`Invalid assertion in ${test.id}`);
                if ('path' in a) {
                    if (!validJson(a.equals))
                        errors.push(`Invalid output assertion in ${test.id}`);
                    pointerParts(a.path);
                }
                else if ('httpStatus' in a) {
                    if (!Number.isInteger(a.httpStatus) || a.httpStatus < 100 || a.httpStatus > 599)
                        errors.push(`Invalid HTTP status assertion in ${test.id}`);
                }
                else if (![
                    'executed', 'skipped'
                ].includes(a.status))
                    errors.push(`Invalid status assertion in ${test.id}`);
            }
            for (const [id, mode] of Object.entries(test.modes ?? {})) {
                if (!ids.has(id) || ![
                    'real', 'simulate'
                ].includes(mode))
                    errors.push(`Invalid mode override ${id}`);
                if (mode === 'real' && !workflow.nodes.find(n => n.id === id)?.real)
                    errors.push(`Real override ${id} needs HTTP configuration`);
            }
            for (const id of test.terminalNodes ?? [])
                if (!ids.has(id))
                    errors.push(`Unknown terminal node ${id}`);
            if (test.terminalNodes?.every(id => ids.has(id))) {
                const selected = selectedNodes(workflow, test);
                for (const assertion of test.assertions)
                    if (('path' in assertion || 'httpStatus' in assertion) && !selected.has(assertion.nodeId))
                        errors.push(`Assertion references unselected node ${assertion.nodeId}`);
            }
            if (test.terminalNodes?.length === 0)
                errors.push('Terminal nodes must not be empty');
            for (const value of Object.values(test.initialState ?? {}))
                if (!validJson(value))
                    errors.push(`Invalid initial state in ${test.id}`);
            for (const scenario of Object.values(test.scenarios ?? {}))
                if (typeof scenario !== 'string')
                    errors.push(`Invalid scenario in ${test.id}`);
            for (const id of [
                ...Object.keys(test.initialState ?? {}), ...Object.keys(test.scenarios ?? {})
            ])
                if (!instances.has(id))
                    errors.push(`Unknown service instance ${id}`);
        }
    }
    catch (error) {
        errors.push(error instanceof Error ? error.message : 'Invalid workflow');
    }
    return errors;
}
export function assertWorkflow(value: unknown): asserts value is Workflow {
    const errors = validateWorkflow(value as Workflow);
    if (errors.length)
        throw new Error(errors.join('; '));
}
export function assertionErrors(test: TestCase, results: Record<string, NodeResult>): string[] {
    const errors: string[] = [];
    for (const a of test.assertions) {
        const result = results[a.nodeId];
        if ('path' in a) {
            try {
                if (result?.output === undefined || !jsonEqual(readPointer(result.output, a.path), a.equals))
                    errors.push(`Assertion failed at ${a.path || '/'} for ${a.nodeId}`);
            }
            catch (error) {
                errors.push(error instanceof Error ? error.message : 'Assertion failed');
            }
        }
        else {
            if ('httpStatus' in a) {
                if (result?.httpStatus !== a.httpStatus)
                    errors.push(`Expected HTTP ${a.httpStatus} for ${a.nodeId}`);
                continue;
            }
            const matched = a.status === 'skipped' ? result?.status === 'skipped' : !!result && result.status !== 'skipped';
            if (!matched)
                errors.push(`Expected ${a.nodeId} to be ${a.status}`);
        }
    }
    return errors;
}
