import Fastify from 'fastify';
import { readFile } from 'node:fs/promises';
// @ts-expect-error The shared build configuration is authored as an ES module.
import { configureServiceHtml, publicServiceConfig } from '../../scripts/public-service-config.mjs';
// @ts-expect-error The shared example packager is authored as an ES module.
import { demoWorkspace } from '../../scripts/build-workflow-demos.mjs';

/** A static developer site server. Workspace execution belongs to the hosted service. */
export async function createPlatform(options: { port: number; environment?: NodeJS.ProcessEnv }) {
  const environment = options.environment ?? process.env;
  const configuration = publicServiceConfig(environment) as { publishableKey: string; serviceOrigin: string };
  const clerkOrigin = configuration.publishableKey
    ? `https://${Buffer.from(configuration.publishableKey.replace(/^pk_(test|live)_/, ''), 'base64').toString('utf8').slice(0, -1)}` : '';
  const app = Fastify({ bodyLimit: 1024 * 1024, logger: false });
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.host !== `127.0.0.1:${options.port}`) return reply.code(403).send({ error: 'Open the developer site using its 127.0.0.1 address.' });
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
    const workspacePage = /^\/services(?:\/|\/index\.html)?(?:\?|$)/.test(request.url);
    const clerk = workspacePage && clerkOrigin ? ` ${clerkOrigin} https://challenges.cloudflare.com https://*.protect.clerk.com` : '';
    const connections = workspacePage ? [configuration.serviceOrigin, clerkOrigin].filter(Boolean).map(origin => ` ${origin}`).join('') : '';
    reply.header('content-security-policy', `default-src 'self'; script-src 'self'${clerk}; style-src 'self'${clerk ? " 'unsafe-inline'" : ''}; img-src 'self' data:${clerk ? ' https://img.clerk.com' : ''}; connect-src 'self'${connections}; worker-src 'self' blob:; frame-src 'self'${clerk}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
  });
  for (const path of ['/services', '/services/', '/services/index.html']) app.get(path, async (_request, reply) =>
    reply.type('text/html').send(configureServiceHtml(await readFile(new URL('../../web/services.html', import.meta.url), 'utf8'), environment)));
  const uiPages: Record<string, string> = {
    '/': 'Xentropy', '/demo': 'Workflow demos', '/docs/workflow-demos': 'Workflow tutorials', '/product': 'Product', '/docs': 'Documentation',
    '/docs/service-workspaces': 'Service workspaces', '/docs/sandbox-service': 'Hosted execution',
    '/docs/api-reference': 'Agent API', '/docs/service-boundary': 'Execution boundaries', '/docs/hosting': 'Operator setup',
    '/docs/managed-wedge-roadmap': 'Roadmap', '/docs/architecture': 'Architecture',
  };
  async function uiHtml(path: string, title: string) {
    return (await readFile(new URL('../../showcase/index.html', import.meta.url), 'utf8'))
      .replace(/<title>.*?<\/title>/, `<title>${title} · Xentropy</title>`)
      .replace('href="https://xentropy.tech/"', `href="https://xentropy.tech${path}"`);
  }
  for (const [path, title] of Object.entries(uiPages)) {
    for (const route of path === '/' ? ['/', '/index.html'] : [path, `${path}/`, `${path}/index.html`]) app.get(route, async (_request, reply) => reply.type('text/html').send(await uiHtml(path, title)));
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
    for (const path of [`/${page}`, `/${page}/`, `/${page}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(await readFile(new URL(`../../resources/${page}.html`, import.meta.url), 'utf8')));
  }
  app.get('/showcase.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../showcase/style.css', import.meta.url), 'utf8')));
  for (const path of ['/agents', '/agents/', '/agents/index.html']) app.get(path, async (_request, reply) => reply.type('text/html').send(
    (await readFile(new URL('../../resources/agents.html', import.meta.url), 'utf8'))
      .replace('href="/style.css"', 'href="/showcase.css"'),
  ));
  app.get('/resources.css', async (_request, reply) => reply.type('text/css').send(await readFile(new URL('../../web/resources.css', import.meta.url), 'utf8')));
  for (const slug of ['', 'xentropy-vs-postman', 'xentropy-vs-wiremock', 'workflow-testing-with-simulated-services']) {
    const route = slug ? `/resources/${slug}` : '/resources';
    const file = slug ? `${slug}/index.html` : 'index.html';
    for (const path of [route, `${route}/`, `${route}/index.html`]) app.get(path, async (_request, reply) => reply.type('text/html').send(slug ? await readFile(new URL(`../../resources/guides/${file}`, import.meta.url), 'utf8') : await uiHtml('/resources', 'Guides')));
  }
  app.get('/resources/xentropy-plugin.zip', async (_request, reply) => {
    try {
      const archive = await readFile(new URL('../../dist/resources/xentropy-plugin.zip', import.meta.url));
      return reply.header('content-disposition', 'attachment; filename="xentropy-plugin.zip"').type('application/zip').send(archive);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return reply.code(404).send({ error: 'The plugin archive has not been built. Run npm run build.' });
    }
  });
  for (const demo of ['astronomy-checkout', 'order-fulfillment']) {
    for (const file of ['report.json', 'viewer.jsonl', 'trace-manifest.json', 'sha256.json']) app.get(`/resources/evidence/workflow-demos/${demo}/${file}`, async (_request, reply) => {
      try {return reply.type(file.endsWith('.jsonl') ? 'application/x-ndjson' : 'application/json').send(await readFile(new URL(`../../docs/evidence/workflow-demos/${demo}/${file}`, import.meta.url)));}
      catch (error) {if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return reply.code(404).send({error:'Recorded run evidence is not available.'});}
    });
    app.get(`/resources/demos/${demo}.workspace.json`, async (_request, reply) =>
      reply.type('application/json').send((await demoWorkspace(demo)).spec));
  }
  app.get('/resources/xentropy_agent.py', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/scripts/xentropy_agent.py', import.meta.url), 'utf8')));
  app.get('/resources/skill.md', async (_request, reply) => reply.type('text/plain').send((await readFile(new URL('../../skills/xentropy-workflows/SKILL.md', import.meta.url), 'utf8')).replaceAll('(references/api.md)', '(/resources/api-reference.md)')));
  app.get('/resources/api-reference.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/references/api.md', import.meta.url), 'utf8')));
  app.get('/resources/service-workspaces.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../docs/service-workspaces.md', import.meta.url), 'utf8')));
  for (const path of ['/sandbox', '/sandbox/']) app.get(path, async (_request, reply) => reply.type('text/html').send((await readFile(new URL('../../resources/sandbox.html', import.meta.url), 'utf8')).replace('href="/style.css"', 'href="/showcase.css"')));
  for (const name of ['workflow-demos', 'sandbox-service', 'service-boundary', 'hosting', 'managed-wedge-roadmap', 'sandbox-pricing-research']) app.get(`/resources/${name}.md`, async (_request, reply) => reply.type('text/plain').send(await readFile(new URL(`../../docs/${name}.md`, import.meta.url), 'utf8')));
  app.get('/resources/evidence/platform-dogfood-2026-10-06.json', async (_request, reply) => reply.type('application/json').send(await readFile(new URL('../../docs/evidence/platform-dogfood-2026-10-06.json', import.meta.url), 'utf8')));
  app.setErrorHandler((error, _request, reply) => reply.code((error as {statusCode?: number}).statusCode ?? 400).send({ error: error instanceof Error ? error.message : 'Request failed.' }));
  return app;
}
