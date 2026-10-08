# Service workspaces

A service workspace contains instructions, files, and a command. Use Xentropy to
prepare an unavailable dependency and run existing clients and end-to-end tests
against it. The coding agent reads and writes ordinary files. Native processes
exchange their own requests and responses; Xentropy does not translate payloads.

## Start from instructions and files

Open `/services` and choose **Create account**, or **Sign in** if you already have
an account. Account access stays above the workspace editor; the site header also
provides **Sign in** and **Get started** links. Xentropy loads your workspaces
automatically after authentication. The public static site does not yet have a
deployed execution backend, so execution remains unavailable until that endpoint is configured.
See [deployment status](hosting.md). There is no local execution fallback.

1. Give the workspace a name and describe the behavior and test task. Include
   routes or protocols, dependency expectations, and the existing client or test
   command when known.
2. Add the source, documents, fixtures, and tests with **Add files**, **Add folder**,
   or drag-and-drop. Files are uploaded when you create the workspace.
3. Create the workspace. If the dependency is missing, choose an available model
   and prepare its implementation. Review the quoted credits before preparation.
4. Inspect the generated files and preparation output in the workspace.
5. Run the workspace and inspect its separate execution result and test output.
   Preparation completion does not mean the tests passed.

If supplied files already run, set an existing launch command and skip preparation.
Commands are executable/argument arrays such as `["sh", "run.sh"]`; the default is
`sh run.sh`. The command should install dependencies, start its services, exercise
the native client, and exit with the test status. A zero exit code produces
`passed`; a nonzero exit produces `failed`. Behavioral success depends on your
assertions. Persistent processes and arbitrary public service ports are not offered.

The [astronomy checkout](/services?example=astronomy-checkout) and
[order fulfillment](/services?example=order-fulfillment) examples load reviewed
starter files into a draft. Loading a starter does not create a workspace, start
preparation, run code, or spend credits. Follow the [workflow tutorial](workflow-demos.md).

## Files and drafts

Files retain their native bytes: source, Markdown, PDF, office documents, images,
archives, audio/video, and binary fixtures have no MIME or extension allowlist.
Whether an agent can interpret a format depends on its available tools.

Upload limits are 500 files, 8 MiB decoded total, 256 KiB typed instructions, and
16 MiB per management request. Folder contents become the workspace root and
nested paths are preserved. Intake skips common credential locations and
dependency caches and reports skipped entries. `.git`/`.codex` paths, traversal,
symlinks, and special filesystem entries cannot be uploaded.

Draft instructions, selected file bytes, and launch commands are saved in the
browser until cleared. Editing a draft does not upload it. Creating a workspace
sends those selected files to your account on the platform. Credentials are not
saved with drafts. Inspect retained uploaded and generated files in the workspace
or through its `files` API; there is no workspace JSON import/export handoff.

## Account and execution

With Clerk configured, use the account card above the editor to sign in or create
an account. Once signed in, use its account menu to manage your profile or sign out. The browser obtains a current session token for
each API request, verifies the service advertises the matching Clerk instance,
and clears private account records when the signed-in user changes. Deployments
without Clerk can accept an operator-issued account credential at the same fixed
endpoint. Missing endpoint or authentication configuration leaves execution
unavailable; users do not select a runtime.

Each **Prepare** or **Run** starts a fresh Vercel Sandbox microVM with a 240-second
provisioning/execution budget and up to 30 seconds for independent cleanup.
Uploaded and generated files persist in the account's control-plane storage;
running processes, dependency directories, and caches do not. Install dependencies
in the launch command so each VM can reproduce the environment. Stop uncertainty
is reported as `cleanup: "unconfirmed"`. Model choices and preparation availability
come from service capabilities. Existing code can run when preparation is disabled.

Accounts have a free subscription at $0/month, including $5 in simulation credits
each UTC calendar month, without rollover or automatic overage. Prepare reserves
the fixed credit price for its approved model. Run reserves a fixed price and uses
no model. Prices are published by `GET /v1/plans`; execution pauses when the next
operation exceeds the remaining credits. Shared worker capacity also limits
execution. See [credit semantics](sandbox-service.md).

