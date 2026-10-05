# Architecture and implementation plan

Xentropy's default abstraction is a service workspace: a generic coding agent,
ordinary instructions and context files, and runnable software. The agent prepares
an implementation of the missing service or component. Existing clients and tests
communicate with that implementation through its native interface. Input/output
schemas and JSON payloads are optional application choices.

## Intended user workflow

1. Describe the service behavior and testing task, and attach selected docs,
   code, configuration, fixtures, or existing tests in `/services`.
2. Create a local workspace and choose a model. Preparation gives Codex access
   to those files and asks it to produce runnable software and a `run.sh` command.
3. Inspect the resulting files and output. Run the command to start a service or
   execute the user's existing test workflow.
4. Connect clients directly using the protocol the software implements. REST
   methods, request headers, RPC framing, and CBOR or other binary content are
   handled by that software, without a JSON payload proxy.
5. Observe logs and process status, cancel running services, and export the files
   for review or reuse. Judge behavior with the tests' assertions.

The `/api/service-workspaces` control API packages files and metadata in JSON;
base64 encoding preserves binary bytes during transfer. It does not define a
service's request or response shape. Preparation and execution are distinct:
`ready` means code was prepared, while `passed` means the command exited zero.
Neither alone establishes general service fidelity.

The local manager persists workspace files and records, captures bounded output,
and owns the process lifecycle and cancellation. Running a workspace executes
trusted local code with local network access; it is not an OS isolation boundary.
The setup agent's workspace and runtime policies are separate from the older
read-only response simulator. See [service workspaces](service-workspaces.md) for
the supported flow, API, and limits.

