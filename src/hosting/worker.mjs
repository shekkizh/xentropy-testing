// Executed only after the trusted dist-core artifact is uploaded to ./core.
// Context stays JSON/text; no supplied package scripts or repository code runs.
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Core from './core/index.js';
// Workflow artifacts can still use the released core while component artifacts
// use the service core. Importing the namespace avoids requiring newer exports
// just to start an existing workflow worker.
const { CodexSimulator, ComponentRuntime, InvocationError, loadComponent, executeWorkflow, validateWorkflow, WorkflowFailure } = Core;

const root = dirname(fileURLToPath(import.meta.url));
const resultFile = join(root, 'result.json');

async function stageComponent(pkg, contextRoot) {
  const id = pkg.definition?.id;
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('Invalid component identifier.');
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
  return loadComponent(join(directory, 'component.json'));
}

async function executeComponent(request) {
  const contextRoot = join(root, 'contexts');
  let signal;
  let outcome;
  try {
    if (Object.keys(request).some(key => !['kind', 'component', 'revision', 'model', 'input', 'scenario', 'deadline'].includes(key))
        || typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision)
        || typeof request.model !== 'string' || !request.model.trim() || request.model.length > 128 || /[\x00-\x1f]/.test(request.model)
        || !Number.isFinite(request.deadline) || request.deadline <= Date.now()) throw new Error('Invalid component request.');
    signal = AbortSignal.timeout(Math.min(240_000, request.deadline - Date.now()));
    await mkdir(contextRoot, { recursive: true, mode: 0o700 });
    await mkdir(process.env.CODEX_HOME ?? join(root, 'codex-home'), { recursive: true, mode: 0o700 });
    const pkg = structuredClone(request.component);
    // Defense in depth: a component invocation can never route to a real service.
    delete pkg.definition.real;
    const component = await stageComponent(pkg, contextRoot);
    component.revision = request.revision;
    const startedAt = new Date().toISOString();
    const result = await new ComponentRuntime(component, new CodexSimulator(undefined, request.model))
      .invoke(request.input, { mode: 'simulate', scenario: request.scenario, signal });
    outcome = { id: randomUUID(), componentId: component.definition.id, revision: component.revision, model: request.model,
      startedAt, finishedAt: new Date().toISOString(), result };
  } catch (error) {
    // Return an error envelope, never an invented contract response. Error text is
    // kept fixed because provider diagnostics may contain secrets or user context.
    const aborted = signal?.aborted;
    const code = aborted ? 'hosted_run_aborted' : error instanceof InvocationError ? error.code : 'component_failed';
    const status = aborted ? 504 : error instanceof InvocationError ? error.status : 502;
    outcome = { error: { code, status } };
  } finally { await rm(contextRoot, { recursive: true, force: true }); }
  await writeFile(resultFile, JSON.stringify(outcome), { mode: 0o600 });
}

async function execute() {
  const request = JSON.parse(await readFile(join(root, 'request.json'), 'utf8'));
  if (request.kind === 'component') return executeComponent(request);
  const { bundle, model, deadline } = request;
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
      components.set(id, await stageComponent(pkg, contextRoot));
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
