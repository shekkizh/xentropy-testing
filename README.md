# Xentropy

Use a coding agent, instructions, and existing files to simulate a service or
component while testing a complete system. **Service workspaces** keep source,
documents, fixtures, and native clients together. Codex prepares runnable code;
you inspect it and run it locally or in an operator-configured hosted sandbox. No input/output schema is required.

Start at **`/services`**. Describe the behavior, drag in files or a folder, and
create a workspace. Choose a model, select **Prepare with Codex**, inspect the
generated files, then **Run workspace**. The generated `run.sh` can start a
service, run existing tests, or orchestrate several components. Clients connect
directly, so HTTP methods, RPC framing, CBOR, and other payload formats belong to
the service implementation rather than a JSON conversion layer.

Browser drafts can be exported and imported into the local platform, or sent to a
managed runtime using **Connect hosted runtime**. Hosted execution runs your
service and native test client together in a disposable VM for up to four minutes,
then retains the files and result in the account's workspace. It does not expose
a persistent public service endpoint. Local Run executes trusted workspace code
on your machine with local network access. The legacy hosted workflow gateway
and standalone public core retain their separate JSON contract format.
See [service workspace setup and API](docs/service-workspaces.md).

The [Xentropy core](https://github.com/shekkizh/xentropy-core) remains a separate
Apache-2.0 package for the contract-based workflow path. This private platform
provides the service workspace UI, agent integration, persistence, and execution.
See [architecture](docs/architecture.md), [core installation](docs/core.md),
and [hosting/access](docs/hosting.md).

## Existing JSON contract flows

For a complete creation → local export → execution walkthrough, run `npm run demo`.
It opens separate browser and local-runtime builders with isolated demo data.
See [the demo guide](docs/demo.md) for the steps and `npm run demo:record` for a
repeatable browser recording.

Open `/builder` on the website or local runtime. Drag a component from the palette,
use its **Add** button, or reorder steps with the keyboard controls. Select a step
to edit inputs, upstream bindings, scenarios, expected status/body, and real vs
simulated execution. Create components from your own schemas and selected text
files. Import/export uses one versioned `xentropy-workspace` bundle shared by the
UI and agent API. The local builder validates and saves the full bundle before
starting a run. Choose a model per run; a platform default is only a suggestion.

The library includes S3, EventBridge, Lambda, SQS, and HTTP webhook adapter
contracts. Load **Document pipeline** for S3 → EventBridge → Lambda → SQS. These
are scoped, stateless JSON contracts, not wire-compatible AWS emulators. Real AWS
integration requires an authenticated adapter that implements the same JSON
boundary. Simulation never writes an object, publishes a real message, or persists
cloud state. On 2026-10-03 all four infrastructure steps passed actual Codex calls;
the sanitized evidence is included in the public recorded examples.

## Coding agents

Use the service workspace API to supply a plain-language brief and selected files
in their original formats, prepare the workspace, and inspect or run its command.
The [service guide](docs/service-workspaces.md) documents local and hosted execution. The
JSON control envelope preserves file bytes; it does not require JSON service
requests, JSON responses, or authored schemas.

Fetch the shared `/resources/skill.md`, or install the downloadable skill-only Codex plugin
from `/agents`. The Python standard-library helper registers an agent against the
local runtime and stores its token outside the repository with owner-only access.
Use its `service-create`, `service-prepare`, and `service-run` commands for native
service workspaces. For a managed hosted runtime, use `--service --base-url ORIGIN connect`
once, then `--service` with the same commands. It also supports imports and runs for
existing contract flows. Authentication tokens are hashed at rest on the runtime and revocable.
No plugin-store publication or source-code access is required to download the
integration instructions. See [the API reference](skills/xentropy-workflows/references/api.md).

## Managed component sandbox service

The private-alpha component service publishes each contract/context package as an
immutable revision with its own generic and native-shaped HTTP endpoints. Every
admitted call runs simulation in a fresh Vercel Sandbox microVM. Operator-issued
bearer credentials isolate invite-only free accounts; small monthly/daily/minute
admission quotas, approved models, concurrency limits, and required idempotency
keys bound execution. A persistent single-process ledger retains terminal results
and usage metadata.

```sh
npm run build:service-core
npm run service:account -- create --name my-team --plan free
npm run start:service
```

The service binds to **http://127.0.0.1:4318** and uses a separate data directory
at `~/.config/xentropy-service/` (override `XENTROPY_SERVICE_DATA_DIR`). Configure
operator-owned `CODEX_API_KEY`, `XENTROPY_HOSTED_SANDBOX=vercel`, and Vercel Sandbox
authentication before invoking a component. Approve models with a comma-separated
`XENTROPY_SERVICE_MODELS` allowlist or a single `CODEX_MODEL`; no approved model
means invocation is disabled. Provisioning and credential rotation use the
account CLI while the service is stopped. Keep the printed bearer credential in
a secret manager.

The free pilot allows 10 admitted calls per UTC month, 2 per day, 1 per minute,
and 1 concurrent call per account, within a shared default 10-call daily budget
and one concurrent call. Packages are limited to 16 KiB, input to 8 KiB, and
provisioning/execution to 90 seconds, with up to 30 seconds for separate cleanup.
Provider capacity is operator-funded and limited.

The component service installs a pinned prerelease under the separate
`@xentropy/service-core` alias and stages it in `dist-service-core/`. The local
workflow platform keeps its existing core dependency and build path. See the
[managed service information boundary](docs/service-boundary.md).

The public `/sandbox` page documents the foundation and marks subscriptions
**Coming soon**, with an inquiry link. There are no public paid prices, paid
entitlements, checkout, or charging. External evaluation harnesses can use the
stateless endpoints; an outer
managed evaluation agent, training loop, and stateful RL episodes are not
implemented. See [service setup and API](docs/sandbox-service.md),
[hosting](docs/hosting.md), and the internal
[provider pricing research](docs/sandbox-pricing-research.md).

## Start the platform

Requires access to this private alpha repository, Node.js 24+, npm, macOS or Linux, and access to Codex.

```sh
git clone https://github.com/shekkizh/xentropy-tech.git
cd xentropy-tech
npm ci
npx codex login
npm run start:local
```

Open **http://127.0.0.1:4317/services** (or `/builder` for JSON flows and `/` for account settings). `start:local` sets `XENTROPY_CODEX_AUTH=cli` and
uses this machine's Codex CLI authentication. The simulation adapter ignores user
configuration and starts ephemeral sessions: set `CODEX_MODEL` to explicitly
select a model; otherwise Codex uses its built-in default. A model saved in your
personal Codex configuration is not inherited.

```sh
CODEX_MODEL=<model-id> npm run start:local
```

Alternatively, **`npm start` remains the default ChatGPT authorization flow**.
Open `/` for account settings, choose **Continue with ChatGPT**, authorize **Use your
ChatGPT plan**, select an available model, and run a workflow. This mode uses
app-specific authorization for service preparation and contract simulation,
separately from CLI login.
Successful sign-in alone does not establish inference access; the account must
authorize plan usage. Usage shares that account's limits.

The app binds to `127.0.0.1`. A remote machine needs a tunnel to the same local
port for browser authorization. This is a local developer platform, not a
multi-user hosted runtime.

## A workflow with three upstream dependencies

The starter [workflow](workflows/checkout.json) quotes two `WIDGET-1` units:

```mermaid
flowchart LR
  I["Inventory · real HTTP"] --> P["Pricing · Codex"]
  I --> S["Shipping · Codex"]
  I --> C["Checkout quote · Codex"]
  P --> C
  S --> C
```

| Component | Context and result |
| --- | --- |
| [Inventory](examples/inventory) | Spec + stock snapshot; 12 available, quantity 2 is fulfillable |
| [Pricing](examples/pricing) | Spec + catalog; 2 × 2,500 cents = 5,000 cents |
| [Shipping](examples/shipping) | Spec + inventory result; 500 + 100 × 2 = 700 cents |
| [Checkout](examples/checkout) | Combines availability, subtotal, and shipping into a **5,700-cent ($57.00) quote** |

Execution is sequential: inventory, pricing, shipping, checkout. The diagram
shows data dependencies, not concurrent execution. Checkout consumes fields from
all three earlier responses. It never reserves stock, creates an order, or takes
a payment. The bundled inventory service is ordinary reference software, not a
production integration.

Choose one of five starter experiments in the workflow lab:

| Experiment | Inventory service | Expected behavior |
| --- | --- | --- |
| Complete checkout quote | Running; real mode | Three Codex components produce the $57.00 quote |
| Carrier outage | Running; real mode | Inject carrier unavailability; assert shipping 503 and end before checkout |
| Insufficient stock | Running; real mode | Request 20 against 12 available; assert shipping 409 and end before checkout |
| Inventory offline → Codex | Stopped; auto mode | Codex replaces unavailable inventory; complete the same quote with a fallback reason |
| All components simulated | Stopped; simulate mode | All four responses come from Codex; complete the same quote without real dependencies |

Selecting an experiment loads its workflow and assertions and starts or stops
the bundled inventory service as required. You can also toggle that service
manually. The selection does not supply response fixtures to Codex. An expected
shipping error passes its experiment without claiming that checkout succeeded.

## Existing JSON component boundary

A `component.json` declares an ID/version, one native POST operation, JSON Schema
for input and each supported response status, context files, optional scenarios,
and optional real-service routing:

```json
"real": {
  "url": "http://127.0.0.1:4000/inventory/check",
  "timeoutMs": 2000,
  "fallbackStatuses": [502, 503, 504],
  "safeToFallback": true
}
```

`simulate` always invokes Codex. `real` only invokes the configured service.
`auto` tries real software first and permits fallback on connection failures,
timeouts, or listed HTTP statuses only when `safeToFallback` is true. Invalid
JSON and output-schema violations fail the invocation rather than triggering
fallback. Use fallback for operations whose semantics remain sound if an
upstream request may have completed, such as these read-only quotes.

Codex receives the contract, selected UTF-8 documents, request, and selected
scenario. Expected workflow outputs are never sent to the model. The runtime
validates input and output; schema validity alone does not prove behavioral
fidelity. Each simulation uses a fresh ephemeral thread, a temporary workspace,
and restricted tools. Requests do not share simulated state.

Context files must stay within the component directory, with a 256 KiB combined
limit. Selected code files and planning documents work directly; PDF conversion
and automatic remote repository indexing are not implemented. Native MCP tools
are not implemented; callers can wrap the HTTP APIs as tools.

The platform seeds inventory with `http://xentropy-demo.invalid/inventory/check`
and resolves that marker to its bundled local HTTP server. Replace the URL with
your own service to test an external dependency. The standalone component server
does not resolve this platform-specific marker.

## Workflows and API

A workflow step declares `component`, `mode`, `input`, optional `scenario`,
optional `bindings`, and `expect`. Bindings copy top-level fields from earlier
response bodies. Status and selected body fields are asserted. Source assertions are optional so the same behavioral checks can run against real or simulated implementations. Missing
bindings and failed assertions stop execution. Nested paths, conditional edges,
parallel execution, loops, and persisted simulated mutations are not supported.

The UI can edit components and documents, reorder workflow steps, cancel runs,
and download traces. Traces contain resolved inputs, actual outputs, revisions,
source, duration, fallback reasons, and available Codex thread/usage metadata.
The platform snapshots loaded contracts and context for an active run and keeps
up to 100 run records.

The local API uses a session cookie and CSRF token. Establish an agent session:

```sh
curl -sS -c /tmp/xentropy-cookies http://127.0.0.1:4317/ > /dev/null
curl -sS -b /tmp/xentropy-cookies http://127.0.0.1:4317/api/bootstrap
```

Read `csrf` from bootstrap and send the cookie plus `x-xentropy-csrf: <csrf>` on
mutations. Complete authorization using the selected runtime mode before Codex
execution. No OAuth token is returned to API clients.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/bootstrap` | Session, runtime, components, workflow, experiments, runs |
| `GET /api/models` | Available model selection |
| `GET /api/components` | Contracts and context documents |
| `POST /api/components` | Save `{definition, documents: {filename: text}}` |
| `GET /api/workflow` / `PUT /api/workflow` | Read or save a validated workflow |
| `POST /api/runs` | Start `{model?, workflow?}`; returns 202 and run ID |
| `GET /api/runs/:id` | Poll execution and results |
| `POST /api/runs/cancel` | Cancel the active workflow |
| `POST /api/components/:id/invoke` | Invoke `{input, mode, model?, scenario?}` |
| `POST /api/native/:id/<operation-path>` | Native-shaped request/response |
| `POST /api/demo` | Start/stop inventory with `{running: boolean}` |

For example, `/api/native/inventory/inventory/check` accepts raw inventory input.
Headers `x-xentropy-mode`, `x-xentropy-model`, and optional `x-xentropy-scenario`
select execution. Response headers identify source, revision, and request ID.
In ChatGPT authorization mode, select a model for simulated invocations.

Generic invocation returns `{status, body, trace}`. An HTTP 200 envelope means
invocation completed; its embedded component status can still be a documented
409 or 503. Runtime and authentication errors do not count as simulated responses.

For a standalone component, run:

```sh
npm run start:component -- examples/pricing/component.json
# POST raw {"sku":"WIDGET-1","quantity":2} to http://127.0.0.1:3000/pricing/quote
# Or POST {"input":{...},"mode":"simulate"} to /invoke
```

The standalone server uses CLI authentication. `COMPONENT_MODE` selects the
native route's mode; it defaults to `simulate`.

## Validation and published evidence

```sh
npm run check           # TypeScript and browser/build-script syntax
npm test                # Deterministic runtime/platform/hosting tests; no inference
python3 -B -m unittest discover -s test -p 'agent_helper_test.py'
npx playwright install chromium
npm run test:ui         # Desktop/mobile browser checks; no inference
npm run test:live       # Five workflows using actual HTTP services and live Codex
CODEX_MODEL=<chosen-id> node --import tsx scripts/test-infrastructure.ts
npm run build:core      # Stage the installed public @xentropy/core for hosting
```

Deterministic tests inject controlled simulator responses to check validation,
fallback, cancellation, and data flow. Those test doubles are confined to tests
and are **not live simulation evidence**. Production simulated responses come
from Codex; failed inference never substitutes prerecorded responses.

The live suite uses CLI authentication (or securely supplied `CODEX_API_KEY`),
makes 15 Codex invocations across five workflows, checks the native inventory API,
and writes `artifacts/e2e.json`. The report contains actual outputs, resolved
inputs, trace metadata, fallback reasons, and timestamps. A failed or incomplete
run must not be presented as a verified showcase.

Verified on **2026-10-03**: all five checkout workflows and the infrastructure
pipeline passed using `gpt-6.1-sol`, including 19 actual Codex calls through the
restricted adapter. The 34 Node tests, seven agent-helper tests, and two desktop/mobile browser tests also passed. The
published [evidence](showcase/evidence.json) records those specific cases; it does
not establish generalized simulation fidelity.

```sh
npm run evidence                 # Export the verified checkout report
npm run evidence:infrastructure  # Append the verified infrastructure report
npm run build                    # Build core, builder, agent resources and evidence
```

The website build requires verified evidence. Its showcase replays recorded
results; the builder creates editable drafts and runs them through a configured
runtime. Deployment includes the builder, agent resources, recorded viewer, and
optional hosted gateway. Hosted execution remains disabled until configured;
the local runtime works with the user's Codex/ChatGPT login.

GitHub Actions runs deterministic validation on pushes and pull requests. The
manual **Real inventory and Codex simulation** workflow requires the
`CODEX_API_KEY` repository secret and uploads its live report. No credential is
checked in. A passing report verifies its specific inputs and assertions, not
universal equivalence to the software being simulated.

## Storage and authorization

Data defaults to `~/.config/xentropy-tech/`; override it with
`XENTROPY_DATA_DIR`. `PORT` defaults to 4317. One process may own a data directory
at a time. OAuth uses PKCE, state, nonce, verified ID tokens, and explicit plan
scopes; rotating tokens use owner-only local storage. CLI mode uses the local
Codex credential store. The UI supports ChatGPT account switching and sign-out.

The app serves the OS account running it and is not intended for public network
exposure or isolation between users sharing that OS account. Run traces include
request and response data. Public evidence should contain only the deliberately
non-sensitive example inputs and selected trace fields.

OpenAI documentation: [local app registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in),
[account sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions),
[Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server).

## Test bench

Open **Test bench** in `/builder` to add, edit, duplicate, disable, or delete named cases for the same flow. For each step, inherit the flow's defaults or override request input, expected HTTP status/body/source, implementation, and simulation scenario. Choose a final step when a case should end at an expected error. **Run all enabled cases** executes the suite in the local runtime, continues after failed cases, and displays per-case results and execution traces. You can run one case, cancel a suite, and download its complete evidence.

Cases travel in workspace exports as `workflow.testCases`. They are a platform extension; the core executor receives only the resolved `{name, steps}` for each case. Existing single-flow execution still uses the base flow. Bindings supply actual upstream responses in every case; expected outputs are never sent to Codex. Simulations share no state, while real services may retain state between cases. Suite execution is currently local; browser drafts can author/export cases and hosted alpha still runs individual flows.

Use **Save to runtime** to share edited cases with agents before execution; running also saves the workspace. Agents have the same access through `GET/PUT /api/test-cases` and `POST/GET /api/test-runs`, including cancellation, case selection, and per-case traces. The helper offers `cases`, `save-cases`, `run-tests`, `test-status`, and `cancel-tests`. See [test bench API details](skills/xentropy-workflows/references/api.md#test-bench-local-platform).
