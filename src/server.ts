import Fastify from 'fastify';
import { ComponentRuntime, InvocationError, type Mode } from '@xentropy/core';
export function buildServer(runtime: ComponentRuntime, nativeMode: Mode = 'simulate') {
  const app = Fastify({ bodyLimit: 1024 * 1024 });
  app.get('/health', async () => ({ status: 'ok' }));
  app.get('/component', async () => ({ ...runtime.component.definition, revision: runtime.component.revision }));
  // Generic invocation endpoint is directly usable by workflow engines and coding agents.
  app.post<{ Body: { input: unknown; mode?: 'simulate' | 'real' | 'auto'; scenario?: string } }>('/invoke', {
    schema: { body: { type: 'object', required: ['input'], additionalProperties: false, properties: {
      input: {}, mode: { type: 'string', enum: ['simulate', 'real', 'auto'] }, scenario: { type: 'string' }
    } } }
  }, async (request) => runtime.invoke(request.body.input, request.body));
  // Native-shaped endpoint returns the component's status and body, without a wrapper.
  app.post(runtime.component.definition.operation.path, async (request, reply) => {
    const result = await runtime.invoke(request.body, { mode: nativeMode });
    reply.header('x-component-source', result.trace.source);
    reply.header('x-component-revision', result.trace.revision);
    reply.header('x-component-request-id', result.trace.requestId);
    return reply.code(result.status).send(result.body);
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof InvocationError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    if (error && typeof error === 'object' && 'validation' in error) return reply.code(400).send({ error: { code: 'invalid_request', message: 'Invalid invocation envelope' } });
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Component invocation failed' } });
  });
  return app;
}
