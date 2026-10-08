// Internal materialized workspace smoke for the sandbox runtime; not a public local API.
import { ServiceWorkspaceManager } from '../src/platform/service-workspaces.js';
import { CodexWorkspaceAgent } from '../src/platform/service-agent.js';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = await mkdtemp(join(tmpdir(), 'xentropy-live-native-'));
const manager = new ServiceWorkspaceManager(root);
await manager.init();
const client = `import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const server=spawn(process.execPath,['server.mjs'],{stdio:['ignore','pipe','inherit']});
try {
 const port=await new Promise((resolve,reject)=>{let out=''; const timer=setTimeout(()=>reject(Error('No listening port')),5000);server.stdout.on('data',chunk=>{out+=chunk; if(out.includes('\\n')){clearTimeout(timer);resolve(Number(out.trim().split('\\n')[0]));}});server.on('error',reject);});
 const origin='http://127.0.0.1:'+port;
 const rest=await fetch(origin+'/hello?name=Sarath',{headers:{'x-client':'original-client'}});
 assert.equal(rest.status,200);assert.equal(await rest.text(),'Hello Sarath (original-client)');
 const rpc=await fetch(origin+'/rpc',{method:'POST',headers:{'content-type':'application/cbor'},body:Buffer.from([0x01])});
 assert.equal(rpc.status,200);assert.equal(rpc.headers.get('content-type'),'application/cbor');assert.deepEqual(Buffer.from(await rpc.arrayBuffer()),Buffer.from([0x02]));
 console.log('PASS: unchanged client exercised REST GET with query/header and native CBOR RPC bytes.');
} finally {server.kill();await once(server,'exit');}
`;
const record = await manager.create({ name: 'Native protocol live smoke', instructions: 'Use spec.md to implement server.mjs with Node built-in modules only and create run.sh that runs node client.mjs. Preserve the supplied client.mjs exactly. Do not convert the RPC payload to JSON. Keep setup small, no dependencies. Run the test then finish.', files: [
  { path: 'spec.md', content: '# Service behavior\nCreate a Node HTTP server listening on 127.0.0.1 and port 0. Print only the assigned port on its first stdout line. GET /hello?name=X responds text/plain Hello X (Y) where Y is the x-client request header. POST /rpc with application/cbor implements an increment RPC: accept CBOR unsigned integers 0 through 22 encoded as one byte, return value+1 as one-byte CBOR, content-type exactly application/cbor. Unsupported inputs return 400. The process runs in foreground.' }, { path: 'client.mjs', content: client }
] });
console.log('Preparing native service using live Codex.');
try {
 await manager.prepare(record.id,new CodexWorkspaceAgent({ apiKey: process.env.CODEX_API_KEY, useCliAuth: !process.env.CODEX_API_KEY, model: process.env.CODEX_MODEL }));
 let result=await manager.get(record.id);
 while(result.state==='preparing'){await new Promise(r=>setTimeout(r,1000));result=await manager.get(record.id);}
 console.log('Preparation:',result.state,result.error??'');
 if(result.state!=='ready')throw Error(result.error??result.output);
 const prepared = await manager.export(record.id);
 const preparedClient = prepared.files.find(file => file.path === 'client.mjs');
 if (!preparedClient || Buffer.from(preparedClient.content, preparedClient.encoding === 'base64' ? 'base64' : 'utf8').toString('utf8') !== client) throw Error('Agent modified the test client');
 await manager.start(record.id);result=await manager.get(record.id);
 while(result.state==='running'){await new Promise(r=>setTimeout(r,100));result=await manager.get(record.id);}
 console.log('Run:',result.state,result.output,result.error??'');
 await mkdir('artifacts', { recursive: true });
 await writeFile('artifacts/service-live.json',JSON.stringify({state:result.state,output:result.output,files:(await manager.export(record.id)).files.map(file => file.path)},null,2));
 if(result.state!=='passed')throw Error('Native service test failed');
}finally{await manager.close();await rm(root,{recursive:true,force:true});}
