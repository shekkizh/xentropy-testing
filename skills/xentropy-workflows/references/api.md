# Xentropy agent API

The local endpoints below run on a Xentropy runtime, normally `http://127.0.0.1:4317`. Discover it using `GET /api/register`; `GET /api/capabilities` describes execution and sandbox policy. The website hosts the builder, skill, and helper, plus an optional private-alpha hosted API. Hosted availability is deployment-specific: inspect `GET /api/hosted?route=capabilities` before registering or running.

## Native service workspaces (default for general simulation)

A service workspace contains free-form instructions, native files, and an optional
command argument array. Codex can prepare executable services and tests from that
context. No input/output schema, JSON response shape, or form-defined workflow is
required. Existing REST/RPC clients and CBOR/binary fixtures remain in their native
formats; service and client processes communicate through actual sockets. Their
code and available protocol libraries determine the wire format.

These local endpoints accept the same registered agent credential described below.
The managed hosted runtime exposes the same workspace operations under
`/v1/workspaces`, as described below. The separate legacy hosted gateway and
standalone structured core keep their JSON contract format.

| Method and path | Body or result |
| --- | --- |
| `GET /api/service-workspaces` | List saved service workspace records |
| `POST /api/service-workspaces` | `{name, instructions, files: [{path, content, encoding, executable?}], command?}`; create a draft |
| `GET /api/service-workspaces/:id` | Workspace state, command, captured output/error, and metadata |
| `POST /api/service-workspaces/:id/prepare` | `{model?}`; HTTP 202, let Codex prepare the implementation and test setup |
| `POST /api/service-workspaces/:id/run` | `{}`; HTTP 202, execute the configured command |
| `POST /api/service-workspaces/:id/cancel` | Cancel preparation or execution |
| `GET /api/service-workspaces/:id/export` | Complete workspace specification including file contents |

Each file path is relative to the workspace. `encoding` is `utf8` or `base64`;
base64 restores binary bytes exactly and is not a traffic adapter. The optional
boolean `executable` preserves whether a file can be launched directly; the helper
copies that flag from local executable bits. This JSON is a
management envelope only. It never requires JSON service requests/responses.
`command` is an argument array, for example `["python3", "tests/e2e.py"]`, and
defaults to `["sh", "run.sh"]`. Shell scripts can start multiple service processes,
wait for readiness, run the real clients/tests, and clean up afterward.

Use the helper to create a workspace directly from ordinary files:

```sh
python3 xentropy_agent.py service-create --name "RPC prototype" --instructions instructions.md --directory ./context
python3 xentropy_agent.py service-prepare WORKSPACE_ID --model YOUR_MODEL --wait
python3 xentropy_agent.py service-export WORKSPACE_ID --output prepared-workspace.json
python3 xentropy_agent.py service-run WORKSPACE_ID --wait
```

Preparation ends at `ready`; it does not mark the tests as passing. Inspect the
prepared files and command before invoking `run`. If the directory already
contains working tests, omit preparation and set the last CLI option to
`--command python3 tests/e2e.py --verbose`. Native code runs with the local runtime
user's OS permissions and network access. This path is for trusted code, not an
untrusted-code sandbox. Do not infer authorization to use a production service
from a request to simulate it.

States are `draft`, `preparing`, `ready`, `running`, `passed`, `failed`, and
`cancelled`. A zero command exit status yields `passed`; inspect the command's
actual assertions and output before claiming test coverage. Preparation and
execution errors remain in the workspace record. Use `service-status ID --wait`
to poll or `service-cancel ID` to cancel. Failed/cancelled completion exits the
helper with code 2; polling timeout exits 3 and leaves work active. Mutations are
never automatically retried after an uncertain HTTP outcome.

Intake limits are 500 files, 8 MiB total decoded file bytes, 256 KiB UTF-8
instructions, and a 16 MiB request body. The helper recursively preserves file
names, bytes, and executable flags, omits `.git`, `node_modules`, virtual environments/caches, common
credential locations, `.env` variants, and private-key files, and rejects symlinks
and case/Unicode path collisions. Those exclusions are not comprehensive secret
detection: select a context directory appropriate for the task. `service-list`
lists records, and `service-export ID --output new-file.json` saves a complete
management archive without overwriting an existing file.

