import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { buildWorkflowDemos, buildPublicEvidence } from './build-workflow-demos.mjs';
import { configureServiceHtml } from './public-service-config.mjs';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
// Deployment environment values win; local .env supplies operator-configured defaults.
if (existsSync('.env')) loadEnvFile('.env');
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await cp('showcase', 'dist', { recursive: true });
execFileSync('npm', ['run', 'build:ui'], { stdio: 'inherit' });
const appHtml = await readFile('showcase/index.html', 'utf8');
const appPages = {
  demo: ['Interactive demo', 'Try a checkout workflow in your browser. No account or workspace needed.'],
  product: ['Product', 'Prepare missing services and test with your existing clients.'],
  resources: ['Guides', 'Practical workflow testing guides and comparisons.'],
  docs: ['Documentation', 'Setup, workspace, agent API, and hosted execution documentation.'],
  'docs/workflow-demos': ['Workflow tutorials', 'Run real clients against prepared dependencies and verify recovery.'],
  'docs/service-workspaces': ['Service workspaces', 'Instructions, files, and native workflow tests.'],
  'docs/sandbox-service': ['Hosted execution', 'Prepare and run workflows on Xentropy and understand execution credits.'],
  'docs/api-reference': ['Agent API', 'Automate service preparation and native tests.'],
  'docs/service-boundary': ['Execution boundaries', 'Understand files, credentials, and operation limits.'],
  'docs/hosting': ['Operator setup', 'Configure hosted execution and model access.'],
  'docs/managed-wedge-roadmap': ['Roadmap', 'Verified capabilities and validation milestones.'],
  'docs/architecture': ['Architecture', 'Workspaces, coding agents, and native services.'],
};
for (const [path, [title, description]] of Object.entries(appPages)) {
  await mkdir(`dist/${path}`, { recursive: true });
  await writeFile(`dist/${path}/index.html`, appHtml.replace(/<title>.*?<\/title>/, `<title>${title} · Xentropy</title>`).replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${description}">`).replace('href="https://xentropy.tech/"', `href="https://xentropy.tech/${path}"`));
}
await cp('web/theme.css', 'dist/theme.css');
for (const file of ['legal.css', 'site-footer.js', 'favicon.svg']) await cp(`web/${file}`, `dist/${file}`);
await mkdir('dist/services');
await writeFile('dist/services/index.html', configureServiceHtml(await readFile('web/services.html', 'utf8')));
for (const file of ['services.js', 'services.css']) await cp(`web/${file}`, `dist/${file}`);
await mkdir('dist/agents');
await cp('resources/agents.html', 'dist/agents/index.html');
for (const page of ['terms', 'privacy']) {
  await mkdir(`dist/${page}`);
  await cp(`resources/${page}.html`, `dist/${page}/index.html`);
}
await mkdir('dist/sandbox');
await cp('resources/sandbox.html', 'dist/sandbox/index.html');
await mkdir('dist/resources', { recursive: true });
await cp('docs/service-workspaces.md', 'dist/resources/service-workspaces.md');
await cp('resources/guides', 'dist/resources', { recursive: true });
// The app renders the guide hub; individual articles stay static and crawlable.
await writeFile('dist/resources/index.html', appHtml.replace(/<title>.*?<\/title>/, '<title>Guides · Xentropy</title>').replace('href="https://xentropy.tech/"', 'href="https://xentropy.tech/resources/"'));
await cp('web/resources.css', 'dist/resources.css');
for (const name of ['sandbox-service', 'service-boundary', 'hosting', 'managed-wedge-roadmap', 'sandbox-pricing-research']) await cp(`docs/${name}.md`, `dist/resources/${name}.md`);
await buildWorkflowDemos();
await cp('docs/workflow-demos.md', 'dist/resources/workflow-demos.md');
await buildPublicEvidence();
await writeFile('dist/resources/skill.md', (await readFile('skills/xentropy-workflows/SKILL.md', 'utf8')).replaceAll('(references/api.md)', '(/resources/api-reference.md)'));
await cp('skills/xentropy-workflows/references/api.md', 'dist/resources/api-reference.md');
await cp('skills/xentropy-workflows/scripts/xentropy_agent.py', 'dist/resources/xentropy_agent.py');
const stage = 'dist/.plugin-stage';
await mkdir(`${stage}/xentropy`, { recursive: true });
try {
  await cp('plugin/plugin.json', `${stage}/xentropy/plugin.json`);
  await cp('plugin/.codex-plugin', `${stage}/xentropy/.codex-plugin`, { recursive: true });
  await cp('skills', `${stage}/xentropy/skills`, { recursive: true, filter: path => !path.includes('__pycache__') && !path.endsWith('.pyc') });
  execFileSync('zip', ['-qr', resolve('dist/resources/xentropy-plugin.zip'), '.'], { cwd: stage });
} finally { await rm(stage, { recursive: true, force: true }); }

console.log('Built product, interactive demo, shared UI, documentation, and agent resources.');
