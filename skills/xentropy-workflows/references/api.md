# Xentropy agent API

The local endpoints below run on a Xentropy runtime, normally `http://127.0.0.1:4317`. Discover it using `GET /api/register`; `GET /api/capabilities` describes execution and sandbox policy. The website hosts the builder, skill, and helper, plus an optional private-alpha hosted API. Hosted availability is deployment-specific: inspect `GET /api/hosted?route=capabilities` before registering or running.

## Optional hosted API

Use `--hosted` with the Python helper to select `https://xentropy-tech.vercel.app`, or supply another explicit `--base-url`. This mode has separate, origin-bound credentials and never sends a local workspace token to the hosted API.

| Method and path | Authentication and result |
| --- | --- |
| `GET /api/hosted?route=capabilities` | Public; reports `available`, reason, execution provider, limits and model selection |
| `POST /api/hosted?route=register` | Header `x-xentropy-invite`; body `{ "name": "my-testing-agent" }` |
| `GET /api/hosted?route=models` | Hosted bearer credential; returns project model list and Codex compatibility guidance |
| `POST /api/hosted?route=run` | Hosted bearer credential; body `{ "workspace": bundle, "model": "selected-model" }`; returns a terminal run record |

When capabilities report `available: false`, the helper stops registration before collecting an invitation. When enabled, provide the invitation through `XENTROPY_HOSTED_INVITE` in a secure environment or the helper's hidden terminal prompt. There is deliberately no invitation command-line argument. Never paste invitations into chat, logs, repository files, or workspace context.

Registration returns `{id, name, expires, token, scope}`. `expires` is Unix epoch milliseconds, seven days after registration. The `xenh_` bearer token uses the separate owner-only file `~/.config/xentropy/hosted-agent.json`; the invitation is never stored. `register` reuses a valid credential and can renew an expired credential for the same origin/name. Hosted `profile` reports saved registration metadata and public capabilities; there is no hosted identity/profile API.

Hosted execution is stateless: every run supplies all components, documents, bindings, and assertions in one workspace bundle. There are no hosted import/export or run-history/status endpoints. Keep the submitted bundle and returned evidence locally. The helper rejects those unsupported commands and accepts `run --workspace bundle.json`; `--workflow` remains local-only. `--wait` is harmless but unnecessary for hosted calls, which always wait for the response.

Hosted limits are four steps and a 240-second overall execution deadline, followed by bounded cleanup. The helper allows 285 seconds for the synchronous response. It never retries a run POST. A disconnect or timeout leaves the outcome uncertain; do not assume the run never started. A returned failed/cancelled run exits the helper with code 2, and a transport or protocol error exits with code 1.

The adapter runs the same compiled core and Codex SDK/CLI in a disposable Vercel microVM. Real services require exact operator-approved public HTTPS endpoints; localhost, private networks, URL credentials, and unapproved endpoints are rejected. `hosting.cleanup` reports `stopped` or `unconfirmed`. The operator configures the hosted OpenAI API key and sandbox access; users do not upload their ChatGPT login, CLI authentication cache, or API key. Local execution can still use the user's existing ChatGPT/Codex login. No alternate agent loop is used and user billing is disabled in this alpha.

## Registration and authentication

For a first registration, the helper visits `GET /builder`, retains its HttpOnly session cookie, then reads `GET /api/bootstrap`. It sends the returned `csrf` value as `x-xentropy-csrf` with `POST /api/register`, body `{"name":"my-testing-agent"}`. Agent names have 2–64 lowercase letters, numbers, or hyphens and start with a letter.

The local response contains `id`, `name`, `createdAt`, `scope`, and a one-time `token`. Store that token as a secret, send it as `Authorization: Bearer …`, and never include it in prompts, workspace bundles, logs, screenshots, or source control. The helper binds it to the exact origin and saves it in an owner-only file. The local server stores only the token hash. Local registration requires workspace access; hosted registration separately requires a private-alpha invitation.

The bearer token authorizes workspace read/write and run execution. It cannot connect or disconnect the user's ChatGPT account, mint more credentials, or revoke agents. Revoke an agent through the local browser session using `POST /api/agents/:id/revoke`. A revoked credential cannot be reused.

| Method and path | Body or result |
| --- | --- |
| `GET /api/agents/me` | Current agent's public identity |
| `GET /api/models` | Models available through the selected runtime/account |
| `GET /api/capabilities` | Execution and sandbox capabilities |
| `GET /api/components` | Component packages with revision hashes |
| `POST /api/components` | Create or replace one `{definition, documents}` package |
| `GET /api/workflow` | Saved workflow |
| `PUT /api/workflow` | Validate and save a workflow |
| `GET /api/workspaces/export` | Complete workspace bundle |
| `POST /api/workspaces/import` | Validate and replace the catalog and workflow from a bundle |
| `POST /api/runs` | `{ "model": "selected-model", "workflow": optionalWorkflow }`; returns HTTP 202 and run |
| `GET /api/runs` | Recent runs |
| `GET /api/runs/:id` | One run and step evidence |
| `POST /api/runs/cancel` | Cancel the active run |
| `POST /api/components/:id/invoke` | `{input, mode, model, scenario?}`; returns status/body/trace |
| `POST /api/native/:id/<operation-path>` | Raw operation JSON; component's response status/body |

