import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { inventoryService } from '../examples/inventory/service.js';
import { loadComponent, type ComponentDefinition } from '@xentropy/core';
import { CodexSimulator } from '@xentropy/core';
import { ComponentRuntime } from '@xentropy/core';
import { buildServer } from './server.js';
import { createExperiments } from './experiments.js';
import { runWorkflow, WorkflowFailure, type Workflow, type StepResult } from '@xentropy/core';
import type { FastifyInstance } from 'fastify';

const servers: FastifyInstance[] = [];
const results: unknown[] = [];
const components: Record<string, { definition: ComponentDefinition; documents: { path: string; text: string }[]; revision: string }> = {};
const report: Record<string, unknown> = {
  schemaVersion: 2, mode: 'live-codex', startedAt: new Date().toISOString(), passed: false, components, results
};

/** Include the actual dependency-bound inputs beside the HTTP responses for replay. */
function resolvedInputs(workflow: Workflow, steps: Record<string, StepResult>) {
  return Object.fromEntries(workflow.steps.map(step => {
    const input = structuredClone(step.input);
    for (const [field, binding] of Object.entries(step.bindings ?? {})) {
      Object.defineProperty(input, field, { value: steps[binding.step].body[binding.field], enumerable: true });
    }
    return [step.id, input];
  }));
}

try {
  // This upstream is ordinary software with an HTTP endpoint, not a model fixture.
  const real = await inventoryService(); servers.push(real);
  const realAddress = await real.listen({ host: '127.0.0.1', port: 0 });
  const simulator = new CodexSimulator();
  const endpoints: Record<string, string> = {};
  for (const id of ['inventory', 'pricing', 'shipping', 'checkout']) {
    const component = await loadComponent(`examples/${id}/component.json`, id === 'inventory' ? {
      real: { url: `${realAddress}/inventory/check`, timeoutMs: 2000, fallbackStatuses: [503], safeToFallback: true }
    } : {});
    // Capture the same loaded values used by every invocation, before execution.
    // Later edits on disk must never change the context attached to these results.
    components[id] = structuredClone({ definition: component.definition, documents: component.documents, revision: component.revision });
    const api = buildServer(new ComponentRuntime(component, simulator), id === 'inventory' ? 'real' : 'simulate');
    servers.push(api);
    endpoints[id] = await api.listen({ host: '127.0.0.1', port: 0 });
  }

  // Verify the drop-in native API returns ordinary status/body plus trace headers.
  const native = await fetch(new URL('/inventory/check', endpoints.inventory), {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sku: 'WIDGET-1', quantity: 2 }), signal: AbortSignal.timeout(5000)
  });
  const nativeBody = await native.json();
  assert.equal(native.status, 200);
  assert.equal(native.headers.get('x-component-source'), 'real');
  assert.equal(native.headers.get('x-component-revision'), components.inventory.revision);
  assert.ok(native.headers.get('x-component-request-id'));
  assert.deepEqual(nativeBody, { sku: 'WIDGET-1', available: 12, fulfillable: true });
  report.nativeApi = {
    method: 'POST', path: '/inventory/check', status: native.status, body: nativeBody,
    trace: { source: native.headers.get('x-component-source'), revision: native.headers.get('x-component-revision'), requestId: native.headers.get('x-component-request-id') }
  };

  const starter: Workflow = JSON.parse(await readFile('workflows/checkout.json', 'utf8'));
  let inventoryRunning = true;
  for (const experiment of createExperiments(starter)) {
    if (!experiment.inventoryRunning && inventoryRunning) {
      await real.close(); inventoryRunning = false;
    }
    report.activeExperiment = { id: experiment.id, workflow: experiment.workflow };
    console.error(`Running live experiment: ${experiment.label}`);
    const result = await runWorkflow(experiment.workflow, endpoints);
    for (const step of experiment.workflow.steps) assert.equal(result.steps[step.id].trace.revision, components[step.component].revision);
    if (experiment.id === 'inventory-fallback') {
      assert.equal(result.steps.inventory.trace.fallbackReason, 'upstream_unreachable');
    }
    if (experiment.id === 'all-simulated') {
      for (const step of Object.values(result.steps)) {
        assert.equal(step.trace.source, 'codex');
        assert.equal(step.trace.fallbackReason, undefined);
      }
    }
    results.push({ id: experiment.id, label: experiment.label, description: experiment.description, workflow: experiment.workflow,
      inputs: resolvedInputs(experiment.workflow, result.steps), ...result });
  }
  delete report.activeExperiment;
  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? error.message : 'Unknown failure';
  if (error instanceof WorkflowFailure) report.failedWorkflow = error.details;
  process.exitCode = 1;
} finally {
  await Promise.all(servers.map(server => server.close()));
  report.generatedAt = new Date().toISOString();
  await mkdir('artifacts', { recursive: true });
  await writeFile('artifacts/e2e.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}
