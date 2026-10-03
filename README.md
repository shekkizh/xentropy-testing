# Xentropy

Turn a component specification into a callable API, then test a workflow before
every dependency is available. Each component has a JSON contract and selected
context files. Its runtime can invoke real software, ask Codex to simulate the
operation, or fall back to Codex when an explicitly permitted upstream failure
occurs.

The smallest unit is a **stateless JSON operation**, exposed through both a
native HTTP endpoint and a generic invocation API. The local UI lets humans
compose workflows; coding agents can use the same APIs.

The Vercel build produces a static showcase of recorded execution evidence
for [xentropy-tech.vercel.app](https://xentropy-tech.vercel.app). It does not run inference or access local services.
Live execution runs on your machine. See [architecture and phased plan](docs/architecture.md).

## Start the platform

Requires Node.js 24+, npm, macOS or Linux, and access to Codex.

```sh
git clone https://github.com/shekkizh/xentropy-tech.git
cd xentropy-tech
npm ci
npx codex login
npm run start:local
```

Open **http://127.0.0.1:4317**. `start:local` sets `XENTROPY_CODEX_AUTH=cli` and
uses this machine's Codex CLI authentication. The simulation adapter ignores user
configuration and starts ephemeral sessions: set `CODEX_MODEL` to explicitly
select a model; otherwise Codex uses its built-in default. A model saved in your
personal Codex configuration is not inherited.

```sh
CODEX_MODEL=<model-id> npm run start:local
```

Alternatively, **`npm start` remains the default ChatGPT authorization flow**.
Open the same local URL, choose **Continue with ChatGPT**, authorize **Use your
ChatGPT plan**, select an available model, and run a workflow. This mode uses
app-specific authorization and Codex app-server, separately from CLI login.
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

## Component boundary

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
response bodies. Status, source, and selected body fields are asserted. Missing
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
npm test                # 19 deterministic runtime/platform tests; no inference
npx playwright install chromium
npm run test:ui         # Desktop/mobile browser checks; no inference
npm run test:live       # Five workflows using actual HTTP services and live Codex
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

Verified on **2026-10-03**: all five live workflows passed using `gpt-6.1-sol`,
including 15 actual Codex calls through the restricted adapter. The 19
deterministic tests and two desktop/mobile browser tests also passed. The
published [evidence](showcase/evidence.json) records those specific cases; it does
not establish generalized simulation fidelity.

```sh
npm run evidence        # Export verified live report for the public viewer
npm run build           # Build the static showcase into dist/
```

The static build requires verified evidence. Viewing the hosted page replays
recorded results; it does not launch new tests. Deployment publishes only this
viewer. The initial deployed application returned HTTP 500 during review; the
static build separates that hosting concern from the local Codex runtime.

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
