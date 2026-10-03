import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { inventoryService } from '../examples/inventory/service.js';
import { loadComponent } from './component.js';
import { CodexSimulator } from './codex.js';
import { ComponentRuntime } from './runtime.js';
import { buildServer } from './server.js';
import { runWorkflow, WorkflowFailure, type Workflow } from './workflow.js';
import type { FastifyInstance } from 'fastify';
const servers: FastifyInstance[] = [];
const results: unknown[] = [];
const report: Record<string, unknown> = { mode: 'live-codex', passed: false, results };
try {
  const real = await inventoryService(); servers.push(real);
  const realAddress = await real.listen({ host: '127.0.0.1', port: 0 });
  const inventory = await loadComponent('examples/inventory/component.json', {
    real: { url: `${realAddress}/inventory/check`, timeoutMs: 2000, fallbackStatuses: [503], safeToFallback: true }
  });
  const simulator = new CodexSimulator();
  const inventoryApi = buildServer(new ComponentRuntime(inventory, simulator)); servers.push(inventoryApi);
  const shippingApi = buildServer(new ComponentRuntime(await loadComponent('examples/shipping/component.json'), simulator)); servers.push(shippingApi);
  const endpoints = {
    inventory: await inventoryApi.listen({ host: '127.0.0.1', port: 0 }),
    shipping: await shippingApi.listen({ host: '127.0.0.1', port: 0 })
  };
  const workflow: Workflow = JSON.parse(await readFile('workflows/checkout.json', 'utf8'));
  results.push(await runWorkflow(workflow, endpoints));
  const failure = structuredClone(workflow);
  failure.name = 'Real inventory → shipping failure';
  failure.steps[1].scenario = 'carrier_outage';
  failure.steps[1].expect = { status: 503, source: 'codex', body: { error: 'shipping_unavailable' } };
  results.push(await runWorkflow(failure, endpoints));
  const unavailable = structuredClone(workflow);
  unavailable.name = 'Real inventory rejects fulfillment → shipping conflict';
  unavailable.steps[0].input.quantity = 20;
  unavailable.steps[0].expect.body = { sku: 'WIDGET-1', available: 12, fulfillable: false };
  unavailable.steps[1].input.quantity = 20;
  unavailable.steps[1].expect = { status: 409, source: 'codex', body: { error: 'insufficient_inventory' } };
  results.push(await runWorkflow(unavailable, endpoints));
  // Replace the stopped real service with Codex using the same inventory spec.
  await real.close();
  const fallback = structuredClone(workflow);
  fallback.name = 'Stopped real inventory → Codex fallback → Codex shipping';
  fallback.steps[0].mode = 'auto';
  fallback.steps[0].expect.source = 'codex';
  const fallbackResult = await runWorkflow(fallback, endpoints);
  if (fallbackResult.steps.inventory.trace.fallbackReason !== 'upstream_unreachable') throw new Error('Expected connection-failure fallback');
  results.push(fallbackResult);
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : 'Unknown failure';
  if (error instanceof WorkflowFailure) report.failedWorkflow = error.details;
  process.exitCode = 1;
} finally {
  await Promise.all(servers.map(server => server.close()));
  await mkdir('artifacts', { recursive: true });
  await writeFile('artifacts/e2e.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
