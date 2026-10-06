import type { FastifyInstance } from 'fastify';
import type { ServiceWorkspaceManager, LocalWorkspaceSpec, WorkspaceAgent } from './service-workspaces.js';

// These endpoints carry workspace metadata and local path references only. Service traffic goes
// directly to the processes' native interfaces, never through JSON invocation.
export function serviceRoutes(app: FastifyInstance, manager: ServiceWorkspaceManager, agent: (model?: string) => Promise<WorkspaceAgent>) {
  const route = '/api/service-workspaces';
  app.addHook('preHandler', async request => {
    if (request.routeOptions.url?.startsWith(`${route}/:`)) await manager.exportLocal((request.params as {id: string}).id);
  });
  app.get(route, async () => (await manager.list()).filter(record => record.local));
  app.post<{ Body: LocalWorkspaceSpec }>(route, { bodyLimit: 16 * 1024 * 1024 }, async ({ body }, reply) => reply.code(201).send(await manager.createLocal(body)));
  app.get<{ Params: { id: string } }>(`${route}/:id`, async ({ params }) => manager.get(params.id));
  app.get<{ Params: { id: string } }>(`${route}/:id/export`, async ({ params }) => manager.exportLocal(params.id));
  app.post<{ Params: { id: string }; Body: { model?: string } }>(`${route}/:id/prepare`, async ({ params, body }, reply) => {
    await manager.get(params.id);
    const model = body?.model;
    if (model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 200)) throw new Error('Choose a valid model ID.');
    return reply.code(202).send(await manager.prepare(params.id, await agent(model)));
  });
  app.post<{ Params: { id: string } }>(`${route}/:id/run`, async ({ params }, reply) => reply.code(202).send(await manager.start(params.id)));
  app.post<{ Params: { id: string } }>(`${route}/:id/cancel`, async ({ params }) => manager.cancel(params.id));
}
