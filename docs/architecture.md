# Architecture

Xentropy has one customer execution model: uploaded instructions and files become
a hosted workspace, optionally prepared by a coding agent. Developers supply
existing clients, tests, native protocols, and dependencies. They do not define
platform-specific input/output schemas or step graphs.

- `src/platform/service-workspaces.ts` implements internal workspace validation,
  metadata persistence, native command execution, output, and process cleanup.
  Sandbox workers and contributor tests use these components.
- `src/platform/service-agent.ts` provides internal coding-agent preparation of
  services and reproducible commands without imposing a response schema.
- `src/platform/server.ts` serves the static developer site. It exposes no local
  workspace execution or agent registration API.
- `src/hosting/service-workspace.ts` stages execution in a fresh Vercel Sandbox,
  enforces deadlines and egress policy, captures file snapshots for persistence,
  and stops the sandbox. It does not translate service traffic.
- `src/service/server.ts` provides account-scoped `/v1` workspaces. Its durable
  store reserves credits and idempotency keys before allocating capacity.
  Cancellation, shutdown, and crash recovery preserve evidence and prevent
  duplicate allocations. `/v1/workspaces/:id/files` supports file inspection.
- `web/services.*` supplies one platform UI for uploaded files, preparation,
  generated-file inspection, native execution, and output. The deployment supplies
  its sole endpoint and authentication configuration.
- The Python helper provides the same hosted workspace operations to coding agents.

The static site is built to `dist/`. Execution requires a separately deployed,
single persistent control plane and the `dist-service-workspace/` artifact. The
public site currently has no configured execution backend. See [hosting](hosting.md)
and [execution boundaries](service-boundary.md).

JSON serializes management metadata and persisted state. Binary uploads use base64
and are restored byte for byte, preserving executable metadata. Native service
payloads are unchanged. Process exit codes establish execution results; service
fidelity requires assertions in the actual clients and tests.

The managed ledger is version 3. Version 2 native-workspace ledgers migrate without
erasing retained evidence; unpriced legacy periods are conservatively exhausted.
Unsupported ledgers are rejected unchanged. Internal operation snapshots remain
for persistence and replay. Public workspace export routes are retired.
