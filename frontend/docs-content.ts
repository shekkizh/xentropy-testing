import workspaces from '../docs/service-workspaces.md?raw';
import hosted from '../docs/sandbox-service.md?raw';
import agents from '../skills/xentropy-workflows/references/api.md?raw';
import boundaries from '../docs/service-boundary.md?raw';
import hosting from '../docs/hosting.md?raw';
import roadmap from '../docs/managed-wedge-roadmap.md?raw';
import workflowDemos from '../docs/workflow-demos.md?raw';
import architecture from '../docs/architecture.md?raw';

export const documents: Record<string, { title: string; description: string; body: string }> = {
  'workflow-demos': { title: 'Workflow tutorials', description: 'Run real clients, prepare missing dependencies, and verify failure recovery.', body: workflowDemos },
  'service-workspaces': { title: 'Service workspaces', description: 'Instructions, context files, preparation, and native tests.', body: workspaces },
  'sandbox-service': { title: 'Hosted execution', description: 'Connect a runtime, run in a sandbox, and understand credits.', body: hosted },
  'api-reference': { title: 'Agent API', description: 'Connect coding agents and automate workspace operations.', body: agents },
  'service-boundary': { title: 'Execution boundaries', description: 'Files, credentials, isolation, and operation limits.', body: boundaries },
  'hosting': { title: 'Operator setup', description: 'Configure hosted execution and model access.', body: hosting },
  'managed-wedge-roadmap': { title: 'Roadmap', description: 'Verified capabilities and the next validation milestones.', body: roadmap },
  'architecture': { title: 'Architecture', description: 'How workspaces, coding agents, and native services fit together.', body: architecture },
};
