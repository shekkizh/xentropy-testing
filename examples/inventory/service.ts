import Fastify from 'fastify';
import { readFile } from 'node:fs/promises';
// Actual deterministic software implementation: no agent or simulation runtime.
export async function inventoryService() {
  const stock: Record<string, number> = JSON.parse(await readFile(new URL('./stock.json', import.meta.url), 'utf8'));
  const app = Fastify();
  app.post<{ Body: { sku: string; quantity: number } }>('/inventory/check', {
    schema: { body: { type: 'object', additionalProperties: false, required: ['sku', 'quantity'],
      properties: { sku: { type: 'string', minLength: 1 }, quantity: { type: 'integer', minimum: 1 } } } }
  }, async ({ body }, reply) => {
    if (!Object.hasOwn(stock, body.sku)) return reply.code(404).send({ error: 'unknown_sku' });
    return { sku: body.sku, available: stock[body.sku], fulfillable: stock[body.sku] >= body.quantity };
  });
  return app;
}
