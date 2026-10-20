# xEntropy

Create agents that simulate unavailable services, compose workflows from real and simulated components, and test the complete path.

**The workflow runs in your browser or on your computer.** Real nodes call their APIs directly. Simulated nodes call xEntropy's hosted Eve service. One workflow run is one isolated session; each test case starts fresh. xEntropy never provisions a sandbox to run your workflow.

## Build and use

Node.js 24 or newer:

```sh
npm ci
npm run check
npm test
npm run build
npm start
```

Open `/services` to create service definitions, connect a dependency DAG, add test cases, and run in the browser. APIs must permit browser access. Use the local runner for private endpoints or local credential references. Copy a scoped runner credential from the platform, keep it in `XENTROPY_RUNNER_TOKEN`, export your workflow, and run:

```sh
npm run graph:run -- --help
```

The browser and CLI use the same scheduler. Graphs support chains, parallel branches, joins, nested data bindings, and real/simulated selection per node. There is no automatic fallback to a simulated response after a real service fails.

To test **real Service A → simulated Service B**, add B as a dependency endpoint in **Local access**. Configure A's dependency base URL, for example `INVENTORY_BASE_URL=http://127.0.0.1:4401`, and start A yourself. The local runner opens B's JSON POST endpoint during each test, calls A through a real graph node, and records B's calls in the same session. A must support a configurable dependency URL. [Follow the setup example](docs/service-workspaces.md#real-service-a-calls-simulated-service-b).

Eve receives service context and actual input. Assertions and expected answers stay in the test runner. Long-running requests return a durable identifier and are polled; disconnecting an HTTP request does not restart the agent. Results distinguish real-service observations, hosted simulation results, and platform failures.

## Design and operations

- [Authoritative implementation plan](docs/service-simulation-platform.md)
- [Create services, workflows and tests](docs/service-workspaces.md)
- [Architecture](docs/architecture.md)
- [Deployment](docs/hosting.md)
- [API and local runner](skills/xentropy-workflows/references/api.md)
- [Data and execution boundaries](docs/service-boundary.md)

Clerk authenticates accounts. Neon stores versioned definitions, run snapshots and invocation evidence. Eve runs durably on Vercel. Missing provider configuration produces an explicit unavailable state; there is no mock production provider or legacy command-runner fallback.

Historical benchmark evidence remains in `benchmarks/` and `docs/evidence/`. It describes its recorded configuration and does not establish the behavior of this implementation. The old Prepare/Run command-workspace product has been removed; its database tables are not deleted.

## Verification

`npm test` checks the graph scheduler and service boundary without live inference. `npm run test:ui` checks the browser experience. `npm run test:benchmark` retains the independent historical fidelity harness. Live integration requires configured Clerk/Neon/Eve services and a funded scoped account; follow [live verification](docs/live-verification.md) and use `npm run test:graph-live`. Live results must not be claimed from injected test responses.