Every admitted attempt consumes its reserved credits, including failures and
indeterminate outcomes. Creating, reading, inspecting files, and cancelling do
not start a charged operation. Invalid requests and matching retained replays add
no charge. After an ambiguous connection failure, use **Recover last request**
with the original operation key to retrieve the evidence without another worker
or charge.

## Hosted API

Authenticated routes use `Authorization: Bearer SESSION_JWT` with Clerk, or an
operator-issued account credential on deployments without Clerk. A Clerk backend
verifies the signature, expiry, issuer, and exact authorized frontend origin
(`azp`), and binds the account to the Clerk issuer and user ID. It rejects operator
keys in this mode. Accounts cannot list or access one another's workspaces.

| Request | Result |
| --- | --- |
| `GET /v1/capabilities` | Configured authentication, limits, model choices, and preparation availability |
| `GET /v1/workspaces` | Account workspace records |
| `POST /v1/workspaces` | Create from `{name, instructions, files, command?}`; returns 201 |
| `GET /v1/workspaces/:id` | State, command, output, error, and timestamps |
| `GET /v1/workspaces/:id/files` | `{files: ServiceWorkspaceFile[]}` for inspection |
| `POST /v1/workspaces/:id/prepare` | Prepare with `{model, creditRateVersion?}` |
| `POST /v1/workspaces/:id/run` | Run with `{creditRateVersion?}` |
| `POST /v1/workspaces/:id/cancel` | Cancel an active operation |
| `GET /v1/plans` | Configured operation credit prices |
| `GET /v1/subscription` | Account subscription, balance, and reset time |
| `GET /v1/usage` | Operation history and charges |
| `GET /v1/runs` | Account history; `limit`, `before`, `workspaceId`, `operation`, and `outcome` filters |
| `GET /v1/runs/:id` | Historical input/result files, version, outcome, logs, lifecycle events, and credits |
| `GET /v1/analytics` | Actual run outcomes, duration, credits, workspace comparison, and daily counts; `days=30` or `all`, optional `workspaceId` |

Files use `{path, content, encoding: "base64", executable?}`; UTF-8 content may use
`utf8` or omit encoding. The `files` response preserves content, encoding, and
executable metadata. It contains no workspace wrapper. The former `/export` route
is retired and returns 404.

Workspace states are `draft`, `preparing`, `ready`, `running`, `passed`, `failed`,
and `cancelled`. Poll a record for progress. Prepare and Run wait synchronously
and return `{callId, replayed, record, spec, hosting, charge}`. The result snapshot
supports persistence and retained replay; it does not introduce a user export flow.
Both operations require an 8–128 character `Idempotency-Key`. Use the operation's
64-character lowercase hexadecimal `rateVersion` from plans or capabilities as
`creditRateVersion` to require a quoted price. A stale quote returns 409
`credit_price_changed` before admission. The browser refreshes prices before each
fresh operation and shows the returned charge. Recovery keeps the original
request, price version, and operation result even if the workspace later changes.

## Coding agents

The Python helper uses the same hosted API. Configure the platform URL explicitly
with `XENTROPY_SERVICE_URL`, `--base-url`, or a saved connection:

```sh
python3 xentropy_agent.py --base-url https://PLATFORM_ORIGIN discover
python3 xentropy_agent.py --base-url https://PLATFORM_ORIGIN register --name workflow-agent --scope workspaces:write --scope workspaces:run --scope workspaces:prepare
python3 xentropy_agent.py auth-status --wait
python3 xentropy_agent.py create --name "Native workflow" --instructions instructions.md --directory ./context --command sh run.sh
python3 xentropy_agent.py plans
python3 xentropy_agent.py prepare WORKSPACE_ID --model APPROVED_MODEL --credit-rate-version QUOTED_PREPARE_RATE
python3 xentropy_agent.py run WORKSPACE_ID --credit-rate-version QUOTED_RUN_RATE
python3 xentropy_agent.py files WORKSPACE_ID
```

