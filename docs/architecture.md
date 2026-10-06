# Architecture

The platform has one execution model: instructions and files become a runnable
workspace, optionally prepared by a coding agent. Users supply existing clients,
tests, native protocols, and dependencies. They do not define platform-specific
input/output schemas or step graphs.

- `src/platform/service-workspaces.ts` validates remote file intake or local path references, persists workspace metadata,
  executes commands, records output, and stops process groups on cancellation.
- `src/platform/service-agent.ts` uses Codex coding tools to read context, implement
  services, and prepare a reproducible command. It does not impose a response schema.
- `src/platform/server.ts` serves the local UI and authenticated management API.
  Local preparation uses Codex CLI login; execution uses trusted local processes
  in the original working directory. Local input contents are never copied.
- `src/hosting/service-workspace.ts` stages the same manager and agent in a fresh
  Vercel Sandbox, enforces its deadline and egress policy, exports files, and stops
  the sandbox. No service traffic is translated by the control plane.
- `src/service/server.ts` provides account-scoped remote workspaces. The durable
  store reserves usage and idempotency keys before allocating capacity. Cancellation,
  shutdown, and crash recovery retain evidence and prevent duplicate allocations.
- `web/services.*` supplies one instructions-and-files UI with local and remote
  connections, drag-and-drop intake, generated-file inspection, and output.
- The Python helper provides the same workspace operations to coding agents.

The static site is built to `dist/`. Hosted execution needs a separately deployed,
single persistent control plane and the `dist-service-workspace/` artifact. See
[hosting](hosting.md) and [execution boundaries](service-boundary.md).

JSON is a metadata serialization format in the management API and persisted state.
Remote binary uploads use base64 and are restored byte for byte. It does not constrain
service payloads. A passing process reports an exit code; service fidelity requires
assertions in the user's actual clients/tests.

The current managed ledger is version 3. Version 2 native-workspace ledgers migrate
without erasing retained evidence; unpriced legacy periods are conservatively
exhausted. Unsupported ledgers are rejected unchanged.
There is no structured-component catalog, schema executor, fallback mode, duplicate
core package, or old hosted gateway in this platform.
