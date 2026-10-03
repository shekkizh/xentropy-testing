import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { ComponentDefinition } from '../src/component.js';
import { validateWorkflow, type Workflow, type StepResult } from '../src/workflow.js';

interface ComponentSnapshot { definition: ComponentDefinition; documents: { path: string; text: string }[]; revision: string }
interface RecordedRun { id: string; label: string; passed: boolean; name: string; description: string; workflow: Workflow; inputs: Record<string, unknown>; steps: Record<string, StepResult> }

const report = JSON.parse(await readFile('artifacts/e2e.json', 'utf8'));
if (report.mode !== 'live-codex' || report.passed !== true) throw new Error('Only a fully passed live-Codex suite can be published as evidence.');
if (report.schemaVersion !== 2 || !report.components) throw new Error('Live report has no execution-time component snapshots. Rerun npm run test:live before exporting evidence.');
const experimentIds = ['normal', 'carrier-outage', 'stock-shortage', 'inventory-fallback', 'all-simulated'];
if (!Array.isArray(report.results) || report.results.length !== experimentIds.length || experimentIds.some(id => !report.results.some((r: RecordedRun) => r.id === id))) throw new Error('Missing live experiment evidence.');
const snapshots = report.components as Record<string, ComponentSnapshot>;
const components = Object.fromEntries(['inventory', 'pricing', 'shipping', 'checkout'].map(id => {
  const snapshot = snapshots[id];
  if (!snapshot || snapshot.definition?.id !== id || !Array.isArray(snapshot.documents)) throw new Error(`Missing execution-time snapshot for ${id}.`);
  const { definition, documents, revision } = snapshot;
  const actualRevision = createHash('sha256').update(JSON.stringify({ definition, documents })).digest('hex');
  if (revision !== actualRevision) throw new Error(`Component snapshot revision does not match its recorded context: ${id}.`);
  const { real, ...publicDefinition } = definition;
  return [id, { definition: publicDefinition, documents, revision, runtimeRoutingRedacted: Boolean(real) }];
}));
const runs = report.results.map((run: RecordedRun) => {
  if (!run.passed || typeof run.label !== 'string') throw new Error(`Experiment ${run.id} did not pass or is missing its recorded label.`);
  validateWorkflow(run.workflow);
  if (!run.steps || Object.keys(run.steps).length !== run.workflow.steps.length) throw new Error(`Experiment ${run.id} has incomplete step evidence.`);
  // Publish only synthetic example data and trace provenance; omit local thread/request identifiers.
  const steps = Object.fromEntries(run.workflow.steps.map(({ id, component }) => {
    const step = run.steps[id];
    if (!step || !Object.hasOwn(run.inputs ?? {}, id)) throw new Error(`Experiment ${run.id} is missing the response or resolved input for ${id}.`);
    const trace = step.trace;
    const snapshot = snapshots[component];
    if (!snapshot || trace.component !== component || trace.revision !== snapshot.revision) throw new Error(`Trace revision does not match its execution-time component snapshot: ${run.id}/${id}.`);
    const execution = trace.execution as { model?: string; usage?: unknown } | undefined;
    return [id, { status: step.status, body: step.body, trace: {
      component: trace.component, version: trace.version, revision: trace.revision,
      source: trace.source, durationMs: trace.durationMs,
      ...(trace.fallbackReason ? { fallbackReason: trace.fallbackReason } : {}),
      ...(execution ? { execution: { model: execution.model, usage: execution.usage } } : {})
    } }];
  }));
  return { id: run.id, label: run.label, passed: run.passed, name: run.name, description: run.description, workflow: run.workflow, inputs: run.inputs, steps };
});
await writeFile('showcase/evidence.json', JSON.stringify({
  verified: true, provenance: 'Recorded from npm run test:live using actual HTTP services and Codex SDK inference. Expected-output assertions were evaluated outside model prompts.',
  revisionNote: 'Each revision identifies the exact component definition and context loaded for execution, including runtime routing. Public component snapshots retain that revision and the original context, but omit real-service routing configuration and its ephemeral local address.',
  generatedAt: report.generatedAt, startedAt: report.startedAt, components, runs
}, null, 2) + '\n');
console.log(`Exported ${runs.length} verified live workflows to showcase/evidence.json.`);
