# Xentropy

A local platform for testing workflows that mix real software with **live Codex
component simulations**. Describe a component using a JSON contract and context
files, connect it to other components, and inspect what actually happened.

Each developer can sign in with ChatGPT and authorize use of their own plan.
The platform generates every simulated response through Codex app-server. There
are no prerecorded responses, fixture backends, or fake-model fallback paths.

## Start the platform

Requires Node.js 24, npm, and a supported local Codex environment (Linux or macOS
recommended). Run the platform on the same machine as your browser:

```sh
git clone https://github.com/shekkizh/xentropy-tech.git
cd xentropy-tech
npm ci
npm start
```

Open **http://127.0.0.1:4317** and choose **Continue with ChatGPT**. Review the
**Use your ChatGPT plan** permission on OpenAI's consent screen. After returning,
select an available model and run the starter workflow.

This uses OpenAI's documented dynamic registration for locally hosted apps. It
requires no partner client secret or API key. A ChatGPT account must be eligible
and authorize plan usage; a successful login alone does not establish inference
access. Usage shares that account's existing limits.

A remotely hosted commercial deployment has separate OpenAI onboarding
requirements. This implementation is a local app, not a multi-tenant SaaS server.
For a self-hosted machine, forward its port to the **same** local port before
opening the app and signing in. The OAuth callback uses `127.0.0.1`, never
`localhost`, with the same host, path, and port throughout each attempt.

## What is included

- **Component library:** edit input and status-specific output contracts, scenario
  descriptions, optional real endpoint configuration, and selected context files.
- **Workflow editor:** add and reorder steps, choose real/Codex/automatic execution,
  map fields from previous outputs, and define response assertions.
- **Live execution:** asynchronous runs, cancellation, partial failure traces,
  revisions, execution source, duration, and available Codex thread/usage metadata.
- **Accounts:** separate saved ChatGPT registrations, account switching, token
  refresh, reconnect, sign-out, and a link to ChatGPT usage controls.
- **Real inventory service:** ordinary HTTP software with stock lookup, validation,
  and availability logic. The UI can start and stop it to exercise fallback.
- **API:** coding agents can manage components, save workflows, and run tests using
  the same local API as the UI.

Choose a **starter experiment** in the workflow lab:

| Experiment | Inventory | Shipping | Assertions |
| --- | --- | --- | --- |
| Available stock | Actual HTTP implementation | Codex | Correct SKU and USD shipping quote |
| Carrier outage | Actual HTTP implementation | Codex with environmental context | Documented 503 response |
| Insufficient stock | Actual HTTP implementation | Codex | Inventory result produces documented 409 |
| Stopped inventory | Codex replaces the unavailable real service | Codex | Same contract with recorded fallback |

For the last experiment, select the case, click **Stop service**, then run it.
Restart inventory before returning to a real-only case. Selecting a case changes
the workflow and assertions; it does not supply response fixtures to Codex.

The bundled inventory service is a small reference software implementation,
not an existing production integration. Replace its real URL with your own
software's JSON POST endpoint to test an external dependency.

## Components and execution

See `examples/inventory/component.json` and `examples/shipping/component.json`.
A component contains an ID/version, one native POST operation, JSON Schema for
its request and responses, selected UTF-8 context files, optional environmental
scenarios, and optional real-service routing:

```json
"real": {
  "url": "http://127.0.0.1:4000/inventory/check",
  "timeoutMs": 2000,
  "fallbackStatuses": [502, 503, 504],
  "safeToFallback": true
}
```

Execution modes are `simulate`, `real`, and `auto`. Auto tries the real endpoint
first. Connection failures, timeouts, and listed statuses permit Codex fallback
only with `safeToFallback: true`. Do not enable that for an operation where a
potentially completed real write followed by simulation would be misleading.
Invalid JSON and response contract violations do not silently trigger fallback.

A selected scenario supplies facts such as “the carrier is unavailable.” Codex
must derive the response from the contract and reference documents. Assertions
and expected outputs are never included in the model prompt.

Components are stateless. Every Codex call starts a fresh thread and process.
Only declared context files are included (256 KiB total); nested relative files
are supported. PDF conversion and automatic remote repository indexing are not
implemented. Select relevant code files or planning documents instead.

The platform's seeded inventory component uses the reserved URL
`http://xentropy-demo.invalid/inventory/check`. The platform resolves that marker
to its actual local inventory HTTP server before execution. Change the URL to
stop using the bundled service. The standalone component server does not resolve
this platform-specific marker.

## Workflow definitions and traces

`workflows/checkout.json` defines the starter workflow. Each ordered step supplies
`component`, `mode`, `input`, optional `scenario`, optional field `bindings`, and
`expect`. Bindings refer to top-level response body fields of earlier steps.
Nested paths, parallel branches, loops, and conditional edges are not yet supported.

Expectations check HTTP status, execution source, and selected body fields.
Validation happens before execution; missing bindings and assertion failures stop
the workflow. Every run takes a snapshot of its workflow and loaded component
contexts. Traces include component revisions, actual outputs, timing, source,
and fallback reasons. Up to 100 runs are retained; download traces from the UI.

