import Fastify from 'fastify';
import { readFile, mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { AgentRegistry } from './agents.js';
import { ServiceWorkspaceManager } from './service-workspaces.js';
import { CodexWorkspaceAgent } from './service-agent.js';
import { serviceRoutes } from './service-routes.js';

function same(a: string | undefined, b: string) { return typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
export async function createPlatform(options: { directory: string; port: number; codexModel?: string }) {
  const { directory } = options;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const lockFile = join(directory, 'platform.lock');
  // Never reap another starter's lock. Explicit operator recovery after a crash.
  const lock = await open(lockFile, 'wx', 0o600);
  try { await lock.writeFile(String(process.pid)); } finally { await lock.close(); }
  const services = new ServiceWorkspaceManager(join(directory, 'service-workspaces'));
  try {
  await services.init();
  const agents = new AgentRegistry(directory); await agents.init();
  const app = Fastify({ bodyLimit: 1024 * 1024, logger: false });
  const origin = `http://127.0.0.1:${options.port}`;
  const cookie = randomBytes(32).toString('hex');
  const csrf = randomBytes(32).toString('hex');
  const runtime = { provider: 'codex-cli', model: options.codexModel ?? null };
  const localHtml = (html: string) => html.replace(/<body\b/, '<body data-runtime="local"');
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.host !== `127.0.0.1:${options.port}`) return reply.code(403).send({ error: 'Open the platform using its 127.0.0.1 address.' });
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
    const hostedConnections = /^\/(?:services\/?)?(?:\?|$)/.test(request.url) ? ' https: http://127.0.0.1:* http://localhost:*' : '';
    reply.header('content-security-policy', `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'${hostedConnections}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if (!request.url.startsWith('/api/')) return;
    if (request.method === 'GET' && request.url === '/api/register') return;
    const agent = agents.authenticate(request.headers.authorization);
    if (agent && /^\/api\/(service-workspaces|models|agents\/me|capabilities)(\/|\?|$)/.test(request.url)) {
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
  for (const path of ['/', '/services', '/services/']) app.get(path, async (_request, reply) => {
    reply.header('set-cookie', `xentropy=${cookie}; HttpOnly; SameSite=Lax; Path=/`);
    return reply.type('text/html').send(localHtml(await readFile(new URL('../../web/services.html', import.meta.url), 'utf8')));
  });
  const uiPages: Record<string, string> = {
    '/demo': 'Workflow demos', '/docs/workflow-demos': 'Workflow tutorials', '/product': 'Product', '/docs': 'Documentation',
    '/docs/service-workspaces': 'Service workspaces', '/docs/sandbox-service': 'Hosted execution',
    '/docs/api-reference': 'Agent API', '/docs/service-boundary': 'Execution boundaries', '/docs/hosting': 'Operator setup',
    '/docs/managed-wedge-roadmap': 'Roadmap', '/docs/architecture': 'Architecture',
  };
  async function uiHtml(path: string, title: string) {
    return (await readFile(new URL('../../showcase/index.html', import.meta.url), 'utf8'))
      .replace(/<title>.*?<\/title>/, `<title>${title} · Xentropy</title>`)
      .replace('href="https://xentropy.tech/"', `href="https://xentropy.tech${path}"`)
      .replace(/<body\b/, '<body data-runtime="local"');
  }
  for (const [path, title] of Object.entries(uiPages)) {
    for (const route of [path, `${path}/`, `${path}/index.html`]) app.get(route, async (_request, reply) => reply.type('text/html').send(await uiHtml(path, title)));
  }
  app.get<{ Params: { file: string } }>('/ui/:file', async ({ params }, reply) => {
    if (!/^[a-zA-Z0-9_-]+\.(js|css)$/.test(params.file)) return reply.code(404).send({ error: 'Asset not found.' });
    try { return reply.type(params.file.endsWith('.css') ? 'text/css' : 'text/javascript').send(await readFile(new URL(`../../dist/ui/${params.file}`, import.meta.url))); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return reply.code(404).type('application/json').send({ error: 'Build UI assets with npm run build:ui.' });
    }
  });
  for (const [name, contentType] of [['services.js', 'text/javascript'], ['services.css', 'text/css'], ['theme.css', 'text/css'], ['legal.css', 'text/css'], ['site-footer.js', 'text/javascript'], ['favicon.svg', 'image/svg+xml']]) app.get(`/${name}`, async (_request, reply) => reply.type(contentType).send(await readFile(new URL(`../../web/${name}`, import.meta.url), 'utf8')));
  for (const page of ['terms', 'privacy']) {
    for (const path of [`/${page}`, `/${page}/`, `/${page}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(localHtml(await readFile(new URL(`../../resources/${page}.html`, import.meta.url), 'utf8'))));
  }
  app.get('/showcase.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../showcase/style.css', import.meta.url), 'utf8')));
  for (const path of ['/agents', '/agents/', '/agents/index.html']) app.get(path, async (_request, reply) => reply.type('text/html').send(
    localHtml(await readFile(new URL('../../resources/agents.html', import.meta.url), 'utf8'))
      .replace('href="/style.css"', 'href="/showcase.css"'),
  ));
  app.get('/resources.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../web/resources.css', import.meta.url), 'utf8')));
  for (const slug of ['', 'xentropy-vs-postman', 'xentropy-vs-wiremock', 'workflow-testing-with-simulated-services']) {
    const route = slug ? `/resources/${slug}` : '/resources';
    const file = slug ? `${slug}/index.html` : 'index.html';
    for (const path of [route, `${route}/`, `${route}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(slug ? localHtml(await readFile(new URL(`../../resources/guides/${file}`, import.meta.url), 'utf8')) : await uiHtml('/resources', 'Guides')));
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
  for (const demo of ['astronomy-checkout', 'order-fulfillment']) {
    for (const file of ['report.json', 'viewer.jsonl', 'prepared.workspace.json', 'trace-manifest.json', 'sha256.json']) app.get(`/resources/evidence/workflow-demos/${demo}/${file}`, async (_request, reply) => {
      try {return reply.type(file.endsWith('.jsonl') ? 'application/x-ndjson' : 'application/json').send(await readFile(new URL(`../../docs/evidence/workflow-demos/${demo}/${file}`, import.meta.url)));}
      catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return reply.code(404).send({error:'Recorded run evidence is not available.'});}
    });
    for (const extension of ['zip', 'workspace.json']) app.get(`/resources/demos/${demo}.${extension}`, async (_request, reply) => {
      try {
        const artifact = await readFile(new URL(`../../dist/resources/demos/${demo}.${extension}`, import.meta.url));
        return reply.header('content-disposition', `attachment; filename="${demo}.${extension}"`).type(extension === 'zip' ? 'application/zip' : 'application/json').send(artifact);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return reply.code(404).send({error: 'Build demo downloads with npm run build.'});
      }
    });
  }
  app.get('/resources/xentropy_agent.py', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/scripts/xentropy_agent.py', import.meta.url), 'utf8')));
  app.get('/resources/skill.md', async (_request, reply) => reply.type('text/plain').send((await readFile(new URL('../../skills/xentropy-workflows/SKILL.md', import.meta.url), 'utf8')).replaceAll('(references/api.md)', '(/resources/api-reference.md)')));
  app.get('/resources/api-reference.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/references/api.md', import.meta.url), 'utf8')));
  app.get('/resources/service-workspaces.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../docs/service-workspaces.md', import.meta.url), 'utf8')));
  for (const path of ['/sandbox', '/sandbox/']) app.get(path, async (_request, reply) => reply.type('text/html').send(localHtml(await readFile(new URL('../../resources/sandbox.html', import.meta.url), 'utf8')).replace('href="/style.css"', 'href="/showcase.css"')));
  for (const name of ['workflow-demos', 'sandbox-service', 'service-boundary', 'hosting', 'managed-wedge-roadmap', 'sandbox-pricing-research']) app.get(`/resources/${name}.md`, async (_request, reply) => reply.type('text/plain').send(await readFile(new URL(`../../docs/${name}.md`, import.meta.url), 'utf8')));
  app.get('/resources/evidence/platform-dogfood-2026-10-06.json', async (_request, reply) => reply.type('application/json').send(await readFile(new URL('../../docs/evidence/platform-dogfood-2026-10-06.json', import.meta.url), 'utf8')));
  app.get('/api/bootstrap', async () => ({ csrf, runtime }));
  app.get('/api/capabilities', async () => ({ execution: 'local', provider: runtime.provider, billing: false,
    serviceWorkspaces: { path: '/api/service-workspaces', setup: 'local-path-references', execution: 'trusted-local-process', traffic: 'direct-native-interfaces', schemasRequired: false, fileTypes: 'any-regular-file', copiesFiles: false, maxInstructionsBytes: 256 * 1024, timeoutMs: 1800000, prepareTimeoutMs: 600000 } }));
  serviceRoutes(app, services, async model => new CodexWorkspaceAgent({ model: model === 'codex-default' ? options.codexModel : model ?? options.codexModel }));
  app.get('/api/register', async () => ({ name: 'Xentropy', execution: 'local-codex', registration: { method: 'POST', path: '/api/register', session: 'GET /services, then GET /api/bootstrap with its cookie. Send x-xentropy-csrf for registration.' }, skill: '/resources/skill.md', api: '/resources/api-reference.md', billing: false }));
  app.post<{ Body: { name: string } }>('/api/register', async ({ body }, reply) => reply.code(201).send(await agents.register(body?.name)));
  app.get('/api/agents/me', async ({ headers }, reply) => agents.authenticate(headers.authorization) ?? reply.code(401).send({ error: 'Provide an agent bearer token.' }));
  app.get('/api/agents', async () => agents.list());
  app.post<{ Params: { id: string } }>('/api/agents/:id/revoke', async ({ params }) => agents.revoke(params.id));
  app.get('/api/models', async () => [{ id: options.codexModel ?? 'codex-default', name: options.codexModel ?? 'Codex default (or set CODEX_MODEL)' }]);
  app.setErrorHandler((error, _request, reply) => reply.code((error as {statusCode?: number}).statusCode ?? 400).send({ error: error instanceof Error ? error.message : 'Request failed.' }));
  app.addHook('onClose', async () => { try { await services.close(); } finally { await rm(lockFile, { force: true }); } });
  return app;
  } catch (error) {
    try { await services.close(); } finally { await rm(lockFile, { force: true }); }
    throw error;
  }
}
