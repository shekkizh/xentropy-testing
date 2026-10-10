import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gallery, forkWorkflow, addGalleryComponent, addWorkflowComponent, recordings } from '../src/graph/gallery.js';
import { validateWorkflow, resolveInput } from '../src/graph/model.js';
import { createPlatform } from '../src/platform/server.js';

test('gallery templates validate and workflow forks isolate definitions and identity', () => {
  for (const entry of gallery) {
    assert.deepEqual(validateWorkflow(entry.workflow), []);
    const one = forkWorkflow(entry.id), two = forkWorkflow(entry.id);
    assert.notEqual(one.id, two.id);
    assert.notEqual(one.id, entry.workflow.id);
    assert.equal(one.revision, 1);
    one.services[0].instructions = 'Edited';
    assert.notEqual(two.services[0].instructions, 'Edited');
    assert.notEqual(entry.workflow.services[0].instructions, 'Edited');
  }
  assert.throws(() => forkWorkflow('missing'));
});
test('component reuse preserves the destination and isolates service, node and state identities', () => {
  const original = forkWorkflow('inventory-session');
  const snapshot = structuredClone(original);
  const first = addGalleryComponent(original, 'order-fulfillment', 'inventory');
  const second = addGalleryComponent(first, 'order-fulfillment', 'inventory');
  assert.deepEqual(original, snapshot);
  assert.deepEqual(second.tests, original.tests);
  assert.deepEqual(second.nodes.slice(0, original.nodes.length), original.nodes);
  assert.equal(second.id, original.id);
  assert.equal(new Set(second.services.map(s => s.id)).size, second.services.length);
  assert.notEqual(first.nodes.at(-1)!.instanceId, second.nodes.at(-1)!.instanceId);
  assert.deepEqual(second.nodes.at(-1)!.bindings, []);
  assert.deepEqual(second.nodes.at(-1)!.dependsOn, []);
  assert.deepEqual(validateWorkflow(second), []);
  second.services.at(-1)!.initialState = {};
  assert.notDeepEqual(second.services.at(-1)!.initialState, first.services.at(-1)!.initialState);
});
test('saved component copies retain files and operations without real credentials or foreign bindings', () => {
  const source = forkWorkflow('order-fulfillment');
  source.services[0].files.push({ path: 'context.md', content: 'Service context' });
  source.nodes[0].mode = 'real';
  source.nodes[0].real = { url: 'https://example.test', method: 'POST', secretHeaders: { Authorization: 'PRIVATE_TOKEN' } };
  const next = addWorkflowComponent(forkWorkflow('shipping-quotes'), source, 'inventory');
  assert.deepEqual(next.services.at(-1)!.files, source.services[0].files);
  assert.equal(next.nodes.at(-1)!.mode, 'simulate');
  assert.equal(next.nodes.at(-1)!.real, undefined);
  assert.deepEqual(validateWorkflow(next), []);
});
test('inventory session binds two requests to one instance and tests start with separate state', () => {
  const workflow = forkWorkflow('inventory-session');
  assert.equal(workflow.nodes[0].instanceId, workflow.nodes[1].instanceId);
  assert.deepEqual(workflow.nodes[1].dependsOn, [workflow.nodes[0].id]);
  assert.deepEqual(resolveInput(workflow.nodes[1], workflow.tests[0].input, {}), { sku: 'blue-widget', quantity: 3 });
});
test('public gallery routes serve only the selected existing evidence without changing their contents', async () => {
  const app = await createPlatform({ port: 4317, environment: { NODE_ENV: 'test' } });
  const headers = { host: '127.0.0.1:4317' };
  try {
    for (const route of ['/gallery', '/gallery/', '/gallery/index.html']) assert.equal((await app.inject({ url: route, headers })).statusCode, 200);
    for (const recording of recordings) {
      for (const file of ['viewer.jsonl', 'report.json']) {
        const response = await app.inject({ url: `/gallery-evidence/${recording.id}/${file}`, headers });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body, await readFile(`docs/evidence/workflow-demos/${recording.id}/${file}`, 'utf8'));
      }
    }
    assert.equal((await app.inject({ url: '/gallery-evidence/order-fulfillment/prepared.workspace.json', headers })).statusCode, 404);
  } finally { await app.close(); }
});