Schema validity does not establish behavioral fidelity. A successful live run
validates the cases asserted by that run. Repeat experiments across more inputs
and specifications before relying on a simulator for broader behavior.

## Local API for coding agents

The UI and API use a local session cookie and CSRF token. No ChatGPT OAuth token
is returned to the browser or API client. To establish a local automation session:

```sh
curl -sS -c /tmp/xentropy-cookies http://127.0.0.1:4317/ > /dev/null
curl -sS -b /tmp/xentropy-cookies http://127.0.0.1:4317/api/bootstrap
```

Read `csrf` from the bootstrap JSON. Include the cookie and
`x-xentropy-csrf: <csrf>` on each mutation. Complete ChatGPT sign-in in the UI
before requesting Codex execution. Treat the cookie and CSRF token as local
session credentials; do not commit them.

| Endpoint | Purpose |
| --- | --- |
| `GET /api/bootstrap` | Session CSRF token, components, workflow, accounts, runs |
| `GET /api/models` | Active account's current model catalog |
| `GET /api/components` | Contracts and context documents |
| `POST /api/components` | Save `{definition, documents: {filename: text}}` |
| `GET /api/workflow` | Current saved workflow |
| `PUT /api/workflow` | Save and validate a workflow |
| `POST /api/runs` | Start `{model, workflow?}`; returns 202 and run ID |
| `GET /api/runs/:id` | Poll execution and results |
| `POST /api/runs/cancel` | Cancel the active workflow |
| `POST /api/components/:id/invoke` | Invoke with `{input, mode, model, scenario?}` |
| `POST /api/native/:id/<operation-path>` | Native-shaped request/response |
| `POST /api/demo` | Start/stop real inventory with `{running: boolean}` |

The native route accepts raw component input and returns its own HTTP status
and body. For example, inventory is
`/api/native/inventory/inventory/check`. Headers `x-xentropy-mode`,
`x-xentropy-model`, and optional `x-xentropy-scenario` select execution.
Response headers identify component source, revision, and request ID.

Generic invocation returns `{status, body, trace}`. HTTP 200 means invocation
completed; the embedded status may represent a documented component failure.
Run success also requires assertions to pass. Runtime/authentication errors never
count as successful simulated responses.

## Storage and authentication

Data defaults to `~/.config/xentropy-tech/`. `XENTROPY_DATA_DIR` overrides it;
`PORT` overrides 4317. The listener remains bound to `127.0.0.1`. One platform
process may use a data directory at a time. If an unclean shutdown leaves a lock,
the next launch recovers it when the recorded process no longer exists.

OAuth uses PKCE, state, nonce, verified ID-token signatures/issuer/audience/expiry,
and explicit plan scopes. Account registrations and rotating tokens are stored
atomically with owner-only permissions (`0600` files, `0700` directory on Unix).
Refresh is serialized per account. The app keeps a stable opaque host ID and
retains account/client mappings across local sign-outs. Sign-out attempts to
revoke the renewable session and reports if remote revocation is unconfirmed.

Tokens are passed to isolated Codex child processes. Those processes use a
fresh Codex configuration directory and workspace, an ephemeral thread, read-only
sandbox, disabled shell/web tools, and the documented Responses provider with
`requires_openai_auth=false`. The user token authenticates inference; no second
Codex login is needed. Token refresh happens before each new invocation. Failed
or interrupted model turns fail the run and are not automatically retried.

The local UI is intended for the OS account running it. It is not a boundary
between multiple people sharing an OS account or a hosted multi-user service.
Do not expose it publicly. Only run trusted specifications; host-level sandboxing
and OS protections remain important. Run traces contain request/response data.

Documentation: [registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in),
[accounts](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions),
[Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server).

## Validation and unattended execution

```sh
npm run check           # TypeScript + browser JavaScript syntax
npm run test:platform   # OAuth/storage/API checks and actual inventory HTTP calls
npx playwright install chromium
npm run test:ui         # Desktop and mobile browser checks; no model inference
```

These checks do **not** establish Codex simulation fidelity. For the live CLI
experiment, authenticate the Codex CLI (`npx codex login`) or securely configure
`CODEX_API_KEY`, then run:

```sh
npm test               # Four mixed real/live-Codex experiments
```

This standalone suite uses Codex SDK/CLI authentication; the platform UI uses its
separate app-specific ChatGPT authorization. Both use actual Codex inference.
`npm run start:component -- examples/inventory/component.json` starts the original
single-component API on port 3000, also using CLI authentication.

GitHub Actions separates **Platform validation (no model inference)** on pushes
from **Real inventory and Codex simulation**, which runs manually through
**Actions → Run workflow** and requires the `CODEX_API_KEY` repository secret.
There is no shared ChatGPT account or checked-in credential. Live simulation has
not been verified in the build workspace because no user has completed sign-in.
