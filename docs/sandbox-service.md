# Managed component sandbox service

Xentropy's private-alpha service publishes a contract-defined component as a
revision-pinned HTTP endpoint. Applications and external evaluation agents can
invoke that endpoint without running a local simulation process themselves. Each
admitted invocation runs the service's pinned Codex core adapter in a fresh Vercel
Sandbox microVM, validates the response against the component contract, and
retains its terminal result and usage record.

This is a runnable control-plane foundation. Remote deployment, payment
collection, and production operation are not completed by the website build.
The public `/sandbox` page documents the invite-only free pilot and marks
subscriptions **Coming soon**, with a contact link for inquiries. The existing
local workflow platform and optional hosted workflow gateway remain available.

## What the alpha provides

- Invite-only operator-provisioned free accounts with server-generated bearer
  credentials, hashed at rest.
- Account-scoped component publication, immutable revisions, and generic or
  native-shaped invocation endpoints.
- A fresh simulation sandbox per invocation; no shared simulated state or real
  component execution.
- Persistent component packages, quota reservations, execution metadata, and
  retained terminal responses in a local JSON ledger.
- Small monthly/daily/minute admission budgets, account/global concurrency
  limits, approved models, and required idempotency keys.
- Read-only capability, plan, subscription, and usage APIs.

The control plane is a long-lived Node.js/Fastify process. One process exclusively
owns its data directory. It requires a persistent writable volume; stateless
serverless deployment and multiple replicas sharing the ledger are unsupported.

## Start the control plane

Use the private platform repository with Node.js 24+ and its installed
dependencies. Prepare the trusted core artifact and provision an account while
the service is stopped:

```sh
npm ci
npm run build:service-core
npm run service:account -- create --name my-team --plan free
```

The account command prints the account ID and bearer credential. Save the
credential in your secret manager; it is displayed once and only its hash is
stored. Do not put it in a component definition, behavior document, exported
workspace, or repository.

Start the service:

```sh
npm run start:service
```

The default listener is `http://127.0.0.1:4318`. `PORT` changes the port,
`XENTROPY_SERVICE_HOST` changes the bind address, and `XENTROPY_SERVICE_DATA_DIR`
selects a persistent data directory (default `~/.config/xentropy-service/`). Use
the same data-directory setting for account administration and the service process.
Keep this directory separate from the local workflow platform's data directory.
Account administration acquires the same exclusive lock; stop the service before
creating an account or rotating a credential with the CLI. The `free` plan is the
default and the only available plan; paid plan allocation is not implemented.

An operator must configure execution before a simulation can run:

- `XENTROPY_HOSTED_SANDBOX=vercel` enables the Vercel provider.
- `CODEX_API_KEY` supplies operator-owned OpenAI model access.
- `XENTROPY_SERVICE_MODELS` supplies a comma-separated allowlist of approved
  models, or `CODEX_MODEL` supplies one approved model. A model outside the list
  cannot run. With no approved models, invocation is disabled and returns 503.
- Vercel Sandbox project authentication supplies the sandbox capacity. External
  hosts must provide `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`
  together; Vercel-hosted environments may instead supply `VERCEL_OIDC_TOKEN`.
- The service's separate staged artifact must be present;
  `npm run build:service-core` prepares `dist-service-core/` from the pinned
  prerelease dependency installed as `@xentropy/service-core`. This does not
  replace the local workflow platform's core dependency or staged artifact.

Do not copy a local user's Codex or ChatGPT cached credentials into this service.
Execution uses the operator's model access. Supply credentials through the host's
secret environment. The public capability route reports provider availability:

```sh
curl http://127.0.0.1:4318/v1/capabilities
curl http://127.0.0.1:4318/v1/plans
```

For operator-hosted access, place the process behind an authenticated TLS-capable
deployment boundary and give it durable storage. The default loopback listener
is suitable for local development. This foundation has no durable work queue or
horizontal replica coordination.

