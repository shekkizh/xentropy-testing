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

## Local setup

```sh
npm ci
npx codex login
npm start
```

Open `http://127.0.0.1:4317`. Describe the task, enter the existing working
directory and any additional context paths, and create a workspace. Local setup
stores paths only: no inputs are copied or uploaded. Preparation edits the original
working directory; Run uses the current files there. Prepare with Codex, inspect the generated files, then run. Existing
code can run directly with its own command. The default entrypoint is `sh run.sh`.
Set `CODEX_MODEL` to suggest a preparation model. Run uses no model.

Local execution runs trusted code on this machine. Local preparation uses the
machine's Codex CLI authentication in an isolated temporary Codex home. The
local platform does not use Clerk; remote accounts sign in separately.

## Remote execution

The remote workspace page supports Clerk sign-in, account creation, profile
management, and sign-out. It connects to an operator-provided HTTPS runtime with
verified short-lived session tokens. Each Clerk user has a separate persisted
account, workspace history, and credit balance. Remote setup
accepts drag-and-drop files and folders of any regular file type, preserving bytes.
It uploads instructions and files and runs the service and native client together in a fresh
Vercel Sandbox. Files and output persist; VM processes do not. Hosted execution
is bounded to four minutes, with no persistent public service ports.

See [workspace setup and API](docs/service-workspaces.md),
[operator deployment](docs/hosting.md), [account setup](docs/sandbox-service.md),
and [architecture](docs/architecture.md). The Vercel site is static: Clerk and Gateway
keys are configured, but no persistent execution backend or default runtime origin
is deployed yet. Building this repository does not create that API. Production
sign-in also needs a production Clerk instance; the current keys are development keys.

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
One command family manages native workspaces locally or with `--remote`:
`create`, `list`, `prepare`, `run`, `status`, `cancel`, and `export`.
The helper references local paths by default and packages file bytes only with `--remote`. Management metadata uses JSON;
the services' protocols remain unchanged.

## Agent evaluation benchmark

The [service fidelity benchmark](benchmarks/service-fidelity/README.md) compares
Codex, Eve and imported implementations using 28 stateful workflows from pinned
Valkey and NATS regression suites. It includes real-service positive controls,
deliberate fault controls, isolated grading, repeated trials and retained failures.
See [dataset research](benchmarks/service-fidelity/RESEARCH.md) for complementary
benchmarks and the limits of this initial service-subset track.

## Development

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
Old helper credentials
likewise require a new config path (and a new local registration name, or revoke
the old registration first). No compatibility adapter for the removed execution
paths is provided.