## Managed hosted native workspaces

Connect using `--service --base-url HTTPS_ORIGIN connect`; supply the credential
through `XENTROPY_SERVICE_TOKEN` or the hidden prompt. Every subsequent managed
command uses `--service`. The helper stores this credential separately from local
and legacy hosted credentials. `discover` reads `/v1/capabilities`;
`serviceWorkspaces.available` and `prepareAvailable` identify enabled operations.

Replace `/api/service-workspaces` in the table above with `/v1/workspaces`.
Creation still returns a draft record, and list/get/export/cancel have the same
shapes. Hosted prepare/run wait synchronously and return
`{callId, replayed, record, spec, hosting}`. Both require `Idempotency-Key` (8–128
letters/digits/`_.:-`); prepare also requires `{model: APPROVED_MODEL}`. Run needs
only `{}` and does not require model access. The helper creates a key and prints
it before submission. Recover unknown outcomes with the same command and
`--idempotency-key SAME_KEY`; no automatic retry allocates another worker.

All actual workspace calls require the operator-issued account bearer credential.
Browser access additionally requires an operator-configured exact origin. The UI
keeps that credential only in page memory. Workspace ownership, shared admission
quotas, replay records, and crash recovery are enforced by the persistent control
plane. Each prepare/run uses one admission shared with component calls; failed
operations retain their reservation.

