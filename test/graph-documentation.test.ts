import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
test('deployment connects graph routes and cleanup without a hosted workflow gateway',async()=>{
 const config=JSON.parse(await readFile('vercel.json','utf8'));
 assert(config.rewrites.some((r:{source:string;destination:string})=>r.source==='/v1/graph/:path*'&&r.destination==='/api/graph'));
 assert(config.crons.some((c:{path:string})=>c.path==='/v1/graph/maintenance'));
 assert(!config.functions?.['api/hosted.ts']);
 assert.equal(config.functions['api/graph.mjs'].maxDuration,60);
 assert(!config.functions['api/graph.mjs'].includeFiles,'The API must use its complete build-time bundle, not package include globs');
 assert(!config.functions['api/graph.ts']);
 const runtime=JSON.parse(await readFile('runtime/package.json','utf8'));
 assert.equal(runtime.scripts.build,'eve build','Production must provision the software sandbox; compile-only output is not deployable');
});
test('the alignment document is mandatory for future agents',async()=>{
 const agents=await readFile('AGENTS.md','utf8');assert.match(agents,/docs\/service-simulation-platform.md/);
 const plan=await readFile('docs/service-simulation-platform.md','utf8');assert.match(plan,/One workflow run equals one session/);assert.match(plan,/No VM or sandbox runs the workflow/);
});
