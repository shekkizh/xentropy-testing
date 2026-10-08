import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoIds,demoWorkspace} from '../scripts/build-workflow-demos.mjs';
import {unpackDemo} from '../scripts/unpack-demo.mjs';

test('tutorial starter workspaces omit supplied implementations and unpack losslessly', async () => {
  const root = await mkdtemp(join(tmpdir(),'xentropy-demo-test-'));
  try {
    for (const id of demoIds) {
      const {spec,manifest,files} = await demoWorkspace(id);
      assert.ok(spec.files.length > 0 && spec.files.length < files.length);
      assert.ok(spec.instructions.length > 100);
      for (const excluded of manifest.starterExclude) assert.ok(!spec.files.some(file=>file.path===excluded||file.path.startsWith(excluded+'/')));
      const json=join(root,`${id}.json`);await writeFile(json,JSON.stringify(spec));
      const destination=join(root,id);await unpackDemo(json,destination);
      for(const file of spec.files) assert.deepEqual(await readFile(join(destination,file.path)),Buffer.from(file.content,'base64'));
      await assert.rejects(unpackDemo(json,destination),/already exists/);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});
test('unpacker rejects traversal and overlapping paths before creating destination', async()=>{
  const root=await mkdtemp(join(tmpdir(),'xentropy-demo-unsafe-'));
  try {
    for(const paths of [['../escape'],['/absolute'],['a','a/b'],['A','a'],['.git/config'],['C:/escape']]) {
      const json=join(root,'input.json'),dest=join(root,'output');
      await writeFile(json,JSON.stringify({files:paths.map(path=>({path,content:'x'}))}));
      await assert.rejects(unpackDemo(json,dest));await assert.rejects(access(dest));
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test('published generated runs retain matching client hashes and downloadable artifacts', async () => {
  const {createHash}=await import('node:crypto');
  const {readdir}=await import('node:fs/promises');
  const root=new URL('../docs/evidence/workflow-demos/',import.meta.url);
  for(const entry of await readdir(root,{withFileTypes:true})) {
    if(!entry.isDirectory())continue;
    const base=new URL(`${entry.name}/`,root);
    const report=JSON.parse(await readFile(new URL('report.json',base),'utf8'));
    const prepared=JSON.parse(await readFile(new URL('prepared.workspace.json',base),'utf8'));
    assert.equal(report.passed,true);assert.equal(report.originalFilesUnchanged,true);
    assert.ok(report.operations.every(op=>op.cleanup==='stopped'));
    for(const [path,hash] of Object.entries(report.inputHashes)) {
      const file=prepared.files.find(file=>file.path===path);assert.ok(file);
      const actual=createHash('sha256').update(Buffer.from(file.content,file.encoding==='base64'?'base64':'utf8')).digest('hex');
      assert.equal(actual,hash);assert.equal(report.inputHashesAfterRun[path],hash);
    }
    const checksums=JSON.parse(await readFile(new URL('sha256.json',base),'utf8'));
    for(const [file,hash] of Object.entries(checksums)) assert.equal(createHash('sha256').update(await readFile(new URL(file,base))).digest('hex'),hash);
    for(const line of (await readFile(new URL('viewer.jsonl',base),'utf8')).trim().split('\n')) assert.ok(JSON.parse(line));
  }
});
