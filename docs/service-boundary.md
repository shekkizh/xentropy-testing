# Execution boundaries

A workspace contains instructions, files, and a native command. The coding agent
prepares ordinary executable software. Existing clients talk directly to that
software using their own protocol. State and concurrency semantics come from the
implementation and tests, not a platform response generator.

Local preparation uses Codex's workspace-write isolation and a temporary Codex
home containing only the required CLI authentication. Local workspaces retain canonical directory and context paths only. Preparation
works in the existing directory and can change its files; selected external paths
are context references. Local Run executes trusted
code with local network access, under a process-group deadline and cancellation.
It can host a foreground service until cancelled or its 30-minute limit expires.

Remote preparation and execution use a fresh Vercel Sandbox each time, with a
240-second provisioning/execution budget and up to 30 seconds for independent
cleanup. The VM is the isolation boundary for hosted Codex. The service and client
run together; persistent processes and arbitrary public ports are not offered.
Remote workspace files and evidence persist in the account's control-plane storage.

Remote model authorization is injected by the provider's egress broker, never
copied into guest files or environment. Preparation is disabled by default.
Trusted guest code can invoke the approved provider routes under operator funding;
requested-model selection and operation quotas do not enforce per-request token
or currency budgets. Untrusted public preparation requires an enforcing relay.
Supplied-code Run receives no model authorization.

Retain deadlines, native protocol assertions, output and file validation,
authorization, idempotency, usage reservations, crash recovery, and confirmed
cleanup. These are execution guarantees. There is no automatic protocol conversion,
real-to-simulated fallback, or alternate schema-based execution path.
