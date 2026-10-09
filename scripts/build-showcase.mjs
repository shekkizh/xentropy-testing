import { cp, mkdir, rm, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { configureServiceHtml } from './public-service-config.mjs';
if (existsSync('.env')) loadEnvFile('.env');
await rm('dist', { recursive: true, force: true });
await mkdir('dist/resources', { recursive: true });
execFileSync('node', ['scripts/build-api.mjs'], { stdio: 'inherit' });
execFileSync('npm', ['run', 'build:ui'], { stdio: 'inherit' });
const html = await readFile('showcase/index.html', 'utf8');
await writeFile('dist/index.html', html);
const docNames = ['service-workspaces','sandbox-service','api-reference','service-boundary','hosting','architecture','workflow-demos','service-simulation-platform'];
for (const page of ['product','resources','gallery','docs',...docNames.map(name => `docs/${name}`)]) {
 await mkdir(`dist/${page}`, { recursive: true });
 await writeFile(`dist/${page}/index.html`, html);
}
for (const page of ['services','demo']) {
 await mkdir(`dist/${page}`, { recursive: true });
 await writeFile(`dist/${page}/index.html`, configureServiceHtml(await readFile('web/services.html','utf8')));
}
for (const file of ['theme.css','legal.css','resources.css','site-footer.js','favicon.svg']) await cp(`web/${file}`,`dist/${file}`);
for (const page of ['agents','terms','privacy']) {
 await mkdir(`dist/${page}`, { recursive: true });
 await cp(`resources/${page}.html`,`dist/${page}/index.html`);
}
for (const name of docNames.filter(name => name !== 'api-reference')) await cp(`docs/${name}.md`,`dist/resources/${name}.md`);
await cp('skills/xentropy-workflows/SKILL.md','dist/resources/skill.md');
await cp('skills/xentropy-workflows/references/api.md','dist/resources/api-reference.md');
execFileSync('node',['scripts/build-runner.mjs'],{stdio:'inherit'});
const stage='dist/.plugin-stage';
await mkdir(`${stage}/xentropy`,{recursive:true});
try {
 await cp('plugin/plugin.json',`${stage}/xentropy/plugin.json`);
 await cp('plugin/.codex-plugin',`${stage}/xentropy/.codex-plugin`,{recursive:true});
 await cp('skills',`${stage}/xentropy/skills`,{recursive:true});
 execFileSync('zip',['-qr',resolve('dist/resources/xentropy-plugin.zip'),'.'],{cwd:stage});
} finally { await rm(stage,{recursive:true,force:true}); }

// Publish only the existing sanitized demonstration records, never raw runtime archives.
for (const id of ['order-fulfillment', 'astronomy-checkout']) {
 await mkdir(`dist/gallery-evidence/${id}`, { recursive: true });
 for (const file of ['viewer.jsonl', 'report.json']) await cp(`docs/evidence/workflow-demos/${id}/${file}`, `dist/gallery-evidence/${id}/${file}`);
}

console.log('Built service agents, workflow gallery, recorded trajectories, docs and local runner.');
