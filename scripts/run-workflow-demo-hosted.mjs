// Explicit live validation: starts billable Sandbox operations and, with --prepare,
// model inference. Provider credentials are read only from the trusted environment.
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {demoWorkspace} from './build-workflow-demos.mjs';
import {runHostedServiceWorkspace} from '../src/hosting/service-workspace.ts';
import {serviceSandboxAuthentication,servicePreparationConfiguration} from '../src/service/config.ts';

const repository=fileURLToPath(new URL('../',import.meta.url));
const bytes=file=>Buffer.from(file.content,file.encoding==='base64'?'base64':'utf8');
const digest=file=>createHash('sha256').update(bytes(file)).digest('hex');
export async function runWorkflowDemoHosted(id,output,prepare=false) {
  const {spec,files}=await demoWorkspace(id);
  const environment=process.env;
  const auth=serviceSandboxAuthentication({...environment,XENTROPY_HOSTED_SANDBOX:'vercel'});
  if(!auth.sandboxAvailable) throw new Error('Sandbox authentication is required.');
  const configuration=servicePreparationConfiguration(environment);
  if(prepare && (configuration.preparationProvider!=='eve'||!configuration.gatewayApiKey)) throw new Error('Eve and AI Gateway configuration required.');
  await mkdir(output,{recursive:true});
  const report={demo:id,startedAt:new Date().toISOString(),modelInference:prepare,passed:false,operations:[],inputHashes:Object.fromEntries(spec.files.map(file=>[file.path,digest(file)]))};
  const options={enabled:true,...configuration,...auth,trustedPreparation:prepare,artifactDirectory:join(repository,'dist-service-workspace'),timeoutMs:240000,eveTraceDirectory:join(output,'traces')};
  async function execute(operation,workspace) {
    const start=Date.now();
    let result;
    try {result=await runHostedServiceWorkspace({operation,spec:workspace,...(operation==='prepare'?{model:configuration.allowedModels[0]}:{})},options);}
    catch (error) {
      const code = typeof error.code === 'string' && /^[a-z_]{1,80}$/.test(error.code) ? error.code : 'hosted_operation_failed';
      report.operations.push({operation,state:'failed',errorCode:code,durationMs:Date.now()-start,cleanup:error.hosting?.cleanup==='stopped'?'stopped':'unconfirmed'});
      throw new Error('operation_failed');
    }
    const item={operation,state:result.record.state,output:result.record.output,error:result.record.error??null,durationMs:Date.now()-start,cleanup:result.hosting.cleanup,...(result.preparation?{preparation:result.preparation}:{})};
    report.operations.push(item);
    await writeFile(join(output,`${operation}.workspace.json`),JSON.stringify(result.spec,null,2),{mode:0o600});
    console.log(JSON.stringify({demo:id,operation,state:item.state,cleanup:item.cleanup,durationMs:item.durationMs}));
    if(item.state!==(operation==='prepare'?'ready':'passed')||item.cleanup!=='stopped') throw new Error('operation_failed');
    return result.spec;
  }
  try {
    let prepared=prepare?await execute('prepare',spec):{...spec,command:['sh','run.sh'],files};
    if(prepare) {
      for(const original of spec.files) {
        const exported=prepared.files.find(file=>file.path===original.path);
        if(!exported||digest(exported)!==digest(original)) throw new Error('client_or_fixture_changed');
      }
      // The agent cannot replace the test command with a no-op.
      prepared={...prepared,command:spec.command};
      report.originalFilesUnchanged=true;
    }
    const executed = await execute('run',prepared);
    if (prepare) {
      for (const original of spec.files) {
        const exported = executed.files.find(file => file.path === original.path);
        if (!exported || digest(exported) !== digest(original)) {report.originalFilesUnchanged=false;throw new Error('client_or_fixture_changed');}
      }
      report.inputHashesAfterRun=Object.fromEntries(spec.files.map(original => [original.path,digest(executed.files.find(file=>file.path===original.path))]));
    }
    report.passed=true;
  } catch(error) {report.errorCode=['operation_failed','client_or_fixture_changed'].includes(error.message)?error.message:'hosted_demo_failed';}
  finally {report.finishedAt=new Date().toISOString();await writeFile(join(output,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});}
  return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [id,output,mode]=process.argv.slice(2);
  if(!id||!output||!['--prepare','--supplied'].includes(mode)){console.error('Usage: node --import tsx scripts/run-workflow-demo-hosted.mjs DEMO OUTPUT_DIRECTORY --prepare|--supplied');process.exitCode=1;}
  else {try {const report=await runWorkflowDemoHosted(id,resolve(output),mode==='--prepare');if(!report.passed)process.exitCode=1;}catch{console.error('Hosted demo could not start; verify configuration.');process.exitCode=1;}}
}
