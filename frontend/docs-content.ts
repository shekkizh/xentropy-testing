import services from '../docs/service-workspaces.md?raw';
import api from '../skills/xentropy-workflows/references/api.md?raw';
import boundaries from '../docs/service-boundary.md?raw';
import hosting from '../docs/hosting.md?raw';
import tutorials from '../docs/workflow-demos.md?raw';
import architecture from '../docs/architecture.md?raw';
import plan from '../docs/service-simulation-platform.md?raw';
import simulation from '../docs/sandbox-service.md?raw';
export const documents: Record<string, {title:string;description:string;body:string}> = {
 'service-workspaces':{title:'Services, workflows and tests',description:'Define service agents, connect real and simulated APIs in a workflow graph, bind outputs, and run isolated test cases in your browser or local runner.',body:services},
 'workflow-demos':{title:'Workflow tutorial',description:'Use an editable checkout example to test connected APIs, configure real or simulated nodes, and inspect success, low-stock, and unavailable-service outcomes.',body:tutorials},
 'api-reference':{title:'API and local runner',description:'Automate Xentropy workflow tests with the HTTP API and local Node.js runner. Configure scoped credentials, export graphs, and inspect run results.',body:api},
 'service-boundary':{title:'Execution boundaries',description:'Understand where Xentropy workflows run, how simulated state is isolated, where credentials belong, and what real and simulated execution evidence establishes.',body:boundaries},
 'sandbox-service':{title:'Simulation API',description:'Learn how Xentropy processes durable service simulation requests, maintains state within a test session, and accounts for invocation credits and limits.',body:simulation},
 'hosting':{title:'Operator setup',description:'Configure Clerk authentication, Neon storage, and the hosted Eve runtime for Xentropy. Review deployment settings and explicit unavailable states.',body:hosting},
 'architecture':{title:'Architecture',description:'Explore Xentropy’s browser and local workflow scheduler, hosted service agents, durable requests, account storage, and separation of test assertions from context.',body:architecture},
 'service-simulation-platform':{title:'Platform design',description:'Review the Xentropy service simulation design: workflow DAGs, service state, durable invocations, execution boundaries, and implementation requirements.',body:plan},
};
