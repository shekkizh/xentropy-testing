import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadComponent, loadWorkspace, CodexSimulator } from '@xentropy/core';
import { templateLibrary } from '../src/templates.js';

test('platform templates and browser exports use the external core package', async () => {
  const library = await templateLibrary();
  const workspace = loadWorkspace({format: 'xentropy-workspace', version: 1, components: library.components, workflow: library.workflows[1].workflow});
  assert.equal(workspace.components.size, 9);
  assert.equal(workspace.bundle.workflow.steps.length, 4);
  const inventory = await loadComponent(new URL('../examples/inventory/component.json', import.meta.url).pathname);
  assert.equal(inventory.definition.id, 'inventory');
  assert.equal(typeof CodexSimulator, 'function');
  const manifest = JSON.parse(await readFile(new URL('../node_modules/@xentropy/core/package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.license, 'Apache-2.0');
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@openai/codex', '@openai/codex-sdk', 'ajv']);
});