The agent gives the returned approval link and code to its human principal.
They sign in, review requested permissions, choose 1–30 days of access, and approve
or deny. Read access is required and includes all their account's workspaces,
files, logs, and history. Create, Run, and Prepare each need the corresponding
scope; Run and Prepare can consume the principal's credits. Request only needed
permissions. The agent name is self-reported; approval requires human review.

`register` creates an owner-only, origin-bound credential locally and sends only
its SHA-256 hash. Pending agents cannot access account data. Approval requests
expire in ten minutes. Credentials expire or can be revoked from **Agent access**;
revocation stops new requests, including retained replays. It preserves history
and does not cancel an already admitted job; cancel active work separately.
`create` uploads selected file bytes. `connect` still imports approved agent
credentials, human Clerk session JWTs, or operator credentials where supported,
through a secure environment or hidden prompt. It never accepts a Clerk secret
as a user credential and cannot refresh human JWTs. Use separate configs for each
agent/account. Each operation retains its initiating actor and workspace creator.

Prepare and Run print their recovery key before submission. Read `plans` for the
selected operation's `rateVersion` and pass it as `--credit-rate-version` to require
that quoted price. If the outcome is unknown, repeat the original operation and
parameters with `--idempotency-key SAME_KEY`; the helper never
retries automatically. Read [the agent API](/docs/api-reference) for all commands.

## Run history and analytics

The **Activity** section shows all your workspaces or one selected workspace.
Choose the last 30 days or all time for analytics, then inspect preparation and
run attempts with outcome filters and pagination. Each detail view keeps its
original input hash, instructions, command, input/result files, credits, model
usage when reported, output, and admission/terminal events. Inspecting a historical
file never replaces the current workspace or browser draft.

New native command runs retain timestamped stdout and stderr entries. Preparation
can retain agent-summary entries when the executor provides them. These are captured
output chunks and operation events; arbitrary scripts do not automatically provide
named workflow-step traces. Console text is bounded to 64 KiB and stream logs to
64 KiB of text and 256 entries. Truncation is shown explicitly. Older operations
show missing versions, timestamps, or retention details as unknown.

The pass rate is passed runs divided by passed plus failed runs. Preparations,
cancelled, running, indeterminate, and unknown outcomes are excluded from that
rate. Average duration uses run attempts with a recorded duration. Credit totals
include both preparation and run admissions; missing historical prices are counted
separately. A completed API request can contain a failed workflow and is counted
using its actual result. Activity clears when the account disconnects or changes.

## Operator configuration

Run one persistent managed control plane using `npm run build` then
`npm run start:service`. Follow [account setup](sandbox-service.md); give the
process one durable `XENTROPY_SERVICE_DATA_DIR`. Do not run multiple replicas or
place its ledger in a stateless function. Configure these environment variables
through the deployment's secret/configuration store:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Private Neon/PostgreSQL connection; enables durable account/workspace/run storage |
| `DATABASE_URL_UNPOOLED` | Optional direct connection override; takes precedence over `DATABASE_URL` |
| `XENTROPY_SERVICE_DATABASE_SCHEMA` | Optional isolated database schema; defaults to `xentropy` |
| `XENTROPY_HOSTED_SANDBOX=vercel` | Select sandbox provider |
| `XENTROPY_SERVICE_WORKSPACES=1` | Enable hosted generic execution |
| `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Complete external-host Sandbox authentication; Vercel-hosted environments may instead use `VERCEL_OIDC_TOKEN` |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk instance for static UI and fallback backend publishable key |
| `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Matching backend Clerk instance; secret is server-only |
| `XENTROPY_CLERK_AUTHORIZED_PARTIES` | Exact frontend origins accepted in Clerk session `azp`; defaults to browser origins |
| `XENTROPY_AGENT_APPROVAL_ORIGIN` | Exact HTTPS frontend origin for human agent approval; must match a permitted browser origin and Clerk authorized party |
| `CLERK_JWT_KEY` | Optional Clerk public verification key for backend |
| `NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` | The single platform endpoint embedded in the static UI; must identify an actually deployed backend |
| `XENTROPY_SERVICE_BROWSER_ORIGINS` | Comma-separated exact HTTPS page origins; no wildcard |
| `XENTROPY_SERVICE_ALLOW_LOCAL_ORIGINS=1` | Development-only permission to include HTTP loopback page origins |
| `XENTROPY_SERVICE_DOMAINS` | Optional exact public outbound hostnames; npm/PyPI registries are already allowed |
| `XENTROPY_SERVICE_AGENT` | `eve` (default) or explicit legacy `codex` |
| `AI_GATEWAY_API_KEY` | Operator-owned Vercel AI Gateway access for Eve |
| `XENTROPY_EVE_MODEL` | Eve default: `zai/glm-5.3-flash` |
| `CODEX_API_KEY`, `CODEX_MODEL` | Model access/default for the explicit Codex provider |
| `XENTROPY_SERVICE_MODELS` | Override the approved preparation-model list |
| `XENTROPY_SERVICE_MODEL_CREDIT_RATES` | JSON mapping approved Prepare models to positive integer micro-USD operation prices |
| `XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD` | Positive integer micro-USD Run operation price; Run uses no model |
| `XENTROPY_SERVICE_TRUSTED_PREPARATION=1` | Explicitly enable model access for trusted preparation code; defaults off |

