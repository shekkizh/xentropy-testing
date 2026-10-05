# Hosting and access

Workflow simulations use the installed `@xentropy/core` Codex SDK/CLI adapter.
The managed component service stages its separate pinned core dependency as
`@xentropy/service-core`, described below.
Hosting supplies the machine and lifecycle; it does not supply an alternative
agent framework or per-service system prompts. The component's contract and
selected context determine its behavior.

## Supported paths

| Path | Authentication | Execution | Current verification |
| --- | --- | --- | --- |
| Local Codex | Existing Codex CLI login | Restricted Codex process and fresh workspace per component | Checkout and infrastructure live suites passed |
| Local ChatGPT connection | User grants ChatGPT-plan usage | Codex app-server with the same component contract | Authorization boundary tests; full browser OAuth inference not independently verified |
| Optional hosted Codex | Explicit operator-provided `CODEX_API_KEY`; Vercel project credentials | Same compiled core inside a fresh Vercel Sandbox per workflow | Lifecycle transport tests and real local worker test; no remote sandbox launch verified |
| Managed component service | Operator-provisioned account bearer; operator-owned model and Vercel credentials | Revision-pinned component endpoint; fresh Vercel Sandbox per invocation | Control-plane foundation and deterministic isolation/admission tests; no remote live launch claimed |
| Generic hosted workspace | Operator-issued account bearer; Vercel capacity; separate trusted preparation opt-in/model key | Native service and client command in a fresh VM; account-scoped files retained | Real Vercel supplied-code run, Codex preparation from Markdown, and fresh-VM generated-code run passed on 2026-10-05 with unchanged HTTP/CBOR client and confirmed cleanup |

