import Fastify from 'fastify';
import { readFile, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AuthManager, AuthError } from './auth.js';
import { Catalog, saveJson, readJson, safeId, type ComponentPackage } from './storage.js';
import { PlanSimulator } from './app-server.js';
import { CodexSimulator, type Simulator } from '@xentropy/core';
import { ComponentRuntime, InvocationError } from '@xentropy/core';
import { executeWorkflow, validateWorkflow, WorkflowFailure, type Workflow, type StepResult } from '@xentropy/core';
import { loadComponent } from '@xentropy/core';
import { createExperiments } from '../experiments.js';
import { SANDBOX_POLICY } from '@xentropy/core/sandbox';
import { templateLibrary } from '../templates.js';
import { AgentRegistry } from './agents.js';
import { importWorkspace, validateBundle, type WorkspaceBundle } from './workspaces.js';
import { baseWorkflow, validateBench, validateCases, resolveCase, type BenchWorkflow, type TestCase } from './test-bench.js';
import { inventoryService } from '../../examples/inventory/service.js';
import { ServiceWorkspaceManager } from './service-workspaces.js';
import { CodexWorkspaceAgent } from './service-agent.js';
import { serviceRoutes } from './service-routes.js';

export interface TestRunRecord {
  id: string; name: string; state: RunRecord['state']; startedAt: string; finishedAt?: string; workflow: BenchWorkflow; model?: string;
  cases: { testCase: TestCase; state: RunRecord['state'] | 'pending' | 'skipped'; run?: RunRecord }[];
}
export interface RunRecord {
  id: string; name: string; state: 'running' | 'passed' | 'failed' | 'cancelled'; startedAt: string; finishedAt?: string;
  model?: string; account?: string; provider?: 'chatgpt-plan' | 'codex-cli'; workflow: Workflow; error?: string; failedStep?: string;
  steps: Record<string, { state: string; input?: Record<string, unknown>; result?: StepResult }>;
}
function same(a: string | undefined, b: string) { return typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
function recoverInterruptedRun(run: RunRecord, finishedAt: string) {
  run.state = 'failed';
  run.error = 'Platform stopped before the run completed.';
  run.finishedAt = finishedAt;
  for (const step of Object.values(run.steps)) {
    if (step.state === 'running') step.state = 'failed';
    else if (step.state === 'pending') step.state = 'skipped';
  }
}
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
  const services = new ServiceWorkspaceManager(join(directory, 'service-workspaces'));
  cleanup = () => services.close();
  await services.init();
  const agents = new AgentRegistry(directory); await agents.init();
  const catalog = new Catalog(join(directory, 'components')); await catalog.init();
  const workflowFile = join(directory, 'workflow.json');
  const starterWorkflow: Workflow = JSON.parse(await readFile(new URL('../../workflows/checkout.json', import.meta.url), 'utf8'));
  let workflow = await readJson<BenchWorkflow>(workflowFile, starterWorkflow);
  validateBench(workflow);
  const testRunsFile = join(directory, 'test-runs.json');
  const testRuns = await readJson<TestRunRecord[]>(testRunsFile, []);
  const interruptedTestRuns = testRuns.some(suite => suite.state === 'running');
  for (const suite of testRuns) if (suite.state === 'running') {
    suite.state = 'failed'; suite.finishedAt = new Date().toISOString();
    for (const entry of suite.cases) {
      if (entry.state === 'pending') entry.state = 'skipped';
      if (entry.state === 'running') {
        if (entry.run?.state === 'running') recoverInterruptedRun(entry.run, suite.finishedAt);
        entry.state = entry.run?.state ?? 'failed';
      }
    }
  }
  const saveTestRuns = () => saveJson(testRunsFile, testRuns.slice(0, 30));
  if (interruptedTestRuns) await saveTestRuns();
  const runsFile = join(directory, 'runs.json');
  const runs = await readJson<RunRecord[]>(runsFile, []);
  const interruptedRuns = runs.some(run => run.state === 'running');
  for (const run of runs) if (run.state === 'running') recoverInterruptedRun(run, new Date().toISOString());
  if (interruptedRuns) await saveJson(runsFile, runs.slice(0, 100));
  let active: { controller: AbortController; done?: Promise<void>; id: string } | undefined;
  let busy = false;
  let real = await inventoryService();
  cleanup = async () => { active?.controller.abort(); try { await active?.done; } finally { try { await services.close(); } finally { await real.close(); } } };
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
    if (active && snapshot.some(run => run.id === active?.id && run.state !== 'running')) await active.done;
    return snapshot;
  }
  const guardIdle = () => { if (active || busy) throw new InvocationError(409, 'busy', 'Wait for the current run or operation to finish.'); };
  async function catalogSnapshot() {
    if (busy) throw new InvocationError(409, 'busy', 'A workspace change is in progress. Retry shortly.');
    busy = true;
    try { return { workflow: structuredClone(workflow), components: await Promise.all((await catalog.ids()).map(id => catalog.get(id))) }; }
    finally { busy = false; }
  }
  function simulation(needsCodex: boolean, requestedModel?: string): { simulator: Simulator; model?: string; account?: string } {
    if (requestedModel !== undefined && (typeof requestedModel !== 'string' || requestedModel.length > 200)) throw new InvocationError(400, 'invalid_model', 'Choose a valid model ID.');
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
    const hostedConnections = /^\/services\/?(?:\?|$)/.test(request.url) ? ' https: http://127.0.0.1:* http://localhost:*' : '';
    reply.header('content-security-policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'${hostedConnections}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if (!request.url.startsWith('/api/')) return;
    if (request.method === 'GET' && request.url === '/api/register') return;
    const agent = agents.authenticate(request.headers.authorization);
    if (agent && /^\/api\/(components|workflow|test-cases|test-runs|workspaces|service-workspaces|runs|native|models|agents\/me|capabilities)(\/|\?|$)/.test(request.url)) {
      if (request.headers.origin && request.headers.origin !== origin) return reply.code(403).send({ error: 'Unexpected request origin.' });
      return;
    }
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
  app.get('/builder', async (_request, reply) => {
    reply.header('set-cookie', `xentropy=${cookie}; HttpOnly; SameSite=Lax; Path=/`);
    return reply.type('text/html').send(await readFile(new URL('../../web/builder.html', import.meta.url), 'utf8'));
  });
  for (const path of ['/services', '/services/']) app.get(path, async (_request, reply) => {
    reply.header('set-cookie', `xentropy=${cookie}; HttpOnly; SameSite=Lax; Path=/`);
    return reply.type('text/html').send(await readFile(new URL('../../web/services.html', import.meta.url), 'utf8'));
  });
  for (const [name, contentType] of [['services.js', 'text/javascript'], ['services.css', 'text/css']]) app.get(`/${name}`, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
  for (const [name, contentType] of [['app.js', 'text/javascript'], ['style.css', 'text/css'], ['theme.css', 'text/css'], ['builder.js', 'text/javascript'], ['builder.css', 'text/css'], ['legal.css', 'text/css'], ['site-footer.js', 'text/javascript'], ['favicon.svg', 'image/svg+xml']]) app.get(`/${name}`, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
  for (const page of ['terms', 'privacy']) {
    for (const path of [`/${page}`, `/${page}/`, `/${page}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(await readFile(new URL(`../../resources/${page}.html`, import.meta.url), 'utf8')));
  }
  app.get('/showcase.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../showcase/style.css', import.meta.url), 'utf8')));
  for (const path of ['/agents', '/agents/', '/agents/index.html']) app.get(path, async (_request, reply) => reply.type('text/html').send(
    (await readFile(new URL('../../resources/agents.html', import.meta.url), 'utf8'))
      .replace('href="/style.css"', 'href="/showcase.css"')
      .replace('href="/api/hosted?route=capabilities"', 'href="https://www.xentropy.tech/api/hosted?route=capabilities"'),
  ));
  app.get('/resources.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../web/resources.css', import.meta.url), 'utf8')));
  for (const slug of ['', 'xentropy-vs-postman', 'xentropy-vs-wiremock', 'workflow-testing-with-simulated-services']) {
    const route = slug ? `/resources/${slug}` : '/resources';
    const file = slug ? `${slug}/index.html` : 'index.html';
    for (const path of [route, `${route}/`, `${route}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(await readFile(new URL(`../../resources/guides/${file}`, import.meta.url), 'utf8')));
  }
  app.get('/resources/xentropy-plugin.zip', async (_request, reply) => {
    try {
      const archive = await readFile(new URL('../../dist/resources/xentropy-plugin.zip', import.meta.url));
      return reply.header('content-disposition', 'attachment; filename="xentropy-plugin.zip"').type('application/zip').send(archive);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return reply.code(404).send({ error: 'The local plugin archive has not been built. Run npm run build, or download it from https://xentropy.tech/resources/xentropy-plugin.zip.' });
    }
  });
  app.get('/resources/xentropy_agent.py', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/scripts/xentropy_agent.py', import.meta.url), 'utf8')));
  app.get('/resources/skill.md', async (_request, reply) => reply.type('text/plain').send((await readFile(new URL('../../skills/xentropy-workflows/SKILL.md', import.meta.url), 'utf8')).replaceAll('(references/api.md)', '(/resources/api-reference.md)')));
  app.get('/resources/api-reference.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/references/api.md', import.meta.url), 'utf8')));
  app.get('/resources/service-workspaces.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../docs/service-workspaces.md', import.meta.url), 'utf8')));
  app.get('/templates.json', async () => templateLibrary());
  app.get('/api/capabilities', async () => ({ execution: 'local', provider: runtime.provider, sandbox: SANDBOX_POLICY, modelSelection: 'user', billing: false, serviceWorkspaces: { path: '/api/service-workspaces', setup: 'instructions-and-files', execution: 'trusted-local-process', traffic: 'direct-native-interfaces', schemasRequired: false, maxFiles: 500, maxFileBytes: 8 * 1024 * 1024, maxInstructionsBytes: 256 * 1024, timeoutMs: 1800000, prepareTimeoutMs: 600000 }, testBench: { maxCases: 50, execution: 'sequential', cases: '/api/test-cases', runs: '/api/test-runs' }, workspaceFormat: { format: 'xentropy-workspace', version: 1 } }));
  serviceRoutes(app, services, async requestedModel => {
    const model = requestedModel && requestedModel !== 'codex-default' ? requestedModel : configuredModel;
    if (cliAuth) return new CodexWorkspaceAgent({ model });
    if (!model) throw new AuthError('Select a model for service preparation.');
    const token = await auth.token(auth.activeAccount());
    return new CodexWorkspaceAgent({ model, useCliAuth: false, env: { XENTROPY_ACCESS_TOKEN: token }, config: {
      model_provider: 'openai_chatgpt_plan', model_providers: { openai_chatgpt_plan: {
        name: 'ChatGPT plan', base_url: 'https://api.openai.com/v1', env_key: 'XENTROPY_ACCESS_TOKEN',
        wire_api: 'responses', requires_openai_auth: false, supports_websockets: false,
      } },
    } });
  });
  for (const path of ['/sandbox', '/sandbox/', '/sandbox/index.html']) app.get(path, async (_request, reply) => reply.type('text/html').send((await readFile(new URL('../../resources/sandbox.html', import.meta.url), 'utf8')).replace('href="/style.css"', 'href="/showcase.css"')));
  app.get('/sandbox.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../resources/sandbox.css', import.meta.url), 'utf8')));
  for (const name of ['sandbox-service', 'service-boundary']) app.get(`/resources/${name}.md`, async (_request, reply) => reply.type('text/plain').send(await readFile(new URL(`../../docs/${name}.md`, import.meta.url), 'utf8')));
  app.get('/api/usage', async () => ({ scope: 'this-local-workspace', registeredAgents: agents.list().filter(a => !a.revokedAt).length, retainedRuns: runs.length, retention: 100, passedRuns: runs.filter(r => r.state === 'passed').length, mixedRuns: runs.filter(r => r.workflow.steps.some(s => s.mode === 'real') && r.workflow.steps.some(s => s.mode !== 'real')).length, fallbackSteps: runs.flatMap(r => Object.values(r.steps)).filter(s => s.result?.trace.fallbackReason).length, billing: false }));
  app.get('/api/register', async () => ({ name: 'Xentropy', version: 1, execution: 'local-codex', registration: { method: 'POST', path: '/api/register', fields: { name: '2–64 lowercase letters, numbers, hyphens' }, session: 'GET /builder, then GET /api/bootstrap with its cookie. Send x-xentropy-csrf for registration.' }, skill: '/resources/skill.md', api: '/resources/api-reference.md', workspaceFormat: 'xentropy-workspace', billing: false }));
  app.post<{ Body: { name: string } }>('/api/register', async ({ body }, reply) => {
    guardIdle(); busy = true;
    try { return reply.code(201).send(await agents.register(body?.name)); } finally { busy = false; }
  });
  app.get('/api/agents/me', async ({ headers }, reply) => agents.authenticate(headers.authorization) ?? reply.code(401).send({ error: 'Provide an agent bearer token.' }));
  app.get('/api/agents', async () => agents.list());
  app.post<{ Params: { id: string } }>('/api/agents/:id/revoke', async ({ params }) => { guardIdle(); busy = true; try { return await agents.revoke(params.id); } finally { busy = false; } });
  app.get('/api/workspaces/export', async () => ({ format: 'xentropy-workspace', version: 1, ...await catalogSnapshot() }));
  app.post<{ Body: WorkspaceBundle }>('/api/workspaces/import', async ({ body }) => {
    guardIdle(); busy = true;
    try { workflow = await importWorkspace(directory, body); return { imported: true, components: body.components.length, workflow }; } finally { busy = false; }
  });
  app.get('/api/bootstrap', async () => ({ csrf, auth: auth.status(), runtime, sandbox: SANDBOX_POLICY, ...await catalogSnapshot(), experiments: createExperiments(starterWorkflow), runs: await visibleRuns(), testRuns: structuredClone(testRuns), demo: { running: realRunning } }));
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
  app.get('/api/components', async () => (await catalogSnapshot()).components);
  app.post<{ Body: ComponentPackage }>('/api/components', async ({ body }) => {
    guardIdle(); busy = true;
    try { return await catalog.save(body); } finally { busy = false; }
  });
  app.get('/api/workflow', async () => workflow);
  app.put<{ Body: BenchWorkflow }>('/api/workflow', async ({ body }) => {
    guardIdle(); busy = true;
    try {
      validateBundle({ format: 'xentropy-workspace', version: 1, workflow: body, components: await Promise.all((await catalog.ids()).map(id => catalog.get(id))) });
      await saveJson(workflowFile, body); workflow = body; return workflow;
    } finally { busy = false; }
  });
  app.get('/api/test-cases', async () => workflow.testCases ?? []);
  app.put<{ Body: TestCase[] }>('/api/test-cases', async ({ body }) => {
    guardIdle(); busy = true;
    try {
      validateCases(baseWorkflow(workflow), body);
      validateBundle({ format: 'xentropy-workspace', version: 1, workflow: { ...workflow, testCases: body }, components: await Promise.all((await catalog.ids()).map(id => catalog.get(id))) });
      const next = { ...workflow, testCases: structuredClone(body) };
      await saveJson(workflowFile, next); workflow = next; return workflow.testCases;
    } finally { busy = false; }
  });
  app.get('/api/test-runs', async () => {
    if (active && testRuns.some(run => run.id === active?.id && run.state !== 'running')) await active.done;
    return structuredClone(testRuns);
  });
  app.get<{ Params: { id: string } }>('/api/test-runs/:id', async ({ params }, reply) => {
    if (active?.id === params.id && testRuns.find(run => run.id === params.id)?.state !== 'running') await active.done;
    return structuredClone(testRuns.find(run => run.id === params.id)) ?? reply.code(404).send({ error: 'Test run not found.' });
  });
  app.post('/api/test-runs/cancel', async () => { const suiteActive = Boolean(active && testRuns.some(run => run.id === active?.id)); if (suiteActive) active?.controller.abort(); return { cancelled: suiteActive }; });
  app.post<{ Body: { model?: string; caseIds?: string[]; workflow?: BenchWorkflow } }>('/api/test-runs', async ({ body }, reply) => {
    guardIdle(); busy = true;
    try {
      const selected = structuredClone(body?.workflow ?? workflow); validateBench(selected);
      validateBundle({ format: 'xentropy-workspace', version: 1, workflow: selected, components: await Promise.all((await catalog.ids()).map(id => catalog.get(id))) });
      if (body?.caseIds !== undefined && (!Array.isArray(body.caseIds) || body.caseIds.some(id => typeof id !== 'string') || new Set(body.caseIds).size !== body.caseIds.length)) throw new Error('caseIds must be unique case IDs.');
      if (body?.caseIds?.some(id => !selected.testCases?.some(item => item.id === id))) throw new Error('Unknown test case ID.');
      const cases = (selected.testCases ?? []).filter(item => body?.caseIds ? body.caseIds.includes(item.id) : item.enabled !== false);
      if (!cases.length) throw new Error('Select at least one test case.');
      const resolved = cases.map(item => resolveCase(selected, item));
      const loaded = new Map(await Promise.all(baseWorkflow(selected).steps.map(async step => [step.component, await component(step.component)] as const)));
      const needsCodex = resolved.some(flow => flow.steps.some(step => step.mode !== 'real'));
      const { simulator, model, account } = simulation(needsCodex, body?.model);
      const controller = new AbortController();
      const suite: TestRunRecord = { id: randomUUID(), name: selected.name, state: 'running', startedAt: new Date().toISOString(), workflow: selected, model, cases: cases.map(testCase => ({ testCase, state: 'pending' })) };
      testRuns.unshift(suite); if (testRuns.length > 30) testRuns.pop(); await saveTestRuns();
      active = { id: suite.id, controller };
      active.done = (async () => {
        try {
          for (const [index, entry] of suite.cases.entries()) {
            if (controller.signal.aborted) break;
            const flow = resolved[index];
            const run: RunRecord = { id: randomUUID(), name: entry.testCase.name, state: 'running', startedAt: new Date().toISOString(), model, account, provider: needsCodex ? runtime.provider : undefined, workflow: flow, steps: Object.fromEntries(flow.steps.map(step => [step.id, { state: 'pending' }])) };
            entry.run = run; entry.state = 'running'; await saveTestRuns();
            await executeRun(run, loaded, simulator, controller, saveTestRuns);
            entry.state = run.state; await saveTestRuns();
          }
          suite.state = controller.signal.aborted ? 'cancelled' : suite.cases.every(entry => entry.state === 'passed') ? 'passed' : 'failed';
        } catch (error) {
          suite.state = 'failed';
          for (const entry of suite.cases) if (entry.state === 'running') { entry.state = 'failed'; if (entry.run) { entry.run.state = 'failed'; entry.run.error = error instanceof Error ? error.message : 'Test run failed.'; } }
        } finally {
          for (const entry of suite.cases) if (entry.state === 'pending') entry.state = 'skipped';
          suite.finishedAt = new Date().toISOString();
          try { await saveTestRuns(); } finally { active = undefined; }
        }
      })();
      void active.done.catch(() => {});
      return reply.code(202).send(structuredClone(suite));
    } finally { busy = false; }
  });
  app.get('/api/runs', async () => visibleRuns());
  app.get<{ Params: { id: string } }>('/api/runs/:id', async ({ params }, reply) => {
    const run = (await visibleRuns()).find(r => r.id === params.id); return run ?? reply.code(404).send({ error: 'Run not found.' });
  });
  app.post('/api/runs/cancel', async () => { active?.controller.abort(); return { cancelled: Boolean(active) }; });
  async function executeRun(run: RunRecord, loaded: Map<string, Awaited<ReturnType<typeof component>>>, simulator: Simulator, controller: AbortController, persist: () => Promise<void>) {
    const selected = run.workflow;
    try {
      await executeWorkflow(selected, async (step, input) => {
        run.steps[step.id] = { ...run.steps[step.id]!, input: structuredClone(input) };
        await persist();
        controller.signal.throwIfAborted();
        return await new ComponentRuntime(loaded.get(step.component)!, simulator).invoke(input, { ...step, signal: controller.signal }) as StepResult;
      }, async event => { run.steps[event.step] = { ...run.steps[event.step]!, state: event.state, result: event.result }; await persist(); });
      run.state = 'passed';
    } catch (error) {
      run.state = controller.signal.aborted ? 'cancelled' : 'failed';
      run.error = error instanceof Error ? error.message : 'Run failed.';
      if (error instanceof WorkflowFailure) { run.failedStep = error.details.failedStep; run.steps[error.details.failedStep] = { ...run.steps[error.details.failedStep]!, state: run.state, result: error.details.actual }; }
      for (const step of Object.values(run.steps)) if (step.state === 'pending') step.state = 'skipped';
    } finally {
      run.finishedAt = new Date().toISOString();
      await persist();
    }
  }
  app.post<{ Body: { model?: string; workflow?: Workflow } }>('/api/runs', async ({ body }, reply) => {
    guardIdle(); busy = true;
    try {
      const selected = baseWorkflow(body?.workflow ?? workflow);
      // Validate contracts and bindings before any real service can receive a call.
      validateBundle({ format: 'xentropy-workspace', version: 1, workflow: selected,
        components: await Promise.all([...new Set(selected.steps.map(step => step.component))].map(id => catalog.get(id))) });
      const loaded = new Map(await Promise.all(selected.steps.map(async step => [step.component, await component(step.component)] as const)));
      const needsCodex = selected.steps.some(s => s.mode !== 'real');
      const { simulator, model, account } = simulation(needsCodex, body?.model);
      const controller = new AbortController();
      const run: RunRecord = { id: randomUUID(), name: selected.name, state: 'running', startedAt: new Date().toISOString(), model, account, provider: needsCodex ? runtime.provider : undefined,
        workflow: selected, steps: Object.fromEntries(selected.steps.map(s => [s.id, { state: 'pending' }])) };
      runs.unshift(run); if (runs.length > 100) runs.pop(); await saveRuns();
      active = { id: run.id, controller };
      active.done = (async () => {
        try { await executeRun(run, loaded, simulator, controller, saveRuns); } finally { active = undefined; }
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
