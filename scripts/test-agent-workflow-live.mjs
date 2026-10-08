/** Opt-in real-service verification. The control plane and cryptographically
 * verified Clerk identity are local fixtures; Neon, AI Gateway, and Vercel
 * Sandboxes are real. A unique schema and private credentials are removed.
 * This script performs bounded billable work and never runs automatically. */
import assert from 'node:assert/strict';
import {createHash,generateKeyPairSync,randomUUID,sign} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import pg from 'pg';
import {createService} from '../src/service/server.ts';
import {databaseConnectionConfig} from '../src/service/postgres-store.ts';
import {serviceDatabaseConfiguration,servicePreparationConfiguration,serviceSandboxAuthentication} from '../src/service/config.ts';
import {demoWorkspace} from './build-workflow-demos.mjs';

const repository=fileURLToPath(new URL('../',import.meta.url));
const execute=promisify(execFile);
const bytes=file=>Buffer.from(file.content,file.encoding==='base64'?'base64':'utf8');
const digest=file=>createHash('sha256').update(bytes(file)).digest('hex');
export async function testAgentWorkflowLive(env=process.env) {
  const report={startedAt:new Date().toISOString(),passed:false,controlPlane:'local',humanAuthentication:'cryptographically-verified-Clerk-fixture',
    services:['neon-postgres','vercel-ai-gateway','vercel-sandbox'],workflow:'astronomy-checkout',operations:[],checks:[]};
  const output=env.XENTROPY_AGENT_LIVE_OUTPUT??join(repository,'artifacts/agent-workflow-live.json');
  const schema=`xentropy_agent_verify_${randomUUID().replaceAll('-','')}`;
  let app,directory,databaseUrl,ownsSchema=false,stage='configuration';
  try {
    databaseUrl=serviceDatabaseConfiguration(env);
    const sandbox=serviceSandboxAuthentication({...env,XENTROPY_HOSTED_SANDBOX:'vercel'});
    const configuration=servicePreparationConfiguration(env);
    if (!databaseUrl || !sandbox.sandboxAvailable || configuration.preparationProvider!=='eve' || !configuration.gatewayApiKey || !configuration.allowedModels.length) throw new Error('missing_live_configuration');
    directory=await mkdtemp(join(tmpdir(),'xentropy-agent-live-'));
    const origin='https://xentropy.tech',issuer='https://test.clerk.accounts.dev';
    const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
    function human(userId='user_live_verification') {
      const at=Math.floor(Date.now()/1000);
      const encoded=part=>Buffer.from(JSON.stringify(part)).toString('base64url');
      const unsigned=`${encoded({alg:'RS256',typ:'JWT',kid:'fixture-key'})}.${encoded({v:2,iss:issuer,azp:origin,sub:userId,sid:'sess_live_fixture',iat:at,nbf:at-1,exp:at+300})}`;
      return `Bearer ${unsigned}.${sign('RSA-SHA256',Buffer.from(unsigned),privateKey).toString('base64url')}`;
    }
    const options={directory:join(directory,'ledger'),databaseUrl,databaseSchema:schema,agentApprovalOrigin:origin,browserOrigins:[origin],
      clerk:{publishableKey:`pk_test_${Buffer.from('test.clerk.accounts.dev$').toString('base64')}`,secretKey:'sk_test_fixture',jwtKey:publicKey.export({type:'spki',format:'pem'}).toString(),authorizedParties:[origin]},
      allowedModels:configuration.allowedModels,runCreditMicroUsd:50000,modelCreditRates:{[configuration.allowedModels[0]]:250000},
      workspaces:{enabled:true,trustedPreparation:true,...configuration,...sandbox,artifactDirectory:join(repository,'dist-service-workspace'),timeoutMs:240000,eveTraceDirectory:join(directory,'traces')}};
    ownsSchema=true;app=await createService(options);
    let api=await app.listen({host:'127.0.0.1',port:0});
    const port=Number(new URL(api).port);
    const config=join(directory,'credentials.json'),helper=join(repository,'skills/xentropy-workflows/scripts/xentropy_agent.py');
    // Never pass provider/human credentials to the helper child. It owns only
    // its private generated agent credential and the explicit API origin.
    const helperEnv=Object.fromEntries(['PATH','HOME','LANG'].filter(key=>env[key]).map(key=>[key,env[key]]));
    const command=async(...args)=>JSON.parse((await execute('python3',[helper,'--config',config,'--base-url',api,...args],{env:helperEnv,maxBuffer:40*1024*1024,timeout:300000})).stdout);
    const checked=async(path,method='GET',body,authorization=human(),key)=>{
      const response=await app.inject({url:path,method,headers:{authorization,...(key?{'idempotency-key':key}:{})},...(body===undefined?{}:{payload:body})});
      assert.equal(response.statusCode,method==='POST'&&path==='/v1/workspaces'?201:200);return response.json();
    };
    stage='registration';
    const pending=await command('register','--name','astronomy-workflow-verifier','--scope','workspaces:write','--scope','workspaces:run','--scope','workspaces:prepare');
    const local=JSON.parse(await readFile(config,'utf8'));
    assert.equal(pending.status,'pending');assert.equal(JSON.stringify(pending).includes(local.token),false);
    assert.equal((await app.inject({url:'/v1/workspaces',headers:{authorization:`Bearer ${local.token}`}})).statusCode,401);
    await app.close();app=await createService(options);api=await app.listen({host:'127.0.0.1',port});
    const request=await checked(`/v1/agent-authorizations?userCode=${pending.userCode}`);
    assert.equal(request.name,'astronomy-workflow-verifier');
    const grant=await checked(`/v1/agent-authorizations/${local.request_id}/approve`,'POST',{scopes:request.scopes,expiresInDays:1});
    const approval=await command('auth-status');assert.equal(approval.status,'approved');assert.equal(approval.agent.id,grant.id);
    report.checks.push('hash-only-enrollment','pending-request-survives-Neon-restart','verified-human-approval','private-agent-credential');
    const authorization=`Bearer ${local.token}`;
    assert.equal((await app.inject({url:'/v1/agents',headers:{authorization}})).statusCode,403);
    const {spec,files}=await demoWorkspace('astronomy-checkout');
    const inspectOriginals=(snapshot,originals)=>{
      const changed=originals.filter(original=>{const retained=snapshot.files.find(file=>file.path===original.path);return !retained||digest(retained)!==digest(original);}).map(file=>file.path);
      if(changed.length){report.changedOriginalFiles=changed;throw new Error('original_files_changed');}
    };
    const run=async(workspace,operation,key)=>{
      stage=operation;
      const start=Date.now();
      const model=configuration.allowedModels[0];
      // Requiring a quote is exercised by the ordinary service tests; live work
      // uses one fixed recovery key and records the actual admitted charge.
      const result=await checked(`/v1/workspaces/${workspace.id}/${operation}`,'POST',operation==='prepare'?{model}:{},authorization,key);
      assert.equal(result.hosting.cleanup,'stopped');
      const item={operation,state:result.record.state,durationMs:Date.now()-start,cleanup:result.hosting.cleanup,chargeMicroUsd:result.charge.amountMicroUsd};
      report.operations.push(item);console.log(JSON.stringify({liveOperation:item}));
      const detail=await checked(`/v1/runs/${result.callId}`,'GET',undefined,authorization);
      stage=`${operation}_actor`;
      assert.deepEqual(detail.actor,{type:'agent',agentId:grant.id,name:grant.name});
      stage=`${operation}_evidence`;
      if(operation==='run') assert.ok(detail.logs?.length>0);assert.equal(detail.version.length,64);assert.ok(detail.events.length>0);
      stage=`${operation}_creator`;
      assert.equal((await checked(`/v1/workspaces/${workspace.id}`,'GET',undefined,authorization)).createdBy.agentId,grant.id);
      return {result,detail};
    };
    stage='baseline';
    const supplied=await checked('/v1/workspaces','POST',{...spec,name:'Live supplied astronomy checkout',command:['sh','run.sh'],files},authorization);
    const baseline=await run(supplied,'run','live-astronomy-baseline');assert.equal(baseline.result.record.state,'passed');inspectOriginals(baseline.result.spec,files);
    stage='preparation';
    const draft=await checked('/v1/workspaces','POST',spec,authorization);
    const prepared=await run(draft,'prepare','live-astronomy-prepare');assert.equal(prepared.result.record.state,'ready');stage='prepared_original_files';inspectOriginals(prepared.result.spec,spec.files);
    const generated=await run(draft,'run','live-astronomy-generated');assert.equal(generated.result.record.state,'passed');inspectOriginals(generated.result.spec,spec.files);
    const nativeEvidence=generated.result.spec.files.find(file=>file.path==='evidence/latest.json');assert.ok(nativeEvidence);
    const native=JSON.parse(bytes(nativeEvidence).toString());assert.equal(native.status,'passed');
    report.nativeEvidence={assertions:native.assertions,scenarios:native.scenarios.map(scenario=>({name:scenario.name,outcome:scenario.outcome}))};
    report.originalFilesUnchanged=true;
    report.checks.push('actual-gRPC-workflow-baseline','Eve-prepares-missing-payment','unchanged-native-client-and-fixtures','actual-generated-workflow-assertions','agent-actor-and-timestamped-logs');
    stage='persistence';
    const balance=(await checked('/v1/subscription','GET',undefined,authorization)).credits.usedMicroUsd;
    await app.close();app=await createService(options);api=await app.listen({host:'127.0.0.1',port});
    assert.deepEqual(await command('run-details',generated.result.callId),{...generated.detail,inputSpec:{...Object.fromEntries(Object.entries(generated.detail.inputSpec).filter(([key])=>key!=='files')),filePaths:generated.detail.inputSpec.files.map(file=>file.path)},resultSpec:{...Object.fromEntries(Object.entries(generated.detail.resultSpec).filter(([key])=>key!=='files')),filePaths:generated.detail.resultSpec.files.map(file=>file.path)}});
    const replay=await checked(`/v1/workspaces/${draft.id}/run`,'POST',{},authorization,'live-astronomy-generated');
    assert.equal(replay.replayed,true);assert.equal(replay.callId,generated.result.callId);
    assert.equal((await checked('/v1/subscription','GET',undefined,authorization)).credits.usedMicroUsd,balance);
    const foreign=human('user_foreign_verification');
    assert.equal((await app.inject({url:`/v1/runs/${generated.result.callId}`,headers:{authorization:foreign}})).statusCode,404);
    const analytics=await command('analytics','--days','all');assert.equal(analytics.totals.passed,2);assert.equal(analytics.totals.preparations,1);assert.equal(analytics.totals.passRate,100);
    assert.equal((await command('history')).records.length,3);
    report.checks.push('Neon-run-evidence-and-grant-survive-restart','idempotent-replay-without-extra-VM-or-credit','tenant-isolation','history-and-actual-outcome-analytics');
    stage='revocation';
    await checked(`/v1/agents/${grant.id}/revoke`,'POST',{});
    for(const path of ['/v1/workspaces',`/v1/runs/${generated.result.callId}`]) assert.equal((await app.inject({url:path,headers:{authorization}})).statusCode,401);
    assert.equal((await app.inject({url:`/v1/workspaces/${draft.id}/run`,method:'POST',headers:{authorization,'idempotency-key':'live-astronomy-generated'},payload:{}})).statusCode,401);
    assert.equal((await checked(`/v1/runs/${generated.result.callId}`)).actor.agentId,grant.id);
    await app.close();app=await createService(options);
    assert.equal((await app.inject({url:'/v1/agent',headers:{authorization}})).statusCode,401);
    report.checks.push('revoke-blocks-account-access-and-retained-replay','revocation-durable-after-restart','historical-agent-identity-retained');
    report.passed=true;
  } catch(error) {
    report.errorCode=error?.message==='original_files_changed'?'original_files_changed':`${stage}_failed`;
    // No raw assertion, provider, or child process error is printed: all can
    // carry credentials or source. Stage labels and recorded safe facts suffice.
    console.error(JSON.stringify({passed:false,stage,errorCode:report.errorCode}));
  } finally {
    await app?.close();
    if(ownsSchema) {
      const cleanup=new pg.Client(databaseConnectionConfig(databaseUrl));
      try {await cleanup.connect();await cleanup.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);report.isolatedSchemaRemoved=true;}
      catch {report.isolatedSchemaRemoved=false;report.passed=false;}
      finally {await cleanup.end().catch(()=>{});}
    }
    if(directory) await rm(directory,{recursive:true,force:true});
    report.finishedAt=new Date().toISOString();
    await mkdir(join(output,'..'),{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n',{mode:0o600});
  }
  console.log(JSON.stringify(report));return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  await testAgentWorkflowLive().then(report=>{if(!report.passed)process.exitCode=1;},()=>{console.error('Could not complete sanitized live verification.');process.exitCode=1;});
}
