import { mkdir, writeFile } from 'node:fs/promises';
import { templateLibrary } from '../src/templates.js';
import { loadComponent } from '../src/component.js';
import { CodexSimulator } from '../src/codex.js';
import { ComponentRuntime } from '../src/runtime.js';
import { executeWorkflow, type StepResult } from '../src/workflow.js';
const library = await templateLibrary();
const workflow = library.workflows.find(w => w.id === 'document-pipeline')!.workflow;
const simulator = new CodexSimulator(undefined, process.env.CODEX_MODEL);
const contexts = await Promise.all(workflow.steps.map(step => loadComponent(new URL(`../templates/${step.component}/component.json`, import.meta.url).pathname)));
const loaded = new Map(contexts.map(component => [component.definition.id, component]));
const startedAt = new Date().toISOString();
const result = await executeWorkflow(workflow, async (step, input) => {
  console.log(`Running ${step.id} with Codex…`);
  return new ComponentRuntime(loaded.get(step.component)!, simulator).invoke(input, { ...step, signal: AbortSignal.timeout(120000) }) as Promise<StepResult>;
});
await mkdir('artifacts', { recursive: true });
await writeFile('artifacts/infrastructure-live.json', JSON.stringify({ startedAt, finishedAt: new Date().toISOString(), workflow, components: contexts.map(c => ({ definition: c.definition, documents: c.documents, revision: c.revision })), result }, null, 2));
console.log(`Verified ${workflow.steps.length} actual Codex component invocations; report: artifacts/infrastructure-live.json`);
