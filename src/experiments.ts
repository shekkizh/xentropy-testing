import type { Workflow, WorkflowStep } from '@xentropy/core';

export interface Experiment {
  id: 'normal' | 'carrier-outage' | 'stock-shortage' | 'inventory-fallback' | 'all-simulated';
  label: string;
  description: string;
  /** Whether the demo inventory service should be running before this experiment. */
  inventoryRunning: boolean;
  workflow: Workflow;
}

/** Build isolated variations of the four-component starter workflow. */
export function createExperiments(starter: Workflow): Experiment[] {
  function copy(name: string): Workflow { return { ...structuredClone(starter), name }; }
  function step(workflow: Workflow, id: string): WorkflowStep {
    const found = workflow.steps.find(item => item.id === id);
    if (!found) throw new Error(`Starter checkout workflow is missing ${id}`);
    return found;
  }
  function stopAfterShipping(workflow: Workflow) {
    workflow.steps = workflow.steps.slice(0, workflow.steps.indexOf(step(workflow, 'shipping')) + 1);
  }

  const normal = copy('Checkout quote: real inventory + Codex pricing, shipping, checkout');
  const outage = copy('Carrier outage: assert shipping 503, no checkout quote');
  step(outage, 'shipping').scenario = 'carrier_outage';
  step(outage, 'shipping').expect = { status: 503, source: 'codex', body: { error: 'shipping_unavailable' } };
  stopAfterShipping(outage);

  const shortage = copy('Stock shortage: assert shipping 409, no checkout quote');
  for (const id of ['inventory', 'pricing', 'shipping']) step(shortage, id).input.quantity = 20;
  step(shortage, 'inventory').expect.body = { sku: 'WIDGET-1', available: 12, fulfillable: false };
  step(shortage, 'pricing').expect.body = { sku: 'WIDGET-1', subtotalCents: 50000, currency: 'USD' };
  step(shortage, 'shipping').expect = { status: 409, source: 'codex', body: { error: 'insufficient_inventory' } };
  stopAfterShipping(shortage);

  const fallback = copy('Inventory offline: Codex fallback completes checkout quote');
  step(fallback, 'inventory').mode = 'auto';
  step(fallback, 'inventory').expect.source = 'codex';

  const simulated = copy('All dependencies simulated: checkout quote without real services');
  for (const item of simulated.steps) { item.mode = 'simulate'; item.expect.source = 'codex'; }

  return [
    { id: 'normal', label: 'Complete checkout quote', inventoryRunning: true,
      description: 'Real inventory feeds Codex pricing and shipping; checkout combines all three results into a $57.00 quote.', workflow: normal },
    { id: 'carrier-outage', label: 'Carrier outage', inventoryRunning: true,
      description: 'Inject an unavailable carrier and assert shipping returns 503. This experiment ends at that expected error; checkout is not invoked.', workflow: outage },
    { id: 'stock-shortage', label: 'Insufficient stock', inventoryRunning: true,
      description: 'Request 20 units against 12 in stock and assert shipping returns 409. This experiment ends before checkout.', workflow: shortage },
    { id: 'inventory-fallback', label: 'Inventory offline → Codex', inventoryRunning: false,
      description: 'Stop the real inventory service, then use auto mode to complete the same quote through Codex. The trace must identify the fallback.', workflow: fallback },
    { id: 'all-simulated', label: 'All components simulated', inventoryRunning: false,
      description: 'Run all four components through Codex with the real inventory service stopped. The final quote still totals $57.00.', workflow: simulated }
  ];
}
