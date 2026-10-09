import services from '../docs/service-workspaces.md?raw';
import api from '../skills/xentropy-workflows/references/api.md?raw';
import boundaries from '../docs/service-boundary.md?raw';
import hosting from '../docs/hosting.md?raw';
import tutorials from '../docs/workflow-demos.md?raw';
import architecture from '../docs/architecture.md?raw';
import plan from '../docs/service-simulation-platform.md?raw';
import simulation from '../docs/sandbox-service.md?raw';
export const documents: Record<string, {title:string;description:string;body:string}> = {
 'service-workspaces':{title:'Services, workflows and tests',description:'Create agents, connect a DAG, and test the complete path.',body:services},
 'workflow-demos':{title:'Workflow tutorial',description:'Test real and simulated components together.',body:tutorials},
 'api-reference':{title:'API and local runner',description:'Automate workflow tests from your computer.',body:api},
 'service-boundary':{title:'Execution boundaries',description:'Sessions, credentials, and test evidence.',body:boundaries},
 'sandbox-service':{title:'Simulation API',description:'Durable service requests and credits.',body:simulation},
 'hosting':{title:'Operator setup',description:'Configure Clerk, Neon, and Eve.',body:hosting},
 'architecture':{title:'Architecture',description:'Browser/local execution and hosted service agents.',body:architecture},
 'service-simulation-platform':{title:'Platform design',description:'The authoritative implementation and alignment document.',body:plan},
};