Native calls accept `x-xentropy-mode`, `x-xentropy-model`, and optional `x-xentropy-scenario`. The response headers include `x-component-source`, `x-component-revision`, and `x-component-request-id`. Use `invoke` when you need the complete trace. Paths are relative to the runtime origin.

## Workspace format

```json
{
  "format": "xentropy-workspace",
  "version": 1,
  "components": [
    {
      "definition": {
        "id": "catalog",
        "version": "1.0.0",
        "description": "Look up a documented product price",
        "context": ["spec.md"],
        "operation": {
          "name": "lookup",
          "path": "/catalog/lookup",
          "inputSchema": {
            "type": "object",
            "additionalProperties": false,
            "required": ["sku"],
            "properties": {"sku": {"type": "string", "enum": ["WIDGET-1"]}}
          },
          "responses": {
            "200": {
              "type": "object",
              "additionalProperties": false,
              "required": ["priceCents"],
              "properties": {"priceCents": {"type": "integer", "minimum": 0}}
            }
          }
        }
      },
      "documents": {"spec.md": "WIDGET-1 costs 2500 cents. Return its priceCents. This operation is stateless."}
    }
  ],
  "workflow": {
    "name": "Catalog contract check",
    "steps": [
      {
        "id": "lookup",
        "component": "catalog",
        "mode": "simulate",
        "input": {"sku": "WIDGET-1"},
        "expect": {"status": 200, "source": "codex", "body": {"priceCents": 2500}}
      }
    ]
  }
}
```

Add a component and step for each dependency. Steps execute in array order. A downstream step can bind a top-level input field to any earlier step's top-level response field:

```json
"bindings": {
  "unitPriceCents": {"step": "lookup", "field": "priceCents"},
  "shippingCents": {"step": "shipping", "field": "amountCents"}
}
```

Bindings overwrite the same field in the step's `input`. Nested JSONPath expressions, cycles, and forward references are unsupported. Multiple bindings can target multiple earlier steps, allowing dependency branches that later converge. The array controls execution order even if the builder positions cards differently.

Every step has `id`, `component`, `mode`, `input`, and `expect`. `expect.status` is required. `expect.source` is optional; omit it to keep behavioral assertions unchanged across implementation swaps. `expect.body` asserts equality for selected top-level response fields, including semantic equality of nested objects. A failed assertion or invocation stops subsequent steps, which are marked skipped.

Component IDs use lowercase letters, numbers, and hyphens and start with a letter. Context paths must be relative, stay inside the component package, and name entries in the `documents` object. Documents are text; select or extract relevant repository/spec content before bundling. Explicit JSON contracts take precedence over prose. Each operation is stateless; do not rely on mutations between calls.

Limits: 1–40 components per import; 1–20 steps per flow; at most 256 KiB of referenced context per component; at most 1 MiB per workspace import. The runtime validates component definitions, JSON Schemas, references, expected statuses, and declared response fields before replacing the workspace.

## Real services, fallback, and failure scenarios

To replace a simulated component, add a `real` property to its definition:

```json
"real": {
  "url": "http://127.0.0.1:4800/catalog/lookup",
  "timeoutMs": 2000,
  "fallbackStatuses": [503],
  "safeToFallback": true
}
```

The adapter sends a JSON POST to that URL and validates its status and response body against the same operation contract. Real endpoints currently cannot require custom authentication headers; use a test adapter when that is necessary. Do not embed credentials in the URL or documents.

- `simulate`: invoke Codex using the contract and context. Expect source `codex`.
- `real`: invoke the real service, without fallback. Expect source `real`.
- `auto`: try the real service first. Simulate after connectivity failure, timeout, or a listed fallback status only when `safeToFallback` is true. Set an expected source when the experiment specifically verifies fallback.

Malformed upstream JSON and schema violations do not trigger fallback. Application errors stay real responses unless a status is explicitly eligible for safe fallback. Avoid auto fallback for operations whose timeout might hide a completed side effect.

Add named scenarios under `definition.scenarios`, such as `{"unavailable":{"description":"The catalog dependency is unavailable. Return the documented 503 response."}}`. Declare that response in the contract, then set `scenario: "unavailable"` on a `simulate` step. Scenarios describe documented environmental conditions; they cannot change sandbox policy and are rejected in `real` or `auto` mode.

## Execution results

Runs move from `running` to `passed`, `failed`, or `cancelled`. A run contains its workflow, resolved inputs, per-step states, response bodies, and trace metadata. Codex traces include model/usage when available, component revision, source, duration, and sandbox policy. Auto fallback records `fallbackReason` such as `upstream_unreachable`, `upstream_timeout`, or `upstream_status_503`.

Only one run or mutating operation can use the local runtime at a time; busy requests return 409. Do not retry a timed-out run POST automatically: it may already have started. Read recent runs before deciding whether to start another. Polling a run is read-only; the helper's deadline does not cancel it.

Codex permissions restrict the simulation process to read-only operation with disabled host tools and command networking. They do not block required OpenAI model/auth traffic. Real-service calls run outside that policy. Hosted execution adds the disposable microVM boundary described above only when that deployment is configured and enabled. User billing and persistent hosted workspaces are not available in this alpha.
