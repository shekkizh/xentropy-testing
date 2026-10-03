import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const report = JSON.parse(await readFile('artifacts/infrastructure-live.json', 'utf8'));
if (!report.result?.passed || report.workflow.steps.length !== 4) throw new Error('A passed four-component live infrastructure report is required.');
const evidence = JSON.parse(await readFile('showcase/evidence.json', 'utf8'));
const components = Object.fromEntries(report.components.map((component: any) => {
  const revision = createHash('sha256').update(JSON.stringify({ definition: component.definition, documents: component.documents })).digest('hex');
  if (revision !== component.revision || component.definition.real) throw new Error('Invalid infrastructure context snapshot.');
  return [component.definition.id, component];
}));
const inputs: Record<string, unknown> = {};
const steps: Record<string, unknown> = {};
for (const step of report.workflow.steps) {
  const result = report.result.steps[step.id];
  const component = components[step.component] as any;
  if (result.trace.source !== 'codex' || result.trace.revision !== component.revision) throw new Error('Expected verified Codex output at the snapshot revision.');
  const input = structuredClone(step.input);
  for (const [key, binding] of Object.entries(step.bindings ?? {}) as [string, { step: string; field: string }][]) input[key] = report.result.steps[binding.step].body[binding.field];
  inputs[step.id] = input;
  const { requestId: _requestId, execution, ...trace } = result.trace;
  steps[step.id] = { status: result.status, body: result.body, trace: { ...trace, execution: { model: execution.model, usage: execution.usage, sandbox: execution.sandbox } } };
}
Object.assign(evidence.components, components);
evidence.runs = evidence.runs.filter((run: any) => run.id !== 'document-pipeline');
evidence.runs.push({ id: 'document-pipeline', label: 'Infrastructure pipeline', description: 'S3 → EventBridge → Lambda → SQS. Four actual Codex calls simulate JSON adapter contracts; no AWS resource was created.', recordedAt: report.finishedAt, workflow: report.workflow, inputs, steps });
evidence.provenance = 'Recorded from the checkout and infrastructure live suites using actual Codex SDK calls. Assertions run outside component context. Infrastructure simulations create no real AWS resources.';
evidence.generatedAt = report.finishedAt;
await writeFile('showcase/evidence.json', JSON.stringify(evidence, null, 2) + '\n');
console.log('Published sanitized, revision-checked infrastructure evidence.');
