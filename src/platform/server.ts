import Fastify from 'fastify';
import { readFile, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AuthManager, AuthError } from './auth.js';
import { Catalog, saveJson, readJson, safeId, type ComponentPackage } from './storage.js';
import { PlanSimulator } from './app-server.js';
import { CodexSimulator, type Simulator } from '../codex.js';
import { ComponentRuntime, InvocationError } from '../runtime.js';
import { executeWorkflow, validateWorkflow, WorkflowFailure, type Workflow, type StepResult } from '../workflow.js';
import { loadComponent } from '../component.js';
import { createExperiments } from '../experiments.js';
import { inventoryService } from '../../examples/inventory/service.js';

export interface RunRecord {
  id: string; name: string; state: 'running' | 'passed' | 'failed' | 'cancelled'; startedAt: string; finishedAt?: string;
  model?: string; account?: string; provider?: 'chatgpt-plan' | 'codex-cli'; workflow: Workflow; error?: string; failedStep?: string;
  steps: Record<string, { state: string; input?: Record<string, unknown>; result?: StepResult }>;
}
function same(a: string | undefined, b: string) { return typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
export async function createPlatform(options: { directory: string; port: number; codexAuth?: 'chatgpt' | 'cli'; codexModel?: string }) {
  const cliAuth = options.codexAuth === 'cli';
  const configuredModel = options.codexModel?.trim() || undefined;
  const runtime = { provider: cliAuth ? 'codex-cli' as const : 'chatgpt-plan' as const, requiresConnection: !cliAuth, model: cliAuth ? configuredModel ?? null : null };
  const directory = options.directory;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockFile = join(directory, 'platform.lock');
  try {
    const lock = await open(lockFile, 'wx', 0o600); await lock.writeFile(String(process.pid)); await lock.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const pid = Number(await readFile(lockFile, 'utf8'));
    let alive = true;
    try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
    if (alive) throw new Error('Another platform process is using this data directory.');
    await rm(lockFile); return createPlatform(options);
  }
  const app = Fastify({ bodyLimit: 1024 * 1024, logger: false });
  let cleanup: (() => Promise<void>) | undefined;
  try {
  const origin = `http://127.0.0.1:${options.port}`;
  const cookie = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  const auth = new AuthManager(directory); await auth.init();
  const catalog = new Catalog(join(directory, 'components')); await catalog.init();
  const workflowFile = join(directory, 'workflow.json');
  const starterWorkflow: Workflow = JSON.parse(await readFile(new URL('../../workflows/checkout.json', import.meta.url), 'utf8'));
  let workflow = await readJson<Workflow>(workflowFile, starterWorkflow);
  const runsFile = join(directory, 'runs.json');
  const runs = await readJson<RunRecord[]>(runsFile, []);
  for (const run of runs) if (run.state === 'running') { run.state = 'failed'; run.error = 'Platform stopped before the run completed.'; }
  let active: { controller: AbortController; done?: Promise<void>; id: string } | undefined;
  let busy = false;
  let real = await inventoryService();
  cleanup = async () => { active?.controller.abort(); try { await active?.done; } finally { await real.close(); } };
  let realAddress = await real.listen({ host: '127.0.0.1', port: 0 });
  let realRunning = true;
  const existing = await catalog.ids();
  for (const id of ['inventory', 'pricing', 'shipping', 'checkout']) if (!existing.includes(id)) {
    const seed = await loadComponent(new URL(`../../examples/${id}/component.json`, import.meta.url).pathname);
    if (id === 'inventory') seed.definition.real = { url: 'http://xentropy-demo.invalid/inventory/check', timeoutMs: 2000, fallbackStatuses: [503], safeToFallback: true };
    await catalog.save({ definition: seed.definition, documents: Object.fromEntries(seed.documents.map(d => [d.path, d.text])) });
  }
  async function component(id: string) {
    const loaded = await catalog.load(id);
    // A reserved demo hostname points to the actual bundled service on its ephemeral port.
    if (loaded.definition.real?.url === 'http://xentropy-demo.invalid/inventory/check') {
      return loadComponent(join(catalog.directory, safeId(id), 'component.json'), { real: { ...loaded.definition.real, url: `${realAddress}/inventory/check` } });
    }
    return loaded;
  }
  const saveRuns = () => saveJson(runsFile, runs.slice(0, 100));
  async function visibleRuns() {
    // A terminal state means persistence and lock release have also completed.
    // Clone first so a response reporting 'running' cannot change during serialization.
    const snapshot = structuredClone(runs);
    if (active && snapshot.find(run => run.id === active?.id)?.state !== 'running') await active.done;
    return snapshot;
  }
  const guardIdle = () => { if (active || busy) throw new InvocationError(409, 'busy', 'Wait for the current run or operation to finish.'); };
  function simulation(needsCodex: boolean, requestedModel?: string): { simulator: Simulator; model?: string; account?: string } {
    const model = requestedModel?.trim();
    if (cliAuth) {
      const selectedModel = model && model !== 'codex-default' ? model : configuredModel;
      return { simulator: new CodexSimulator(undefined, selectedModel), model: needsCodex ? selectedModel ?? 'Codex default (or set CODEX_MODEL)' : undefined };
    }
    const account = needsCodex ? auth.activeAccount() : undefined;
    if (needsCodex && !model) throw new AuthError('Select a model for this run.');
    return { simulator: new PlanSimulator(auth, account ?? '', model ?? ''), model: needsCodex ? model : undefined, account };
  }
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.host !== `127.0.0.1:${options.port}`) return reply.code(403).send({ error: 'Open the platform using its 127.0.0.1 address.' });
    reply.header('cache-control', 'no-store');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!request.url.startsWith('/api/')) return;
    const cookies = request.headers.cookie?.split(';').map(v => v.trim()) ?? [];
    if (!cookies.some(v => same(v, `xentropy=${cookie}`))) return reply.code(401).send({ error: 'Open the platform to start a local session.' });
    if (!['GET', 'HEAD'].includes(request.method)) {
      if (request.headers.origin && request.headers.origin !== origin) return reply.code(403).send({ error: 'Unexpected request origin.' });
      if (!same(request.headers['x-xentropy-csrf'] as string | undefined, csrf)) return reply.code(403).send({ error: 'Invalid local session token. Reload the platform.' });
    }
  });
  app.get('/', async (_request, reply) => {
    reply.header('set-cookie', `xentropy=${cookie}; HttpOnly; SameSite=Lax; Path=/`);
    return reply.type('text/html').send(await readFile(new URL('../../web/index.html', import.meta.url), 'utf8'));
  });
  for (const [name, contentType] of [['app.js', 'text/javascript'], ['style.css', 'text/css'], ['theme.css', 'text/css']]) app.get(`/${name}`, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
  app.get('/api/bootstrap', async () => ({ csrf, auth: auth.status(), runtime, workflow, experiments: createExperiments(starterWorkflow), runs: await visibleRuns(), demo: { running: realRunning }, components: await Promise.all((await catalog.ids()).map(id => catalog.get(id))) }));
  app.get('/api/auth', async () => auth.status());
  app.post<{ Body: { account?: string } }>('/api/auth/start', async ({ body }) => { guardIdle(); return { url: await auth.begin(`${origin}/auth/callback`, body?.account) }; });
  app.get<{ Querystring: Record<string, string> }>('/auth/callback', async (request, reply) => {
    guardIdle(); busy = true;
    try { await auth.callback(request.query); return reply.redirect('/?connected=1'); }
    catch { return reply.redirect('/?auth_error=1'); }
    finally { busy = false; }
  });
  app.post<{ Body: { account: string } }>('/api/auth/select', async ({ body }) => { guardIdle(); await auth.select(body.account); return auth.status(); });
  app.post<{ Body: { account: string } }>('/api/auth/logout', async ({ body }) => { guardIdle(); busy = true; try { return await auth.logout(body.account); } finally { busy = false; } });
  app.get('/api/models', async () => cliAuth ? [{ id: configuredModel ?? 'codex-default', name: configuredModel ?? 'Codex default (or set CODEX_MODEL)' }] : auth.models(auth.activeAccount()));
  app.get('/api/components', async () => Promise.all((await catalog.ids()).map(id => catalog.get(id))));
  app.post<{ Body: ComponentPackage }>('/api/components', async ({ body }) => {
    guardIdle(); busy = true;
    try { return await catalog.save(body); } finally { busy = false; }
  });
  app.get('/api/workflow', async () => workflow);
  app.put<{ Body: Workflow }>('/api/workflow', async ({ body }) => {
    guardIdle(); validateWorkflow(body); for (const step of body.steps) await catalog.load(step.component);
    await saveJson(workflowFile, body); workflow = body; return workflow;
  });
  app.get('/api/runs', async () => visibleRuns());
  app.get<{ Params: { id: string } }>('/api/runs/:id', async ({ params }, reply) => {
    const run = (await visibleRuns()).find(r => r.id === params.id); return run ?? reply.code(404).send({ error: 'Run not found.' });
  });
  app.post('/api/runs/cancel', async () => { active?.controller.abort(); return { cancelled: Boolean(active) }; });
  app.post<{ Body: { model?: string; workflow?: Workflow } }>('/api/runs', async ({ body }, reply) => {
    guardIdle(); busy = true;
    try {
      const selected = structuredClone(body?.workflow ?? workflow); validateWorkflow(selected);
      const loaded = new Map(await Promise.all(selected.steps.map(async step => [step.component, await component(step.component)] as const)));
      const needsCodex = selected.steps.some(s => s.mode !== 'real');
      const { simulator, model, account } = simulation(needsCodex, body?.model);
      const controller = new AbortController();
      const run: RunRecord = { id: randomUUID(), name: selected.name, state: 'running', startedAt: new Date().toISOString(), model, account, provider: needsCodex ? runtime.provider : undefined,
        workflow: selected, steps: Object.fromEntries(selected.steps.map(s => [s.id, { state: 'pending' }])) };
      runs.unshift(run); if (runs.length > 100) runs.pop(); await saveRuns();
      active = { id: run.id, controller };
      active.done = (async () => {
        try {
          await executeWorkflow(selected, async (step, input) => {
            run.steps[step.id] = { ...run.steps[step.id]!, input: structuredClone(input) };
            await saveRuns();
            controller.signal.throwIfAborted();
            return await new ComponentRuntime(loaded.get(step.component)!, simulator).invoke(input, { ...step, signal: controller.signal }) as StepResult;
          }, async event => { run.steps[event.step] = { ...run.steps[event.step]!, state: event.state, result: event.result }; await saveRuns(); });
          run.state = 'passed';
        } catch (error) {
          run.state = controller.signal.aborted ? 'cancelled' : 'failed';
          run.error = error instanceof Error ? error.message : 'Run failed.';
          if (error instanceof WorkflowFailure) { run.failedStep = error.details.failedStep; run.steps[error.details.failedStep] = { ...run.steps[error.details.failedStep]!, state: run.state, result: error.details.actual }; }
          for (const step of Object.values(run.steps)) if (step.state === 'pending') step.state = 'skipped';
        } finally {
          run.finishedAt = new Date().toISOString();
          try { await saveRuns(); } finally { active = undefined; }
        }
      })();
      void active.done.catch(() => {});
      return reply.code(202).send(run);
    } finally { busy = false; }
  });
  app.post<{ Params: { id: string }; Body: { input: unknown; mode?: 'real' | 'simulate' | 'auto'; scenario?: string; model?: string } }>('/api/components/:id/invoke', async ({ params, body }) => {
    guardIdle(); busy = true;
    try {
      const loaded = await component(params.id);
      const { simulator } = simulation(body.mode !== 'real', body.model);
      return await new ComponentRuntime(loaded, simulator).invoke(body.input, body);
    } finally { busy = false; }
  });
  app.post<{ Params: { id: string; '*': string } }>('/api/native/:id/*', async (request, reply) => {
    guardIdle(); busy = true;
    try {
      const loaded = await component(request.params.id);
      if (`/${request.params['*']}` !== loaded.definition.operation.path) return reply.code(404).send({ error: 'Unknown component operation.' });
      const mode = (request.headers['x-xentropy-mode'] ?? 'simulate') as 'real' | 'simulate' | 'auto';
      const model = request.headers['x-xentropy-model'] as string | undefined;
      const { simulator } = simulation(mode !== 'real', model);
      const result = await new ComponentRuntime(loaded, simulator).invoke(request.body, { mode, scenario: request.headers['x-xentropy-scenario'] as string | undefined });
      reply.header('x-component-source', result.trace.source).header('x-component-revision', result.trace.revision).header('x-component-request-id', result.trace.requestId);
      return reply.code(result.status).send(result.body);
    } finally { busy = false; }
  });
  app.post<{ Body: { running: boolean } }>('/api/demo', async ({ body }) => {
    guardIdle(); busy = true;
    try {
      if (body.running && !realRunning) { real = await inventoryService(); realAddress = await real.listen({ host: '127.0.0.1', port: 0 }); realRunning = true; }
      else if (!body.running && realRunning) { await real.close(); realRunning = false; }
      return { running: realRunning };
    } finally { busy = false; }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AuthError) return reply.code(401).send({ error: error.message });
    if (error instanceof InvocationError) return reply.code(error.status).send({ error: error.message });
    return reply.code(400).send({ error: error instanceof Error ? error.message : 'Request failed.' });
  });
  app.addHook('onClose', async () => { try { await cleanup?.(); } finally { await rm(lockFile, { force: true }); } });
  return app;
  } catch (error) {
    try { await cleanup?.(); } finally { await rm(lockFile, { force: true }); }
    throw error;
  }
}
