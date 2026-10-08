# Execution boundaries

A workspace contains instructions, files, and a native command. The coding agent
prepares ordinary executable software. Existing clients talk directly to that
software using their own protocol. State and concurrency semantics come from the
implementation and tests, not a platform response generator.

Preparation and execution use a fresh Vercel Sandbox each time, with a
240-second provisioning/execution budget and up to 30 seconds for independent
cleanup. The VM is the isolation boundary for hosted Codex. The service and client
run together; persistent processes and arbitrary public ports are not offered.
Workspace files and evidence persist in the account's control-plane storage.

Eve preparation runs its agent on the control plane and executes its shell tool
as an unprivileged user in the sandbox. The operator's Gateway and Sandbox
credentials never enter guest files or environment. The explicit Codex option
uses an egress broker for approved model routes; trusted guest code can invoke
those routes under operator funding. Preparation is disabled by default and is
an operator opt-in for trusted workspaces. Fixed Xentropy operation credits do
not establish a supplier spending ceiling. Supplied-code Run receives no model
authorization.

Retain deadlines, native protocol assertions, output and file validation,
authorization, idempotency, durable credit reservations, crash recovery, and confirmed
cleanup. These are execution guarantees. There is no automatic protocol conversion,
real-to-simulated fallback, or alternate schema-based execution path.

The free subscription includes $5 in Xentropy simulation credits each UTC calendar
month, without rollover or automatic overage. Prepare and Run reserve their fixed
operation price before allocating a worker. Admitted failures and indeterminate
outcomes keep that charge; invalid requests and matching retained replays add no
charge. These credits bound the account's Xentropy entitlement, not the provider's
invoice. The ledger retains the tariff version and original month with each
operation. See [subscription and credit semantics](sandbox-service.md).