The same control plane also serves generic, file-based service workspaces at
`/v1/workspaces`. Those executions share this ledger and every admission quota,
but use their own bounded native process runtime without JSON payload schemas.
See [hosted service workspace setup](service-workspaces.md#hosted-execution) for
drag-and-drop UI intake, account-scoped API, browser origin configuration, and
the separate opt-in for trusted hosted preparation. The component API below
retains its original contract format and browser Origin rejection.

Graceful shutdown removes `service.lock`. After a crash, the store refuses to
start while that lock exists. An operator must confirm that no process is using
the data directory before removing the stale lock. On the next open, previously
running calls become `indeterminate`; their quota reservations remain and they
are not executed again automatically. Do not delete the ledger to bypass this
recovery boundary.

If an invocation ends but its terminal evidence cannot be persisted, the service
returns `result_persistence_failed` (503) and stops new admissions. Inspect the
provider evidence and repair persistent storage before recovery. The durable
reservation remains; a subsequent restart treats it as indeterminate rather
than pretending that no work ran.

## Publish a component

A component package contains a `definition` and a `documents` map. The definition
uses the same component contract as the local runtime: one JSON POST operation,
input schema, supported status-specific response schemas, explicitly selected
context files, and optional typed scenarios. Documents are selected UTF-8 text,
not executable repository code. Free-pilot schemas must be inline: regular-expression keywords, schema IDs, and references are rejected before compilation to keep validation bounded and account namespaces independent. The complete free-pilot component package,
including its contract and documents, must fit within 16 KiB.

Create `component-package.json` from an existing component:

```sh
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const base = "examples/pricing";
const definition = JSON.parse(readFileSync(`${base}/component.json`, "utf8"));
const documents = Object.fromEntries(definition.context.map(name => [
  name, readFileSync(`${base}/${name}`, "utf8")
]));
writeFileSync("component-package.json", JSON.stringify({ definition, documents }, null, 2));
'
```

Set your service origin and credential locally, then publish:

```sh
export SERVICE_URL=http://127.0.0.1:4318
# Set XENTROPY_SERVICE_TOKEN securely to the provisioned credential.

curl "$SERVICE_URL/v1/components" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary @component-package.json
```

The returned descriptor identifies the revision and its invocation endpoints.
Save that revision with your test configuration. Subsequent publication of the
same component ID can add a revision, but cannot mutate an earlier package.
Calls always name the revision explicitly. Component IDs and packages are scoped
to the authenticated account.

List components or inspect a component's latest endpoint descriptor and revision list:

```sh
curl "$SERVICE_URL/v1/components" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN"

curl "$SERVICE_URL/v1/components/pricing" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN"
```

The service runs simulation only. A real URL in a portable component contract
does not grant the hosted worker permission to call it. Use the local workflow
platform or existing explicitly approved hosted workflow path for mixed real and
simulated execution.

## Invoke the generic endpoint

Replace `REVISION` with the published revision, and choose a model from the
operator's approved allowlist:

```sh
curl "$SERVICE_URL/v1/components/pricing/revisions/$REVISION/invoke" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN" \
  -H "Idempotency-Key: pricing-case-001" \
  -H "Content-Type: application/json" \
  --data '{"input":{"sku":"WIDGET-1","quantity":2},"model":"APPROVED_MODEL"}'
```

The JSON request accepts `input`, required approved `model`, and optional `scenario`.
The input must fit within 8 KiB. A component invocation has a 90-second total
deadline for provisioning and execution; sandbox cleanup has a separate bounded
wait of up to 30 seconds.

Scenarios must exist in the published contract. An HTTP-successful generic
response includes `callId`, `replayed`, the service execution metadata,
`result: {status, body, trace}`, and sandbox hosting evidence. Check
`result.status`: a documented 404,
409, or 503 can be a valid simulated response. Authentication, admission, and
runtime errors do not claim a component response.

The provider view follows the [managed service information boundary](service-boundary.md):
operation schemas, anonymous behavior text, request input, and validated local
observations reach Codex. Scenario names/descriptions, real routing, workflow
expectations, grading feedback, and account metadata remain with the harness.

## Invoke the native-shaped endpoint

Append the contract's operation path to the native route. For the pricing example,
the operation is `/pricing/quote`:

```sh
curl "$SERVICE_URL/v1/components/pricing/revisions/$REVISION/native/pricing/quote" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN" \
  -H "Idempotency-Key: pricing-native-case-001" \
  -H "x-xentropy-model: APPROVED_MODEL" \
  -H "Content-Type: application/json" \
  --data '{"sku":"WIDGET-1","quantity":2}'
```

This route accepts the raw component input and returns the component's raw status
and body. Select the model using `x-xentropy-model` and a scenario using optional
`x-xentropy-scenario`. It uses the same validation, sandbox isolation, account
quota, and idempotency semantics as the generic route.

## Idempotency and uncertain execution

Every invocation requires an `Idempotency-Key`. Keep a key stable while retrying
the same request. Use a new key for an intentional fresh sample, even when the
component input is unchanged. Keys are 8–128 characters from letters, numbers,
`_`, `.`, `:`, and `-`, scoped to the account. Generic and native routes use the
same request identity when component ID, revision, model, scenario, and input match.

| Repeated key | Service behavior |
| --- | --- |
| Same request, retained terminal result | Returns that result without a second admission or sandbox |
| Same request, invocation still running | Returns HTTP 409; wait before checking again |
| Different revision, input, model, or scenario | Returns HTTP 409 for the mismatch |
| Invocation interrupted by control-plane restart | Records an indeterminate outcome; quota stays consumed and execution is not automatically retried |

An indeterminate outcome means the control plane cannot establish a terminal
response. A process interruption or client disconnect does not establish that the
remote microVM stopped immediately. The provider deadline remains a backstop;
cleanup uncertainty must be preserved in the execution evidence. Reissuing an
uncertain evaluation under a new key is a new admitted invocation.

Idempotency protects the retained request/result ledger. It does not establish
deterministic model output or durable state across calls.

## Free pilot, subscriptions, and usage

Subscriptions are **Coming soon**. There are no public paid prices, purchases,
paid allocations, recurring charges, token/compute billing, or overage billing.
[Contact us about your testing needs](mailto:info.detextit@gmail.com?subject=Xentropy%20sandbox%20subscription%20inquiry).
An inquiry does not activate a subscription.

Current accounts use the invite-only `free` pilot. The operator funds the small
model and sandbox capacity pool. Access remains subject to capacity and these
hard admission caps:

| Scope | Free-pilot limit |
| --- | --- |
| Account monthly calls | 10 per calendar UTC month |
| Account daily calls | 2 per calendar UTC day |
| Account minute rate | 1 admitted call in a rolling 60-second window |
| Account concurrency | 1 running call |
| Global daily calls | 10 per calendar UTC day by default |
| Global concurrency | 1 running call by default |
| Complete component package | 16 KiB, including contract and documents |
| Request input | 8 KiB |
| Provisioning + execution deadline | 90 seconds |
| Separate cleanup wait | Up to 30 seconds |

The free pilot does not promise unlimited model inference or sandbox compute.
Calls consume quota when admitted, including later provider failures, deadline
failures, or indeterminate outcomes. Invalid request input is rejected before
reservation. An identical terminal replay does not consume another call. A
quota, model-policy, or concurrency rejection does not allocate a new execution.
Account capacity remains subject to the shared global budget.

Read the account's free-pilot entitlement and usage:

```sh
curl "$SERVICE_URL/v1/subscription" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN"

curl "$SERVICE_URL/v1/usage" \
  -H "Authorization: Bearer $XENTROPY_SERVICE_TOKEN"
```

Usage records expose execution metadata rather than the component documents,
request inputs, or response bodies. The operator's retained terminal execution
data does contain request and response material; protect the data directory and
define retention before operating the service broadly. Records distinguish
`running`, `completed`, `failed`, and `indeterminate`. Provider-reported inference
usage is returned when available; missing usage is `null`, not zero. There is no
CPU-cost or currency calculation. Usage supports `?limit=1..100` and
`?before=CALL_ID` pagination using the returned `nextCursor`.

Rotate a credential with the service stopped to revoke the previous credential:

```sh
npm run service:account -- rotate-key --account ACCOUNT_ID
```

Save the newly printed credential securely. Existing component revisions and
usage stay with the account.

Subscription pricing and terms will be announced when the service is ready.

## API reference

| Method and path | Authentication | Request / response |
| --- | --- | --- |
| `GET /v1/capabilities` | Public | Provider availability and supported limits |
| `GET /v1/plans` | Public | Free-pilot catalog and subscriptions coming-soon contact |
| `POST /v1/components` | Bearer | `{definition, documents}` → revision descriptor with endpoints |
| `GET /v1/components` | Bearer | Account's component descriptors |
| `GET /v1/components/:id` | Bearer | Latest endpoint descriptor and immutable revision list |
| `POST /v1/components/:id/revisions/:revision/invoke` | Bearer + idempotency key | `{input, model, scenario?}` → component result and execution record |
| `POST /v1/components/:id/revisions/:revision/native/<operation-path>` | Bearer + idempotency key | Raw input; model/scenario headers → raw component status/body |
| `GET /v1/subscription` | Bearer | Free-pilot entitlement and quota usage |
| `GET /v1/usage` | Bearer | Account's execution metadata |

This is a server-to-server API; requests with a browser `Origin` header are
rejected. Transport request bodies are limited to 16 KiB, with the additional
8 KiB invocation input cap. Invocation errors use
`{code, error}`: validation failures and unapproved models return 400,
invalid credentials 401, missing
component/revision/path 404, idempotency conflicts or uncertain execution 409,
oversized packages/input 413, quota/rate/concurrency limits 429, and missing
hosting or an empty model allowlist 503. Execution-provider
failures do not return a fabricated component result. Native responses include
`x-xentropy-call-id`, `x-xentropy-replayed`, `x-xentropy-source`, and
`x-xentropy-revision`; generic responses include the first two headers.

## Use with agent evaluations

An external evaluator can register a component revision as a callable dependency,
run the same behavior checks across approved models/scenarios, and retain the
response and trace with each case. Keep expected outputs and grading logic in
the evaluator. Pin the component revision and model, and use a new idempotency
key for each deliberate sample. Repeat live calls to measure variation, fidelity,
and failure rates.

The service does not supply an outer managed evaluation agent, reward function,
Gym API, training loop, or stateful RL episode. Simulations do not persist writes,
reset world state, or create real provider resources. Schema validity confirms
response structure; it does not prove behavioral equivalence to the actual
dependency. The existing local [test bench](https://xentropy.tech/builder) provides
workflow assertions and per-case evidence; the managed service currently accepts
individual component invocations.

## Verification

Run the repository's required checks and managed service tests before using a
changed control plane. With a configured provider, a separate live smoke test
should publish a non-sensitive component, invoke both interfaces, replay an
idempotency key, and inspect usage. Retain real provider output and cleanup
evidence before claiming remote execution succeeded. Controlled test responses
establish service mechanics, not live simulation fidelity.

For website QA, open `/sandbox` at desktop and mobile sizes, follow its docs links,
and confirm the free-pilot limits and subscriptions-coming-soon labels match
`GET /v1/plans`. A website build publishes the guide and contact link; it does not
start the managed control plane or configure payment collection.
