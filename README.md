# Xentropy

Explore runnable gRPC checkout and asynchronous order-recovery examples at `/demo`.
Follow [the workflow tutorial](docs/workflow-demos.md) to run a baseline, prepare a
replacement dependency, and inspect real test results. The introductory browser
simulation remains available separately on that page. The product site,
workspace editor, and readable `/docs` share navigation and global design tokens.
See [the shared UI guide](docs/design-system.md) for component conventions.

Simulate services and test a complete workflow with a generic coding agent.
Provide instructions, docs, code, and existing clients. The agent prepares
ordinary runnable software; tests communicate through its native interfaces,
including REST, RPC, CBOR, text, and binary formats. No input/output contract or
service-payload conversion is required.

## Build on Xentropy

Open `/services`, sign in, and describe the missing service or workflow. Upload
its instructions, source, fixtures, and existing tests. Create a workspace,
prepare the missing implementation when preparation is enabled, inspect the files,
and run the native tests on the platform. Existing executable code can run without
preparation. The default command is `sh run.sh`; Run uses no model.

The browser uses one platform endpoint configured by the deployment. It supports
Clerk sign-in, account creation, profile management, and sign-out. Each account
has separate workspace history and credits. Selected file bytes are uploaded;
services and native clients run together in fresh Vercel Sandboxes. Files and
output persist, while VM processes do not. Activity provides account-wide or
workspace-specific run history, actual pass/failure analytics, timestamped stream
logs, and immutable input/result file inspection. Configure `DATABASE_URL` to retain
that evidence in Neon/PostgreSQL. Each operation has a four-minute
budget and no persistent public service ports.

The [astronomy checkout](/services?example=astronomy-checkout) and
[order fulfillment](/services?example=order-fulfillment) starters open as drafts.
Loading an example does not create a workspace, run code, or spend credits.

See [workspace setup and API](docs/service-workspaces.md),
[operator deployment](docs/hosting.md), [accounts and credits](docs/sandbox-service.md),
and [architecture](docs/architecture.md). The Vercel site is static: no persistent
execution backend or platform origin is deployed yet. Building this repository
does not create that API. Until an operator configures it, the site shows execution
as unavailable. Production execution also requires matching production Clerk keys
on the website and backend.

## Free hosted subscription

Clerk users and invited legacy accounts have an active **free subscription: $0/month, including $5 in
simulation credits each month**. No card is required and there is no automatic
overage. Credits reset each UTC calendar month without rollover; execution pauses
when the next operation exceeds the remaining balance.

The operator configures fixed Xentropy credit prices for Prepare per approved
model and for Run, which uses no model. `GET /v1/plans` publishes those prices;
`GET /v1/subscription` reports the account balance and reset time. Admitted failed
or indeterminate attempts consume the reserved credits. Invalid requests and
matching retained replays consume no additional credits. Shared worker capacity
remains an execution constraint. Paid subscriptions are coming soon.

Our own platform workload passed through the credit-backed API and a real Vercel
Sandbox on 2026-10-06, including native client assertions, an injected regression,
confirmed cleanup, and a matching replay without another charge. It used supplied
code and no model inference. See the [live evidence](docs/evidence/platform-dogfood-2026-10-06.json)
and [focused roadmap](docs/managed-wedge-roadmap.md). An actual missing-dependency
comparative pilot and independent user reuse remain pending.

GitHub Actions can repeat this check with the **Own platform through hosted
Xentropy** workflow. Configure its three Vercel repository secrets, verify one
manual run on `main`, then opt in to automatic runs for relevant changes with
`XENTROPY_PLATFORM_DOGFOOD_ENABLED=true`. See [CI setup](docs/managed-wedge-roadmap.md#github-ci).

## Agent integration

Use the bundled [agent skill](skills/xentropy-workflows/SKILL.md) and Python helper.
Set `XENTROPY_SERVICE_URL`, pass `--base-url`, or use a saved connection. An agent
runs `register --name NAME --scope workspaces:write --scope workspaces:run`, gives
the approval link/code to its human principal, then runs `auth-status --wait`.
The human signs in and approves a subset of permissions for 1–30 days. Access is
revocable in the account's **Agent access** panel; read permission includes all
account workspaces and history. Add `workspaces:prepare` only for preparation.

The helper keeps its locally generated secret in an owner-only file; registration
sends only a hash. Each agent gets a separate identity tied to the principal's
account and subscription. Workflow history records who initiated each operation.
The helper supports creation, preparation, execution, cancellation, file inspection,
credits, usage, history, logs, and analytics. `connect` remains compatible with
existing human sessions and operator credentials. Management metadata uses JSON;
the services' native protocols remain unchanged. The agent workflow passed a
[real-service checkout test](docs/evidence/agent-workflow-live-2026-10-08.json) with
Neon, AI Gateway, and Vercel Sandboxes; its control plane and verified human
identity were local fixtures. The public site still needs a persistent backend.

## Agent evaluation benchmark

The [service fidelity benchmark](benchmarks/service-fidelity/README.md) compares
Codex, Eve and imported implementations using 28 stateful workflows from pinned
Valkey and NATS regression suites. It includes real-service positive controls,
deliberate fault controls, isolated grading, repeated trials and retained failures.
See [dataset research](benchmarks/service-fidelity/RESEARCH.md) for complementary
benchmarks and the limits of this initial service-subset track.

## Contributor development

These commands build and verify the repository. `npm start` serves the static
developer site at `http://127.0.0.1:4317`; it has no local workspace execution API
or agent registration. Configure a service endpoint and authentication explicitly
to test hosted operations. See [operator setup](docs/hosting.md).

```sh
npm ci
npm start
```

```sh
npm run check
npm test
python3 -B -m unittest discover -s test -p 'agent_helper_test.py'
npm run build
npm run test:ui
```

The production build stages `dist-service-workspace/` and the static site in
`dist/`. Live checks are separate: `npm run test:service-live` uses Codex;
`npm run test:service-hosted-live` uses paid sandbox capacity. See the workspace
guide for their credentials and limits.

This platform has one generic execution model. The schema-based flow builder,
component invocation APIs, automatic real-to-simulated fallback, and old core
packages have been removed. The managed credit ledger migrates version 2 native
workspace records to version 3.
Calendar months containing unpriced legacy operations conservatively use the
full included balance; the next UTC month resets normally. Older component-ledger
formats are rejected without modification; use a new data directory for those.
Legacy local helper credentials require a new config path and a fresh hosted
connection. Existing hosted helper configs remain supported.
The retired local management API, registration, and workspace export routes have
no compatibility adapter.
