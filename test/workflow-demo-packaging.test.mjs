import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {demoIds,demoWorkspace,buildWorkflowDemos,buildPublicEvidence} from '../scripts/build-workflow-demos.mjs';

test('browser starters retain input bytes and omit supplied implementations', async () => {
  const root = await mkdtemp(join(tmpdir(),'xentropy-demo-test-'));
  try {
    for (const id of demoIds) await writeFile(join(root,`${id}.zip`),'retired archive');
    await buildWorkflowDemos(root);
    assert.deepEqual((await readdir(root)).sort(),demoIds.map(id=>`${id}.workspace.json`).sort());
    for (const id of demoIds) {
      const {spec,manifest,files} = await demoWorkspace(id);
      const starter = JSON.parse(await readFile(join(root,`${id}.workspace.json`),'utf8'));
      assert.deepEqual(starter,spec);
      assert.deepEqual(starter.command,manifest.command);
      assert.ok(spec.files.length > 0 && spec.files.length < files.length);
      assert.ok(spec.instructions.length > 100);
      for (const excluded of manifest.starterExclude) assert.ok(!spec.files.some(file=>file.path===excluded||file.path.startsWith(excluded+'/')));
      for(const file of starter.files) {
        const source = await readFile(new URL(`../demos/${id}/${file.path}`,import.meta.url));
        assert.equal(file.encoding,'base64');
        assert.deepEqual(Buffer.from(file.content,file.encoding),source);
        assert.equal(file.executable,files.find(original=>original.path===file.path).executable);
      }
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test('browser starters accept only the supported example IDs', async()=>{
  for (const id of ['../astronomy-checkout','/astronomy-checkout','unknown','order-fulfillment.zip']) {
    await assert.rejects(demoWorkspace(id),/Unknown workflow demo/);
  }
});

test('public evidence retains recorded reports and traces without prepared workspace handoffs', async()=>{
  const root=await mkdtemp(join(tmpdir(),'xentropy-demo-evidence-'));
  try {
    await buildPublicEvidence(root);
    for(const id of demoIds) {
      const destination=join(root,'workflow-demos',id);
      assert.deepEqual((await readdir(destination)).sort(),['report.json','sha256.json','trace-manifest.json','viewer.jsonl']);
      for(const file of await readdir(destination)) {
        assert.deepEqual(await readFile(join(destination,file)),await readFile(new URL(`../docs/evidence/workflow-demos/${id}/${file}`,import.meta.url)));
      }
      // The immutable source snapshot remains available for evidence validation.
      assert.ok(JSON.parse(await readFile(new URL(`../docs/evidence/workflow-demos/${id}/prepared.workspace.json`,import.meta.url),'utf8')).files.length>0);
    }
  } finally {await rm(root,{recursive:true,force:true});}
});

test('recorded generated runs retain matching client hashes and original evidence', async () => {
  const {createHash}=await import('node:crypto');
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
