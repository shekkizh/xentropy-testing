// Executed only after the trusted dist-core artifact is uploaded to ./core.
// Context stays JSON/text; no supplied package scripts or repository code runs.
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexSimulator, ComponentRuntime, loadComponent, executeWorkflow, validateWorkflow, WorkflowFailure } from './core/index.js';

const root = dirname(fileURLToPath(import.meta.url));
const resultFile = join(root, 'result.json');

async function execute() {
  const { bundle, model, deadline } = JSON.parse(await readFile(join(root, 'request.json'), 'utf8'));
  if (bundle.format !== 'xentropy-workspace' || bundle.version !== 1 || !Array.isArray(bundle.components)) throw new Error('Invalid workspace envelope.');
  validateWorkflow(bundle.workflow);
  if (bundle.workflow.steps.length > 4 || !Number.isFinite(deadline) || deadline <= Date.now()) throw new Error('Invalid run deadline or step count.');
  const signal = AbortSignal.timeout(Math.min(240_000, deadline - Date.now()));
  const components = new Map();
  const contextRoot = join(root, 'contexts');
  await mkdir(contextRoot, { recursive: true, mode: 0o700 });
  await mkdir(process.env.CODEX_HOME ?? join(root, 'codex-home'), { recursive: true, mode: 0o700 });
  try {
    for (const pkg of bundle.components) {
      const id = pkg.definition?.id;
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id) || components.has(id)) throw new Error('Invalid component identifier.');
      const directory = join(contextRoot, id);
      await mkdir(directory, { mode: 0o700 });
      for (const [path, text] of Object.entries(pkg.documents)) {
        const target = resolve(directory, path);
        const inside = relative(directory, target);
        if (!path || path === 'component.json' || path.includes('\\') || path.split('/').some(p => !p || p === '.' || p === '..')
            || inside.startsWith('..') || isAbsolute(inside) || typeof text !== 'string') throw new Error('Invalid context document.');
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, text, { mode: 0o600 });
      }
      await writeFile(join(directory, 'component.json'), JSON.stringify(pkg.definition), { mode: 0o600 });
      components.set(id, await loadComponent(join(directory, 'component.json')));
    }
    const run = { id: randomUUID(), name: bundle.workflow.name, state: 'running', provider: 'codex-cli', model,
      startedAt: new Date().toISOString(), workflow: bundle.workflow,
      steps: Object.fromEntries(bundle.workflow.steps.map(step => [step.id, { state: 'pending' }])) };
    const simulator = new CodexSimulator(undefined, model);
    try {
      await executeWorkflow(bundle.workflow, async (step, input) => {
        signal.throwIfAborted();
        const component = components.get(step.component);
        if (!component) throw new Error('Workflow references an unavailable component.');
        run.steps[step.id].input = structuredClone(input);
        return new ComponentRuntime(component, simulator).invoke(input, { mode: step.mode, scenario: step.scenario, signal });
      }, async event => {
        run.steps[event.step] = { ...run.steps[event.step], state: event.state, ...(event.result ? { result: event.result } : {}) };
      });
      run.state = 'passed';
    } catch (error) {
      run.state = signal.aborted ? 'cancelled' : 'failed';
      run.error = error instanceof Error ? error.message : 'Workflow failed.';
      if (error instanceof WorkflowFailure) {
        run.failedStep = error.details.failedStep;
        run.steps[run.failedStep] = { ...run.steps[run.failedStep], state: run.state, ...(error.details.actual ? { result: error.details.actual } : {}) };
      }
      for (const step of Object.values(run.steps)) if (step.state === 'pending') step.state = 'skipped';
    }
    run.finishedAt = new Date().toISOString();
    await writeFile(resultFile, JSON.stringify(run), { mode: 0o600 });
  } finally { await rm(contextRoot, { recursive: true, force: true }); }
}

try { await execute(); }
catch { console.error('Hosted worker failed before workflow evidence could be written.'); process.exitCode = 1; }
