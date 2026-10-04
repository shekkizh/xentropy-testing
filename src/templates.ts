import { readFile } from 'node:fs/promises';
import { loadComponent } from '@xentropy/core';
import type { Workflow } from '@xentropy/core';
export async function templateLibrary() {
  const catalog = JSON.parse(await readFile(new URL('../templates/catalog.json', import.meta.url), 'utf8')) as { id: string; title: string; category: string; exampleInput: Record<string, unknown>; source: string; integration: string }[];
  const components = await Promise.all([...['inventory', 'pricing', 'shipping', 'checkout'].map(id => `examples/${id}`), ...catalog.map(c => `templates/${c.id}`)].map(async path => {
    const loaded = await loadComponent(new URL(`../${path}/component.json`, import.meta.url).pathname);
    return { definition: loaded.definition, documents: Object.fromEntries(loaded.documents.map(d => [d.path, d.text])) };
  }));
  const checkout = JSON.parse(await readFile(new URL('../workflows/checkout.json', import.meta.url), 'utf8')) as Workflow;
  for (const step of checkout.steps) { step.mode = 'simulate'; delete step.expect.source; }
  checkout.name = 'Checkout quote · fully simulated';
  const documentPipeline = JSON.parse(await readFile(new URL('../workflows/document-pipeline.json', import.meta.url), 'utf8')) as Workflow;
  for (const step of documentPipeline.steps) delete step.expect.source;
  return { components, workflow: checkout, catalog, workflows: [{ id: 'checkout', title: 'Checkout quote', workflow: checkout }, { id: 'document-pipeline', title: 'Document pipeline', workflow: documentPipeline }] };
}
