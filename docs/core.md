# Xentropy core

The core is the smallest reusable unit: load a component's contract and context, invoke it through a simulator or a real endpoint, and connect invocations into a workflow with bindings and assertions. It is prepared for a future open-source release. The repository and generated package remain private; no publication or open-source license is configured.

## Build and use

From the repository, run `npm run build:core` (or `node scripts/build-core.mjs`). The compiler follows `src/index.ts` and produces `dist-core/`, an independent ESM package with JavaScript, TypeScript declarations, and the official Codex CLI adapter. Source modules are compiled directly, without maintaining a second implementation. The build fails if platform or hosted-provider modules enter the core import graph.

The package requires Node.js 22 or newer. Its only runtime dependencies are `@openai/codex-sdk`, `@openai/codex`, and `ajv`. It does not require the website, Fastify, browser authentication, workspace storage, agent registration, hosting credentials, or billing code. `private: true` prevents accidental registry publication.

For use in another local project, install the generated directory with `npm install /absolute/path/to/xentropy-tech/dist-core`. The following example uses an existing component directory containing `component.json` and its referenced context files:

```javascript
import { loadComponent, CodexSimulator, ComponentRuntime } from '@xentropy/core';

const component = await loadComponent('./inventory/component.json');
const simulator = new CodexSimulator(undefined, process.env.CODEX_MODEL);
const runtime = new ComponentRuntime(component, simulator);

const result = await runtime.invoke(
  { sku: 'WIDGET-1', quantity: 2 },
  { mode: 'simulate' }
);
console.log(result.status, result.body, result.trace);
```

The caller chooses the model. The local Codex provider uses the host's configured CLI authentication and creates a fresh temporary workspace and conversation for each invocation. Its read-only policy disables command network access and host tools. This local policy is not a hosted tenant-isolation boundary. Loading contracts and validating workflows does not initiate model calls.

## Public API

| API | Responsibility |
| --- | --- |
| `loadComponent` | Load and validate a contract and context files; compile response schemas and hash the revision. |
| `ComponentRuntime` | Validate input/output; select `simulate`, `real`, or `auto`; report source and explicit fallback reasons. |
| `CodexSimulator` | Implement the `Simulator` interface with local Codex. |
| `executeWorkflow` | Resolve dependencies, invoke steps through a caller-supplied function, and check expectations. |
| `runWorkflow` | Execute the same workflow through component `/invoke` HTTP endpoints. |
| `validateWorkflow` | Validate a workflow before execution, including dependency order. |
| `Simulator` | Codex execution boundary for one component invocation. |

The entry point also exports contract, workflow, response, trace-metadata types, `InvocationError`, `SimulationError`, `WorkflowFailure`, `simulationPrompt`, and the local `SANDBOX_POLICY` description. HTTP API servers and storage are application adapters outside this package.

## Codex execution boundary

A simulator implements one method:

```typescript
interface Simulator {
  simulate(
    component: LoadedComponent,
    input: unknown,
    signal: AbortSignal,
    scenario?: string
  ): Promise<ComponentResponse>;
}
```

It returns `{ status, body, execution? }`. The runtime independently checks the body against the schema for that status. `execution.sandbox` is hosting-neutral evidence (`Readonly<Record<string, unknown>>`), not user-controlled security configuration. Codex runners must enforce their own isolation, cancellation, cleanup, credentials, and usage limits.

Every simulated component runs through Codex and is defined by its supplied contract and context. There is no separate agent-framework configuration. The runner uses the Codex SDK locally; the optional Vercel Sandbox adapter executes this same compiled core remotely. The core does not choose a hosting provider or pull hosted credentials into a local run. Hosting adapters must allowlist real-service requests because those requests are made by the application outside the simulator's sandbox.

In the current API, simulated results use trace source `codex`; real-service results use `real`. Provider-specific execution metadata identifies where Codex ran. Workflow bindings and assertions stay unchanged when the execution environment changes.
