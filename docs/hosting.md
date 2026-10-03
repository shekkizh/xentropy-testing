# Hosting and access

Every simulation runs through the same `@xentropy/core` Codex SDK/CLI adapter.
Hosting supplies the machine and lifecycle; it does not supply an alternative
agent framework or per-service system prompts. The component's contract and
selected context determine its behavior.

## Supported paths

| Path | Authentication | Execution | Current verification |
| --- | --- | --- | --- |
| Local Codex | Existing Codex CLI login | Restricted Codex process and fresh workspace per component | Checkout and infrastructure live suites passed |
| Local ChatGPT connection | User grants ChatGPT-plan usage | Codex app-server with the same component contract | Authorization boundary tests; full browser OAuth inference not independently verified |
| Optional hosted Codex | Explicit operator-provided `CODEX_API_KEY`; Vercel project credentials | Same compiled core inside a fresh Vercel Sandbox per workflow | Lifecycle transport tests and real local worker test; no remote sandbox launch verified |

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

## Adoption and future billing

There is no checkout, subscription enforcement, or billing logic. Local
`GET /api/usage` reports counts for the retained 100 runs and registered local
agents. Hosted operations emit metadata-only registration/run events to the
operator's Vercel logs: opaque actor and run IDs, selected model, modes, outcomes,
fallback count, available token usage, and cleanup status. Contract text, inputs,
outputs, credentials, and agent names are excluded from those events. Missing
usage remains unknown.

These events establish measurement points for adoption and future metering;
they are not a durable cross-user analytics database or billing ledger. Add a
persistent event sink and account-level quotas before opening hosted execution
broadly. Keep that commercial layer outside the minimal core package.