Include `dist-service-workspace/` in the deployment (`npm run build:service-workspaces`
stages it). Configure the HTTPS proxy for a 16 MiB body and at least a
300-second request timeout. Capabilities are configuration status, not a live
provider health check. No endpoint or deployment is created by changing these flags.

Eve runs on the control plane using the same pinned agent as the service-fidelity
benchmark. Install it with `npm run setup:eve` and include
`benchmarks/service-fidelity/adapters/eve/` plus its dependencies in the deployment.
Its single shell tool executes as the unprivileged `nobody` user in `/candidate`.
The Gateway key and Sandbox credential never enter guest files or environment.
There is no model endpoint in the default Eve guest network policy. The trusted
collector stops candidate processes before collecting byte-preserving snapshots for workspace persistence.
Run receives no model authorization and uses a separate fresh VM.

Private traces persist under `XENTROPY_SERVICE_DATA_DIR/eve-traces/`. Preparation
results and `/v1/usage` include reported usage, model provenance and an opaque
`traceId`; filesystem paths and trace contents are not public API fields. Each
trace folder includes viewer-compatible JSONL, captured Eve events and a hashed
manifest. Traces may contain uploaded workspace content; protect the data volume.
Import `viewer.jsonl` into [the agent trace viewer](https://shekkizh.com/tools/agent-trace).
No public trace upload is automatic.

The explicit Codex option retains its egress authorization broker: guest code can
invoke its allowed Responses routes under operator funding. Eve limits model
calls and session tokens in its host agent, while fixed Xentropy credits remain
operation prices rather than supplier currency caps. Preparation remains an
operator opt-in for invited trusted workspaces. Existing-code execution works
without preparation access or a model key.

The preparation agent uses the disposable VM as its isolation boundary; it does
not start a second OS sandbox inside that VM. This is operator-controlled runtime configuration,
not an option accepted from uploaded files or API callers.

## Contributor verification

These repository checks exercise internal components; they are not customer local execution flows.
Run `npm test` and `npm run test:ui` for deterministic runtime, intake, process
cleanup, and browser regressions. `npm run test:service-live` uses your Codex
login to prepare a small service from a Markdown spec, verifies that the supplied
client stays unchanged, and runs native REST and CBOR calls. It saves the actual
result in `artifacts/service-live.json`; it is a live model call, separate from
the standard validation suite.

`npm run test:service-hosted-live` checks a supplied native workflow in real
Vercel Sandbox capacity using operator credentials. Set
`XENTROPY_HOSTED_LIVE_PREPARE=1`, `XENTROPY_SERVICE_TRUSTED_PREPARATION=1`, and
`CODEX_MODEL` to include one live preparation and one run in separate hosted sandboxes.
The script allocates at most three VMs, checks that the existing client remains
unchanged, requires confirmed cleanup, and writes sanitized results to
`artifacts/service-hosted-live.json`. This validation consumes provider capacity;
it is separate from `npm test` and does not deploy a public endpoint.