Each VM lasts at most 240 seconds including provisioning, with an independent
30-second cleanup allowance. The client waits up to 285 seconds. Services and
their native clients/tests run together; no persistent public service ports are
exposed. Files persist between operations, dependency directories and processes
do not. Include setup in the entry point. Report `hosting.cleanup` accurately.
Hosted preparation is a separate trusted-code operator opt-in, because its model
access grants guest Responses spending authority; operation quotas do not bound
inference tokens or currency. See the [service guide](https://www.xentropy.tech/resources/service-workspaces.md).

## Optional hosted API

Use `--hosted` with the Python helper to select `https://www.xentropy.tech`, or supply another explicit `--base-url`. The public `https://xentropy.tech` origin redirects to `www`; the helper connects directly to the execution origin because it refuses redirects. This mode has separate, origin-bound credentials and never sends a local workspace token to the hosted API. Existing credentials remain bound to their saved origin. To register at a different origin, supply that `--base-url` and a separate `--config` file; credentials are never migrated between origins.

| Method and path | Authentication and result |
| --- | --- |
| `GET /api/hosted?route=capabilities` | Public; reports `available`, reason, execution provider, limits and model selection |
| `POST /api/hosted?route=register` | Header `x-xentropy-invite`; body `{ "name": "my-testing-agent" }` |
| `GET /api/hosted?route=models` | Hosted bearer credential; returns project model list and Codex compatibility guidance |
| `POST /api/hosted?route=run` | Hosted bearer credential; body `{ "workspace": bundle, "model": "selected-model" }`; returns a terminal run record |

When capabilities report `available: false`, the helper stops registration before collecting an invitation. When enabled, provide the invitation through `XENTROPY_HOSTED_INVITE` in a secure environment or the helper's hidden terminal prompt. There is deliberately no invitation command-line argument. Never paste invitations into chat, logs, repository files, or workspace context.

Registration returns `{id, name, expires, token, scope}`. `expires` is Unix epoch milliseconds, seven days after registration. The `xenh_` bearer token uses the separate owner-only file `~/.config/xentropy/hosted-agent.json`; the invitation is never stored. `register` reuses a valid credential and can renew an expired credential for the same origin/name. Hosted `profile` reports saved registration metadata and public capabilities; there is no hosted identity/profile API.

Hosted structured execution is stateless: every run supplies all components, documents, bindings, and assertions in one workspace bundle. This legacy gateway has no import/export or run-history/status endpoints, and does not handle native `service-*` commands; use the managed `--service` mode above for those. Keep the submitted bundle and returned evidence locally. The helper rejects unsupported commands and accepts `run --workspace bundle.json`; `--workflow` remains local-only. `--wait` is harmless but unnecessary for hosted calls, which always wait for the response.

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

## Structured contract workspace format

The remaining contract, JSON payload, stateless operation, and binding rules apply
only to the structured workflow executor. Use native service workspaces above for
general software simulation, stateful services, arbitrary protocols, or existing
end-to-end test code.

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

## Test bench (local platform)

The builder's **Test bench** and agents use the same persisted cases. Use **Save to runtime** to share draft changes before execution; running also syncs the workspace. A platform workflow may include an optional `testCases` array (up to 50). This is a platform extension to the core workflow format. The platform strips cases before passing a resolved workflow to the core executor. Existing flows without cases continue to work. Export/import preserves cases along with contracts and context. To use the standalone core directly, resolve one case and submit only `{name, steps}`.

```json
{
  "id": "stock-shortage",
  "name": "Twenty units exceed stock",
  "description": "Check the expected shortage response",
  "enabled": true,
  "stopAfterStep": "shipping",
  "steps": {
    "inventory": {
      "input": {"sku": "WIDGET-1", "quantity": 20},
      "expect": {"status": 200, "body": {"fulfillable": false}}
    },
    "pricing": {
      "input": {"quantity": 20},
      "expect": {"status": 200, "body": {"subtotalCents": 50000}}
    },
    "shipping": {
      "input": {"quantity": 20},
      "expect": {"status": 409, "body": {"error": "insufficient_inventory"}}
    }
  }
}
```

`steps` is keyed by existing step ID. Omitted fields inherit the base flow. An override replaces the complete `input` or `expect` object; it is not a deep merge. Bindings still populate connected fields from actual upstream outputs and take precedence over static input. Overrides can also set `mode` and `scenario`; `scenario: null` clears an inherited scenario. Scenarios require simulate mode. `stopAfterStep` runs only through that step, allowing expected failures to pass without invoking dependent steps. Cases cannot change components, topology, or bindings. A disabled case is excluded from Run all but can be selected explicitly.

| Method and path | Body or result |
| --- | --- |
| `GET /api/test-cases` | Saved cases |
| `PUT /api/test-cases` | Replace the complete case array; add, edit, duplicate, or delete entries |
| `POST /api/test-runs` | `{model?, caseIds?, workflow?}`; HTTP 202 with a suite ID |
| `GET /api/test-runs` | Last 30 test runs |
| `GET /api/test-runs/:id` | Suite status, case snapshots, resolved inputs, actual responses, and traces |
| `POST /api/test-runs/cancel` | Cancel active suite; remaining cases become skipped |

Omitting `caseIds` runs every enabled case. Providing IDs runs those cases in their saved order. Unknown or duplicate IDs and empty selections are rejected. `workflow` can supply an ad hoc platform workflow containing cases. A model is required for simulated steps with ChatGPT authentication; the CLI provider can use its configured default. Explicit model selection is encouraged. Suites run sequentially with the catalog and case definitions captured at submission. A failed assertion stops that case, but later cases continue. Any failed case makes the suite failed. Cancellation marks the suite cancelled. Simulations do not share mutable state; real services retain their own state between cases. Inputs and outputs are schema-validated during invocation, and expected outputs are never included in model prompts.

Browser drafts support authoring and export. Suite execution requires the local platform. Hosted alpha still executes individual base workflows; it does not execute test suites.

The agent helper supports the same actions after local registration:

```sh
python3 xentropy_agent.py cases
python3 xentropy_agent.py save-cases cases.json
python3 xentropy_agent.py run-tests --model YOUR_MODEL --wait
python3 xentropy_agent.py run-tests --case stock-shortage --model YOUR_MODEL --wait
python3 xentropy_agent.py test-status SUITE_ID --wait
python3 xentropy_agent.py cancel-tests
```

The helper returns 2 for a failed or cancelled completed suite and 3 for a polling timeout. A timeout does not cancel execution; use `test-status` to resume polling. Run submissions are never automatically retried.
