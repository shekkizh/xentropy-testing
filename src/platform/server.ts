import Fastify from 'fastify';
import { readFile } from 'node:fs/promises';
// @ts-expect-error Build configuration is an ES module shared with the static build.
import { configureServiceHtml, publicServiceConfig } from '../../scripts/public-service-config.mjs';

/** Static developer frontend only. DAG execution happens in the browser/CLI. */
export async function createPlatform(options: { port: number; environment?: NodeJS.ProcessEnv }) {
  const environment = options.environment ?? process.env;
  const config = publicServiceConfig(environment);
  const clerkOrigin = config.publishableKey ? `https://${Buffer.from(config.publishableKey.replace(/^pk_(test|live)_/, ''), 'base64').toString('utf8').slice(0, -1)}` : '';
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (request, reply) => {
    if (request.headers.host !== `127.0.0.1:${options.port}`) return reply.code(403).send({ error: 'Use the developer site 127.0.0.1 address.' });
    reply.header('cache-control', 'no-store').header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
    const clerk = clerkOrigin ? ` ${clerkOrigin} https://challenges.cloudflare.com https://*.protect.clerk.com` : '';
    reply.header('content-security-policy', `default-src 'self'; script-src 'self'${clerk}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://img.clerk.com; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; worker-src 'self' blob:; frame-src 'self'${clerk}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
  });
  for (const path of ['/services', '/demo']) for (const suffix of ['', '/', '/index.html']) app.get(`${path}${suffix}`, async (_request, reply) => reply.type('text/html').send(configureServiceHtml(await readFile(new URL('../../web/services.html', import.meta.url), 'utf8'), environment)));
  const docs = ['service-workspaces', 'sandbox-service', 'api-reference', 'service-boundary', 'hosting', 'architecture', 'workflow-demos', 'service-simulation-platform'];
  for (const path of ['/', '/product', '/resources', '/gallery', '/docs', ...docs.map(name => `/docs/${name}`)]) {
    for (const route of path === '/' ? ['/', '/index.html'] : [path, `${path}/`, `${path}/index.html`]) app.get(route, async (_request, reply) => reply.type('text/html').send(await readFile(new URL('../../showcase/index.html', import.meta.url), 'utf8')));
  }
  app.get<{ Params: { file: string } }>('/ui/:file', async ({ params }, reply) => {
    if (!/^[\w-]+\.(js|css)$/.test(params.file)) return reply.code(404).send({ error: 'Asset not found.' });
    try { return reply.type(params.file.endsWith('.css') ? 'text/css' : 'text/javascript').send(await readFile(new URL(`../../dist/ui/${params.file}`, import.meta.url))); }
    catch { return reply.code(404).send({ error: 'Build UI assets with npm run build:ui.' }); }
  });
  for (const [file, type] of [['theme.css','text/css'],['legal.css','text/css'],['resources.css','text/css'],['site-footer.js','text/javascript'],['favicon.svg','image/svg+xml']]) app.get(`/${file}`, async (_request, reply) => reply.type(type).send(await readFile(new URL(`../../web/${file}`, import.meta.url))));
  for (const page of ['agents','terms','privacy']) for (const suffix of ['', '/', '/index.html']) app.get(`/${page}${suffix}`, async (_request, reply) => reply.type('text/html').send(await readFile(new URL(`../../resources/${page}.html`, import.meta.url), 'utf8')));
  for (const id of ['order-fulfillment', 'astronomy-checkout']) for (const file of ['viewer.jsonl', 'report.json']) app.get(`/gallery-evidence/${id}/${file}`, async (_request, reply) => reply.type(file.endsWith('.jsonl') ? 'text/plain' : 'application/json').send(await readFile(new URL(`../../docs/evidence/workflow-demos/${id}/${file}`, import.meta.url), 'utf8')));
  app.get('/sandbox', async (_request, reply) => reply.redirect('/docs/sandbox-service'));
  app.get('/sandbox/', async (_request, reply) => reply.redirect('/docs/sandbox-service'));
  for (const name of docs.filter(name => name !== 'api-reference')) app.get(`/resources/${name}.md`, async (_request, reply) => reply.type('text/plain').send(await readFile(new URL(`../../docs/${name}.md`, import.meta.url), 'utf8')));
  app.get('/resources/skill.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/SKILL.md', import.meta.url), 'utf8')));
  app.get('/resources/api-reference.md', async (_request, reply) => reply.type('text/plain').send(await readFile(new URL('../../skills/xentropy-workflows/references/api.md', import.meta.url), 'utf8')));
  for (const [file,type] of [['xentropy-runner.mjs','text/javascript'],['xentropy-plugin.zip','application/zip']]) app.get(`/resources/${file}`, async (_request, reply) => {
    try { return reply.type(type).send(await readFile(new URL(`../../dist/resources/${file}`, import.meta.url))); }
    catch { return reply.code(404).send({ error: 'Run npm run build to create this download.' }); }
  });
  for (const slug of ['xentropy-vs-postman','xentropy-vs-wiremock','workflow-testing-with-simulated-services']) for (const suffix of ['', '/', '/index.html']) app.get(`/resources/${slug}${suffix}`, async (_request, reply) => reply.redirect('/docs/workflow-demos'));
  return app;
}