The browser page can draft and export while disconnected, accept files or folders
by drag-and-drop, and connect an operator-configured hosted runtime. Generic
hosted operations run service and client code together in a fresh microVM for up
to four minutes. The managed control plane retains account-scoped artifacts and
shares durable admission quotas/idempotency with component calls. It exposes no
persistent public process or native port. Hosted preparation separately requires
an operator opt-in for trusted code; running supplied code requires no model key.
The [service guide](service-workspaces.md#hosted-execution) documents these limits
and the distinction between operation quotas and model spending authority.

## Existing contract workflow compatibility

`/builder`, the public `@xentropy/core` package, and the hosted adapter retain the
versioned `xentropy-workspace` format. That path models stateless JSON operations,
validates input/output schemas, and connects top-level JSON fields. It remains
useful for existing examples and users who explicitly want those contracts. It is
not the generic service boundary and must not impose schemas on the service
workspace path. The following history and implementation details describe that
compatibility path.

## Reviewed baseline and resulting scope

The repository already contained a component loader, a Codex simulator, routing
between real and simulated execution, a sequential workflow engine, and a local
editing platform. Its starter only chained inventory into shipping. The deployed
Vercel application returned HTTP 500 during the initial review, and the default
test command required live inference. That made it difficult to distinguish a
working core, a model-dependent demonstration, and a deployable website.

The earlier contract implementation expanded the demonstration to inventory, pricing, shipping,
and checkout; adds reusable success, failure, and replacement experiments;
separates deterministic tests from live validation; and uses a static website to
show recorded execution evidence. The local runtime remains responsible for
actual Codex calls and connections to developer services. A live report's
`passed` flag and individual traces are the evidence for that execution; the
architecture itself does not establish that any particular live run passed.

On **2026-10-03**, all five checkout workflows and the infrastructure pipeline
passed through 19 actual Codex calls using `gpt-6.1-sol`. The 34 Node tests,
seven agent-helper tests, two desktop/mobile browser tests, and website build also passed. The [published evidence](../showcase/evidence.json)
records those focused cases; broader fidelity remains an evaluation task.

## Contract component format

A component directory contains `component.json` and explicitly selected context
files. The contract declares one POST path, input schema, status-specific output
schemas, environmental scenarios, and optional real endpoint configuration.
[component.ts](https://github.com/shekkizh/xentropy-core/blob/main/src/component.ts) loads these files, enforces directory and size
boundaries, compiles schemas, and computes a revision over contract and context.

[runtime.ts](https://github.com/shekkizh/xentropy-core/blob/main/src/runtime.ts) owns the implementation switch:

1. Validate the request against the component input schema.
2. Choose `simulate`, `real`, or `auto` for this invocation.
3. Invoke the real JSON POST endpoint or the Codex simulator.
4. For auto mode, allow fallback only for configured failure classes and explicit
   `safeToFallback` permission.
5. Validate the resulting status/body pair and attach source and execution trace.

A timeout is not proof that a real write did not happen. The initial examples are
read-only quotes and availability checks; they deliberately avoid reservation,
payment, or durable order semantics. Automatic retries and simulated mutations
would need stronger idempotency and state contracts.

The `Simulator` interface accepts a loaded component, input, cancellation signal,
and optional scenario, then returns a status/body pair. Both Codex authentication
paths implement that boundary:

- **CLI mode:** `CodexSimulator` uses the official SDK/CLI with local credentials,
  `--ignore-user-config`, ephemeral threads, a temporary workspace, and restricted
  tools. `CODEX_MODEL` explicitly selects a model; otherwise the CLI uses its
  built-in default, not a personal configuration file's model.
- **ChatGPT authorization mode:** `PlanSimulator` uses app-specific account
  authorization and Codex app-server. This remains the `npm start` default;
  `npm run start:local` selects CLI mode.

Workflow expectations never enter the model prompt. Context and requests explain
software behavior; they do not grant permission to operate the host. Schema
validation checks structural correctness, while behavioral correctness needs
explicit assertions and representative live evaluations.

## Composition and observable behavior

[workflow.ts](https://github.com/shekkizh/xentropy-core/blob/main/src/workflow.ts) executes an ordered sequence. A step can bind
input fields to top-level response fields from earlier steps. It then checks
status, real/Codex source, and selected response values. Missing dependencies,
invocation failures, or assertion failures stop the run with partial results.

The starter's checkout input combines three independent upstream results:

| Checkout field | Source |
| --- | --- |
| `fulfillable` | `inventory.fulfillable` |
| `subtotalCents`, `currency` | `pricing.subtotalCents`, `pricing.currency` |
| `sku`, `shippingCents` | `shipping.sku`, `shipping.shippingCents` |

Pricing and shipping both depend on inventory in the starter, but run one after
the other. Checkout adds the quoted subtotal and shipping after stock acceptance.
Two units produce 5,000 + 700 = 5,700 cents, with no mutation or payment.

[experiments.ts](../src/experiments.ts) builds five isolated workflow definitions
from the starter. Carrier outage and stock shortage end at the expected shipping
error and explicitly omit checkout. Inventory fallback requires the real service
to be stopped and records why Codex took over. The all-simulated case proves that
the same component contracts can execute with no real dependency running.

The local platform persists workflow/run records, snapshots loaded components for
an active run, records resolved inputs and actual outputs, and exposes native and
generic HTTP APIs. The UI and coding agents share those APIs. A downloadable Codex skill-only plugin and Python helper provide agent
registration, scoped credentials, imports, model selection, and bounded run
polling. A native MCP server remains a separate adapter.

## Execution evidence and hosting

There are three distinct validation surfaces:

| Surface | What it establishes |
| --- | --- |
| Deterministic runtime/platform tests | Routing, schema enforcement, cancellation, bindings, session boundaries, persistence; controlled test doubles do not prove Codex behavior |
| Browser tests | Local UI interactions and desktop/mobile rendering; no model inference |
| Live suite | Actual HTTP component calls and Codex outputs for five concrete workflows, with trace and assertion evidence |

[The live suite](../src/e2e.ts) also probes the native inventory API and writes
`artifacts/e2e.json`. Its report retains the workflow and resolved inputs so a
reader can follow each dependency. Publishing should export only verified,
non-sensitive example evidence. The Vercel website includes a browser-local flow builder, template library,
agent resources, and recorded evidence. The optional authenticated Vercel Sandbox
API runs the same Codex core when explicitly configured; it is disabled by
default. See [hosting and access](hosting.md).

The local server remains a long-lived process because it owns account sessions,
Codex child processes, cancellable runs, and local dependency connections. The
optional hosted gateway instead creates an isolated Vercel Sandbox per workflow
and runs the same compiled Codex core there, with separate operator credentials.

## Managed component service foundation

The component routes execute the JSON contract format. The same persistent
control plane also manages generic hosted workspaces through separate
`/v1/workspaces` routes, sharing account authentication, quotas, and the call ledger.

The separate `src/service/` control plane exposes immutable component revisions
through `/v1/components/:id/revisions/:revision/invoke` and a native-shaped JSON
path. It is a long-lived Fastify process on loopback port 4318 by default.
Operators invite free accounts and rotate bearer credentials through the
account CLI; only credential hashes are persisted. Account packages and their
revision history are isolated by bearer
authentication.

The service installs a pinned prerelease as `@xentropy/service-core` and stages
it separately in `dist-service-core/` with `npm run build:service-core`. Its
[provider information boundary](service-boundary.md) belongs to this managed
component path. The local workflow platform retains its existing core dependency
and staged artifact; introducing the service does not migrate those execution
paths.

An invocation validates the input/model/scenario and idempotency key, then
atomically reserves one call against the calendar-UTC-month admission budget
and daily/minute/concurrency limits. The free pilot permits 10 calls per account
per month, 2 per day, 1 per minute, and one concurrent call; the default shared
budget is 10 calls per day and one concurrent call. Approved models are configured
by the operator through `XENTROPY_SERVICE_MODELS` or `CODEX_MODEL`; no approved
model disables invocation. Every reserved attempt consumes quota even if execution
later fails. Matching terminal replays return the retained result; in-progress
and conflicting requests return 409. The same core runs simulation only in a
fresh Vercel Sandbox microVM for each admitted component call. Real routing and
simulated state are not executed by this path. Complete packages are capped at
16 KiB and input at 8 KiB. Provisioning and execution have a 90-second total
deadline; cleanup has a separate wait of up to 30 seconds.

The owner-only JSON ledger stores component packages, reservations, terminal
responses, and metadata. An exclusive process lock admits one owner per data
directory. Graceful shutdown releases it; crash recovery requires an operator to
confirm the owner has stopped before removing the stale lock. Recovered running
calls become indeterminate with retained quota and no automatic execution retry.
This requires a persistent volume and does not support stateless serverless
instances, shared-store replicas, or durable queued execution.

`GET /v1/plans` publishes the free pilot and subscriptions **Coming soon** with a
contact link. `/v1/subscription` reports free-pilot access and quota, and
`/v1/usage` returns account-scoped metadata without payloads. Provider capacity is
operator-funded. Paid entitlements, public paid prices, payments, and
resource/token currency billing are not implemented.
This commercial control plane remains outside `@xentropy/core`. External
evaluation harnesses can use revision-pinned endpoints, but the service does not
provide an outer evaluation agent, stateful RL episodes, rewards, or a Gym API.
See [service setup and API](sandbox-service.md) and
[pricing research](sandbox-pricing-research.md).

## Contract workflow roadmap

| Phase | Deliverable and acceptance condition |
| --- | --- |
| **1. Component boundary — implemented** | One contract/context package, strict validation, native and generic APIs, real/simulate/auto routing, explicit fallback, cancellation, source/revision trace. Deterministic tests cover each boundary. |
| **2. Concrete workflow — implemented and verified for starter cases** | Four components, checkout joins three upstream outputs, five experiments, editable local UI, CLI and ChatGPT authorization paths. The 2026-10-03 CLI live report demonstrates the $57 quote, expected 503/409 outcomes, identified fallback, and all-simulated execution. This run does not independently verify the browser ChatGPT authorization path. |
| **2a. User-authored replacement workflow — implemented locally** | Create a fresh component from user-provided context, review its contract, connect a new flow, and select real/simulate/auto per step through the UI and API. Acceptance: a non-checkout flow runs fully simulated, then runs with one dependency replaced by a real endpoint using unchanged bindings and assertions. Show context provenance, contract compatibility errors, execution source, and fallback reasons. |
| **3. Reproducible evaluation — next** | Versioned test datasets, repeated live runs, schema-valid-but-wrong failure analysis, pinned model selection, cost/latency summaries, and regression comparisons tied to component revisions. Define pass rates per behavior instead of treating one successful trace as fidelity. |
| **4. Workflow extensions — after evaluation** | Nested bindings and explicit conditional edges first; then bounded parallel execution. Specify error propagation, skipped-step semantics, and cancellation before implementing each feature. Preserve the existing sequential format as a supported subset. |
| **5. Integration and state — separate opt-in extensions** | Generate agent/MCP tool adapters from contracts; add context import with provenance; add durable simulated state only with explicit state transitions, reset/isolation rules, and idempotency. Multi-user hosted workers require identity isolation, secret handling, quotas, and durable execution design. |

For the contract path, prioritize evaluation depth:
exercise boundary inputs, conflicting context, output mismatch, and upstream
failures across model runs. Extend workflow syntax only when a
concrete integration needs it. Keep production requests, simulated responses,
and recorded evidence distinguishable in every API and UI.

## Core and commercial boundary

The public [xentropy-core](https://github.com/shekkizh/xentropy-core) repository
maintains the Apache-2.0 `@xentropy/core` package. Its three runtime dependencies
cover the official Codex CLI/SDK and JSON Schema validation. The package owns
contracts, routing, workflow assertions, portable workspace loading, and a CLI
that second users can run with their own credentials. This platform installs the
package instead of maintaining core source. `npm run build:core` stages its
installed compiled modules for the hosted worker. The website, platform
credentials, registration, workspace persistence, sandbox provisioning, demos,
and usage collection remain separate. No billing is implemented.

The infrastructure starter connects S3 → EventBridge → Lambda → SQS through narrow
JSON adapter contracts, with a generic HTTP webhook also in the library. Four
actual Codex invocations passed the normal document pipeline on 2026-10-03. These
receipts are simulated responses, not evidence of AWS resource creation. A real
implementation supplies an authenticated adapter behind the same contract.
