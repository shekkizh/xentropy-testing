import Fastify from 'fastify';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPlatform } from '../src/platform/server.js';
import { templateLibrary } from '../src/templates.js';

function port(value: string | undefined, fallback: number, name: string) {
  const selected = Number(value ?? fallback);
  if (!Number.isInteger(selected) || selected < 1024 || selected > 65535) throw new Error(`${name} must be between 1024 and 65535.`);
  return selected;
}

const browserPort = port(process.env.XENTROPY_DEMO_BROWSER_PORT, 4320, 'XENTROPY_DEMO_BROWSER_PORT');
const runtimePort = port(process.env.XENTROPY_DEMO_RUNTIME_PORT, 4321, 'XENTROPY_DEMO_RUNTIME_PORT');
if (browserPort === runtimePort) throw new Error('The browser builder and local runtime need different ports.');

const temporary = !process.env.XENTROPY_DEMO_DATA_DIR;
const directory = temporary
  ? await mkdtemp(join(tmpdir(), 'xentropy-demo-'))
  : resolve(process.env.XENTROPY_DEMO_DATA_DIR!);
const browser = Fastify({ logger: false });
let runtime: Awaited<ReturnType<typeof createPlatform>> | undefined;
let closing: Promise<void> | undefined;

// Only fixed, known assets are served. Current source assets make the demo
// usable without a website build or a previously generated live-evidence report.
const routes: [string[], string, string[]][] = [
  [['/', '/index.html'], 'text/html', ['showcase/index.html', 'dist/index.html']],
  [['/builder', '/builder/', '/builder/index.html'], 'text/html', ['web/builder.html', 'dist/builder/index.html']],
  [['/builder.js'], 'text/javascript', ['web/builder.js', 'dist/builder.js']],
  [['/builder.css'], 'text/css', ['web/builder.css', 'dist/builder.css']],
  [['/theme.css'], 'text/css', ['web/theme.css', 'dist/theme.css']],
  [['/legal.css'], 'text/css', ['web/legal.css', 'dist/legal.css']],
  [['/site-footer.js'], 'text/javascript', ['web/site-footer.js', 'dist/site-footer.js']],
  [['/favicon.svg'], 'image/svg+xml', ['web/favicon.svg', 'dist/favicon.svg']],
  [['/app.js'], 'text/javascript', ['showcase/app.js', 'dist/app.js']],
  [['/style.css'], 'text/css', ['showcase/style.css', 'dist/style.css']],
  [['/evidence.json'], 'application/json', ['showcase/evidence.json', 'dist/evidence.json']],
  [['/agents', '/agents/', '/agents/index.html'], 'text/html', ['resources/agents.html', 'dist/agents/index.html']],
  [['/terms', '/terms/', '/terms/index.html'], 'text/html', ['resources/terms.html', 'dist/terms/index.html']],
  [['/privacy', '/privacy/', '/privacy/index.html'], 'text/html', ['resources/privacy.html', 'dist/privacy/index.html']],
  [['/resources/api-reference.md'], 'text/plain', ['skills/xentropy-workflows/references/api.md', 'dist/resources/api-reference.md']],
  [['/resources/xentropy_agent.py'], 'text/plain', ['skills/xentropy-workflows/scripts/xentropy_agent.py', 'dist/resources/xentropy_agent.py']],
  [['/resources/xentropy-plugin.zip'], 'application/zip', ['dist/resources/xentropy-plugin.zip']],
  [['/workflows/checkout.json'], 'application/json', ['workflows/checkout.json', 'dist/workflows/checkout.json']],
  [['/workflows/document-pipeline.json'], 'application/json', ['workflows/document-pipeline.json', 'dist/workflows/document-pipeline.json']],
];

for (const [paths, contentType, files] of routes) {
  for (const path of paths) browser.get(path, async (_request, reply) => {
    for (const file of files) {
      try { return reply.type(contentType).send(await readFile(new URL(`../${file}`, import.meta.url))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return reply.code(404).send({ error: 'This optional demo asset is unavailable. Run npm run build to generate it.' });
  });
}
browser.get('/resources/skill.md', async (_request, reply) => reply.type('text/plain').send(
  (await readFile(new URL('../skills/xentropy-workflows/SKILL.md', import.meta.url), 'utf8'))
    .replaceAll('(references/api.md)', '(/resources/api-reference.md)'),
));
browser.get('/templates.json', async () => templateLibrary());
// The separate browser origin edits portable drafts; only the second server
// offers the authenticated runtime APIs used after exporting and importing.
browser.get('/api/bootstrap', async (_request, reply) => reply.code(404).send({ error: 'This browser workspace has no runtime. Export your flow and import it into the separate local runtime.' }));
browser.get('/api/hosted', async () => ({ available: false, reason: 'This demo runs exported workflows in your local Codex runtime.' }));

function close() {
  if (!closing) closing = (async () => {
    const results = await Promise.allSettled([browser.close(), runtime?.close()]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Could not close the demo servers.');
    if (temporary) await rm(directory, { recursive: true, force: true });
  })();
  return closing;
}

try {
  runtime = await createPlatform({ directory, port: runtimePort, codexAuth: 'cli', codexModel: process.env.CODEX_MODEL });
  await browser.listen({ port: browserPort, host: '127.0.0.1' });
  await runtime.listen({ port: runtimePort, host: '127.0.0.1' });
  console.log(`Browser builder → http://127.0.0.1:${browserPort}/builder`);
  console.log(`Local runtime   → http://127.0.0.1:${runtimePort}/builder`);
  console.log(`Demo data       → ${directory}${temporary ? ' (temporary; removed on shutdown)' : ' (preserved on shutdown)'}`);
  console.log('Build a flow in the browser builder, export it, then import it in the local runtime.');
  console.log('Simulations use this machine’s Codex CLI login. Run npx codex login if needed.');
  console.log(process.env.CODEX_MODEL
    ? `Suggested model → ${process.env.CODEX_MODEL}; choose an available model in Run flow.`
    : 'Choose an available Codex model in Run flow, or set CODEX_MODEL before starting this demo.');
  console.log('Press Ctrl+C to close both servers. Export your workspace and download its trace before stopping.');
  // npm and a terminal can both deliver the same signal. Keep the handler
  // installed while the idempotent asynchronous cleanup completes.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    void close().catch(error => { console.error(error); process.exitCode = 1; });
  });
} catch (error) {
  try { await close(); }
  catch (cleanupError) { console.error(cleanupError); }
  throw error;
}