Generic workspaces use the platform-owned `dist-service-workspace/` artifact and
`/v1/workspaces` control API. They do not use the contract core's JSON traffic
adapter. See [hosted setup and limits](service-workspaces.md#hosted-execution).
`npm run test:service-hosted-live` runs a bounded native protocol smoke against
real Sandbox capacity using explicit operator credentials; it can additionally
prepare and run a small service when a model is explicitly configured. Results
are written under `artifacts/`; executing deterministic tests alone does not
establish remote connectivity or public deployment.

OpenAI's current [ChatGPT-plan documentation](https://developers.openai.com/siwc/token-sharing-open-source)
covers open-source/locally hosted apps and directs paid or remotely hosted apps to
its access-interest process. Do not move a user's cached CLI credentials into a
shared web deployment or assume local consent authorizes hosted execution.
Local users do not need to provide an API key to Xentropy. Hosted ChatGPT-plan
support should use approved account/host delegation when access is available.

## Optional Vercel adapter

`src/hosting/vercel.ts` uses the official `@vercel/sandbox` SDK. It uploads only the
trusted built core, worker, and validated workspace data. It does not execute
uploaded repository scripts. Provisioning allows npm's registry; after dependencies
install, network access is reduced to OpenAI's API and the exact real-service
hosts approved by the operator. Private network ranges are denied. Real HTTP
calls reject redirects. Each Codex invocation additionally applies the same
restricted local sandbox policy.

A run is limited to four steps and a four-minute total deadline. Cleanup requests
stop the sandbox with a bounded wait; its service-side timeout remains a backstop.
An uncertain cleanup is recorded as `unconfirmed`, never claimed as stopped.
The synchronous alpha gateway is not a durable queue: clients should keep the
request open, and must not blindly retry an uncertain run with real side effects.
Stopping a browser request means stopping the wait, not confirming remote
cancellation. Disconnect cancellation has not been verified on Vercel; the
service-side sandbox deadline remains the reliable backstop.

The hosted gateway is off by default. To enable it deliberately, configure:

- `XENTROPY_HOSTED_SANDBOX=vercel`
- `CODEX_API_KEY`: operator-owned OpenAI key used by Codex only; never a user CLI token
- `XENTROPY_HOSTED_ACCESS_KEY`: a random secret of at least 32 characters, shared only with admitted alpha testers
- Vercel Sandbox project authentication, normally the deployment's OIDC identity
- Optional `CODEX_MODEL`: suggested default; the caller still supplies the selected model
- Optional `XENTROPY_REAL_ENDPOINTS`: comma-separated exact HTTPS adapter URLs

The public discovery route is `GET /api/hosted?route=capabilities`. It reports
availability honestly, even without configuration. Hosted registration uses
`POST /api/hosted?route=register`, `{name}`, and the `x-xentropy-invite` header.
The returned bearer credential expires after seven days; rotating the admission
secret revokes all issued credentials. `GET ...?route=models` lists the project
catalog. `POST ...?route=run` accepts `{workspace,model}` and returns a terminal
run record. The chosen model is passed unchanged; unsupported models fail visibly.
This optional API does not replace the default local helper or expose public paid
execution. Stronger per-user accounts, durable quotas and queues are needed before
removing the private-alpha admission gate.

## Managed component endpoints

The separate long-lived service starts with `npm run start:service` on
`127.0.0.1:4318`. It publishes a component's immutable contract/context revisions,
provides generic and native-shaped invocation paths, and runs simulation only in
a fresh Vercel Sandbox per admitted call. Operators invite free accounts with
`npm run service:account`; credentials are generated server-side
and stored only as hashes.

Prepare its service-only runtime with `npm run build:service-core`. This stages
the pinned prerelease installed as `@xentropy/service-core` in
`dist-service-core/`; the existing local/hosted workflow core and `build:core`
path remain separate. The [managed service information boundary](service-boundary.md)
describes what reaches its component simulator.

Set `XENTROPY_SERVICE_DATA_DIR` for the persistent ledger (default
`~/.config/xentropy-service/`). A single process owns that volume through an
exclusive lock. Account administration requires the service to be stopped.
Graceful shutdown removes `service.lock`; after a crash, confirm no process uses
the directory before an operator removes a stale lock. Recovered running calls
become indeterminate, keep their reserved quota, and are not automatically retried.
This service cannot run from an ephemeral serverless filesystem or as multiple
replicas sharing its JSON ledger.

The free pilot allows 10 calls per UTC month, 2 per day, 1 per minute, and one
concurrent call per account, within a default shared 10-call daily budget and
one concurrent call. These quotas and limits are enforced before microVM
allocation. Invocation idempotency keys replay retained terminal results
and reject active or mismatched repetitions. Failed admitted attempts consume
quota. The component path never calls a real upstream URL or shares simulated
state. Read [service setup and API](sandbox-service.md) for provisioning,
credential rotation, invocation, and recovery.

The same operator credentials and `XENTROPY_HOSTED_SANDBOX=vercel` configure the
provider. An operator-approved `XENTROPY_SERVICE_MODELS` comma-separated allowlist,
or one `CODEX_MODEL`, is also required; no approved model disables invocation.
Free-pilot packages are limited to 16 KiB and input to 8 KiB. Provisioning and
execution have a 90-second total deadline, with a separate cleanup wait of up to
30 seconds. Operator-funded provider capacity is limited.

The static website publishes `/sandbox` documentation and marks subscriptions
**Coming soon** with an inquiry link; its build does not deploy the long-lived
service. Configure persistent hosting, provider credentials, and protected
network access separately.

## Adoption and future subscriptions

Subscriptions are coming soon. There are no public paid prices, paid
entitlements, checkout, or charging integration. The managed component service
enforces invite-only free-pilot access and small admission budgets. Internal
[provider pricing research](sandbox-pricing-research.md) informs later service
design. Local
`GET /api/usage` reports counts for the retained 100 runs and registered local
agents. Hosted operations emit metadata-only registration/run events to the
operator's Vercel logs: opaque actor and run IDs, selected model, modes, outcomes,
fallback count, available token usage, and cleanup status. Contract text, inputs,
outputs, credentials, and agent names are excluded from those events. Missing
usage remains unknown.

These existing hosted-workflow events establish measurement points for adoption
and future metering; they are not a durable cross-user analytics database or
billing ledger. The new component service separately persists account admission
and execution metadata, with provider-reported token usage when available.
Neither path converts usage into currency or collects payments. Broad hosted
operation still requires measured cost, retention, durable execution design, and
a billing integration. Keep that commercial layer outside the minimal core package.
