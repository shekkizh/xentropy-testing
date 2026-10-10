import { exampleWorkflow } from './example.js';
import { validateWorkflow, type Workflow, type Json } from './model.js';

export interface GalleryEntry {
  id: string;
  category: string;
  summary: string;
  learn: string;
  workflow: Workflow;
}
const checkout = structuredClone(exampleWorkflow);
checkout.tests.push({ id: 'out-of-stock', name: 'Insufficient inventory', input: { order: { sku: 'blue-widget', quantity: 11 }, country: 'US' }, assertions: [
  { nodeId: 'reserve', path: '/reserved', equals: false }, { nodeId: 'checkout', path: '/accepted', equals: false }, { nodeId: 'checkout', path: '/total', equals: 0 },
] });
const inventory = structuredClone(exampleWorkflow.services[0]);
const shipping = structuredClone(exampleWorkflow.services[1]);
export const gallery: GalleryEntry[] = [
  { id: 'order-fulfillment', category: 'Commerce', summary: 'Reserve stock and quote shipping in parallel, then combine their actual outputs at checkout.', learn: 'Parallel branches, joins, nested input bindings, and success and rejection cases.', workflow: checkout },
  { id: 'inventory-session', category: 'Stateful services', summary: 'Make two reservations against one inventory instance and test what happens when stock runs out.', learn: 'Shared state within a run, ordered calls, and fresh inventory for each test case.', workflow: {
    id: 'inventory-session', revision: 1, name: 'Inventory across a session', services: [inventory], nodes: [
      { id: 'first-reservation', serviceId: 'inventory', operationId: 'reserve', instanceId: 'shared-stock', mode: 'simulate', dependsOn: [], input: {}, bindings: [{ target: '', source: '$input', path: '/first' }] },
      { id: 'second-reservation', serviceId: 'inventory', operationId: 'reserve', instanceId: 'shared-stock', mode: 'simulate', dependsOn: ['first-reservation'], input: {}, bindings: [{ target: '', source: '$input', path: '/second' }] },
    ], tests: [
      { id: 'depletion', name: 'Second reservation exceeds remaining stock', input: { first: { sku: 'blue-widget', quantity: 8 }, second: { sku: 'blue-widget', quantity: 3 } }, assertions: [{ nodeId: 'first-reservation', path: '/reserved', equals: true }, { nodeId: 'second-reservation', path: '/reserved', equals: false }] },
      { id: 'exact-stock', name: 'Both reservations fit', input: { first: { sku: 'blue-widget', quantity: 8 }, second: { sku: 'blue-widget', quantity: 2 } }, assertions: [{ nodeId: 'first-reservation', path: '/reserved', equals: true }, { nodeId: 'second-reservation', path: '/reserved', equals: true }] },
    ],
  } },
  { id: 'shipping-quotes', category: 'API testing', summary: 'Test domestic and international shipping with a small, reusable service agent.', learn: 'Service instructions, request inputs, and assertions for multiple cases. Switch the node to a real JSON API when your implementation is ready.', workflow: {
    id: 'shipping-quotes', revision: 1, name: 'Domestic and international shipping', services: [shipping], nodes: [structuredClone(exampleWorkflow.nodes[1])], tests: [
      { id: 'domestic', name: 'Domestic quote', input: { country: 'US' }, assertions: [{ nodeId: 'quote', path: '/cost', equals: 5 }, { nodeId: 'quote', path: '/currency', equals: 'USD' }] },
      { id: 'international', name: 'International quote', input: { country: 'CA' }, assertions: [{ nodeId: 'quote', path: '/cost', equals: 15 }, { nodeId: 'quote', path: '/currency', equals: 'USD' }] },
    ],
  } },
];
export const recordings = [
  { id: 'order-fulfillment', name: 'Recover an order after a worker crash', summary: 'A generated RESP2 dependency, duplicate deliveries, durable acknowledgements, and inventory recovery.', result: '24 assertions passed', date: '2026-10-08', model: 'zai/glm-5.3-flash' },
  { id: 'astronomy-checkout', name: 'Replace a payment dependency', summary: 'A generated gRPC payment service tested through checkout, invalid cards, timeouts, and carrier failures.', result: '66 candidate assertions passed', date: '2026-10-08', model: 'zai/glm-5.3-flash' },
];
export const traceViewerUrl = 'https://shekkizh.com/tools/agent-trace';
export function forkWorkflow(entryId: string, id = `workflow_${crypto.randomUUID()}`): Workflow {
  const entry = gallery.find(item => item.id === entryId);
  if (!entry) throw new Error('Gallery workflow not found.');
  return { ...structuredClone(entry.workflow), id, revision: 1, name: `${entry.workflow.name} (fork)` };
}
const sampleInputs: Record<string, Json> = { inventory: { sku: 'blue-widget', quantity: 2 }, shipping: { country: 'US' }, checkout: { reservation: true, quantity: 2, shippingCost: 5 } };
/** Copy all service context and add an independent node; never import foreign bindings or assertions. */
export function addGalleryComponent(workflow: Workflow, entryId: string, serviceId: string, suffix = crypto.randomUUID()): Workflow {
  const entry = gallery.find(item => item.id === entryId);
  if (!entry) throw new Error('Gallery workflow not found.');
  return addWorkflowComponent(workflow, entry.workflow, serviceId, suffix, sampleInputs[serviceId]);
}
export function addWorkflowComponent(workflow: Workflow, source: Workflow, serviceId: string, suffix = crypto.randomUUID(), sampleInput?: Json): Workflow {
  const service = source.services.find(item => item.id === serviceId);
  if (!service || !service.operations.length) throw new Error('Component not found or has no operations.');
  const sourceNode = source.nodes.find(item => item.serviceId === serviceId && item.mode === 'simulate');
  const serviceCopy = { ...structuredClone(service), id: `${service.id}_${suffix}`, revision: 1 };
  const next = structuredClone(workflow);
  next.services.push(serviceCopy);
  next.nodes.push({ id: `node_${suffix}`, serviceId: serviceCopy.id, operationId: sourceNode?.operationId || service.operations[0].id, instanceId: `instance_${suffix}`, mode: 'simulate', dependsOn: [], bindings: [], input: structuredClone(sampleInput ?? sourceNode?.input ?? {}) });
  const errors = validateWorkflow(next);
  if (errors.length) throw new Error(errors.join('\n'));
  return next;
}
