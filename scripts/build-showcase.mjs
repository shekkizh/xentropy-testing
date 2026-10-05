import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { templateLibrary } from '../src/templates.js';
const evidence = JSON.parse(await readFile('showcase/evidence.json', 'utf8'));
if (!evidence.verified || !evidence.runs?.length) throw new Error('Showcase needs verified live execution evidence. Run npm run test:live and npm run evidence.');
await rm('dist', { recursive: true, force: true });
await mkdir('dist');
await cp('showcase', 'dist', { recursive: true });
await cp('web/theme.css', 'dist/theme.css');
for (const file of ['legal.css', 'site-footer.js', 'favicon.svg']) await cp(`web/${file}`, `dist/${file}`);
await mkdir('dist/builder');
await cp('web/builder.html', 'dist/builder/index.html');
for (const file of ['builder.js', 'builder.css']) await cp(`web/${file}`, `dist/${file}`);
await mkdir('dist/services');
await cp('web/services.html', 'dist/services/index.html');
for (const file of ['services.js', 'services.css']) await cp(`web/${file}`, `dist/${file}`);
await cp('workflows', 'dist/workflows', { recursive: true });
await writeFile('dist/templates.json', JSON.stringify(await templateLibrary()));
await mkdir('dist/agents');
await cp('resources/agents.html', 'dist/agents/index.html');
for (const page of ['terms', 'privacy']) {
  await mkdir(`dist/${page}`);
  await cp(`resources/${page}.html`, `dist/${page}/index.html`);
}
await mkdir('dist/sandbox');
await cp('resources/sandbox.html', 'dist/sandbox/index.html');
await cp('resources/sandbox.css', 'dist/sandbox.css');
await mkdir('dist/resources');
await cp('docs/service-workspaces.md', 'dist/resources/service-workspaces.md');
await cp('resources/guides', 'dist/resources', { recursive: true });
await cp('web/resources.css', 'dist/resources.css');
for (const name of ['sandbox-service', 'service-boundary']) await cp(`docs/${name}.md`, `dist/resources/${name}.md`);
await writeFile('dist/resources/skill.md', (await readFile('skills/xentropy-workflows/SKILL.md', 'utf8')).replaceAll('(references/api.md)', '(/resources/api-reference.md)'));
await cp('skills/xentropy-workflows/references/api.md', 'dist/resources/api-reference.md');
await cp('skills/xentropy-workflows/scripts/xentropy_agent.py', 'dist/resources/xentropy_agent.py');
const stage = 'dist/.plugin-stage';
await mkdir(stage);
try {
  await cp('plugin/.codex-plugin', `${stage}/.codex-plugin`, { recursive: true });
  await cp('skills', `${stage}/skills`, { recursive: true, filter: path => !path.includes('__pycache__') && !path.endsWith('.pyc') });
  execFileSync('zip', ['-qr', resolve('dist/resources/xentropy-plugin.zip'), '.'], { cwd: stage });
} finally { await rm(stage, { recursive: true, force: true }); }
console.log(`Built flow builder, agent plugin, and ${evidence.runs.length} verified workflow records.`);
