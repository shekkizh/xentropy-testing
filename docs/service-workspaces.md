# Service workspaces

A service workspace is instructions plus files and a command. Use it to simulate
an unavailable service, start a collection of components, or run existing clients
and end-to-end tests. The coding agent can read and write ordinary files while
preparing the implementation. Requests and responses go directly between native processes.

## Start from instructions and files

Start the local platform using the repository's setup instructions:

```sh
npm ci
npx codex login
npm start
```

Open `http://127.0.0.1:4317/services`.

1. Give the workspace a name and describe the behavior and testing task. Include
   service routes or protocols, local ports, dependency expectations, and the
   existing client or test command when known.
2. Enter an existing absolute **Working directory** and optional additional file
   or folder paths. Local setup saves references only; it does not scan, read,
   upload, or copy their contents. Files remain in their original locations, and
   later changes are visible to preparation and execution. Local referenced files
   have no upload byte limit. Preparation may edit files in the working directory.
   Paste absolute paths or drop path text / `file://` URLs. Ordinary browser file
   drops hide absolute paths, so the UI asks for the original path instead of
   reading bytes or guessing from a filename.
3. Create the workspace, select an available model, and choose **Prepare with
   Codex**. The agent prepares runnable files and a `run.sh` entrypoint.
4. Inspect generated files in the original working directory and review the
   preparation output. Local export saves the directory and path references only.
5. Choose **Run workspace**. This executes the workspace command on your machine
   with local network access. Run trusted code. Watch output and cancel when done.

If the supplied files already run, expand **Use an existing launch command**
and enter the executable and arguments, one per line. You can run a created
workspace directly without preparation. The default command is `sh run.sh`.

The generated command can keep a server running or execute a test suite. A server
stays in `running` while clients connect directly to its advertised address, up
to the local run deadline (30 minutes by default). Preparation has a separate
10-minute deadline. A
zero exit code produces `passed`; a nonzero exit produces `failed`. These are
process results. Behavioral success depends on the assertions in your tests.

For example, attach a REST client, an RPC/CBOR fixture, a service description, and
an integration test. Ask Codex to implement the missing component and preserve
the same routes, message framing, and content types. The client talks directly to
the resulting process. Xentropy does not rewrite the payload to JSON.

## Remote file uploads and browser drafts

The public `/services` page drafts remote uploads. Once connected to an operator's
hosted runtime, drag in files or folders, or use **Add files** / **Add folder**.
There is no MIME/extension allowlist: source, Markdown, PDF, office documents,
images, archives, audio/video, and arbitrary binary fixtures keep their original
bytes. Whether Codex can interpret a format depends on its available tools; the
platform does not convert or guarantee interpretation of every format.

Remote upload limits are 500 files, 8 MiB decoded total, 256 KiB typed instructions,
and 16 MiB per management request. Folder contents become the workspace root;
nested paths are preserved. Folder intake skips common credential names/locations
and dependency caches and reports skipped entries. `.git`/`.codex` paths, traversal,
symlinks, and special filesystem entries are not portable uploads. These are path
and resource safeguards, not document-format restrictions.

Remote drafts and exports contain file bytes. Local drafts and exports contain
paths only and must be used on the machine where those paths exist. Import requires
the matching execution mode. Switching to a remote connection never dereferences
or automatically uploads saved local paths: explicitly select the files to share.
Browser drafts can be removed by clearing this site's storage.

## Local API

Browser calls use the same local session cookie and `x-xentropy-csrf` value as the
platform. Agent calls use a registered bearer credential. Keep credentials outside
workspace files. The same authorization rules apply to creation, preparation,
execution, cancellation, and exports.

| Request | Result |
| --- | --- |
| `GET /api/service-workspaces` | Saved workspace records |
| `POST /api/service-workspaces` | Create from `{name, instructions, directory, paths?, command?}` |
| `GET /api/service-workspaces/:id` | Current state, command, output, and error |
| `POST /api/service-workspaces/:id/prepare` | Start preparation with `{model?}`; returns 202 |
| `POST /api/service-workspaces/:id/run` | Run the command with `{}`; returns 202 |
| `POST /api/service-workspaces/:id/cancel` | Cancel preparation or the running process |
| `GET /api/service-workspaces/:id/export` | Export instructions, command, working directory, and paths only |

`directory` is an existing absolute working-directory path; `paths` contains
optional absolute regular-file or folder references, resolved on this machine.
A command is an argument array such as `["sh", "run.sh"]`. Local creation rejects
`files` payloads; it does not materialize an uploaded workspace. Local records
include `local: {directory, paths}`. Two workspaces cannot operate concurrently in
the same local directory. Missing or retargeted paths fail explicitly.

A record includes `id`, `name`, `instructions`, `command`, `state`, and `output`,
with optional error and timestamps. States are `draft`, `preparing`, `ready`,
`running`, `passed`, `failed`, and `cancelled`. Poll the record for progress and
retain the export and test output as evidence. A prepared workspace has not run;
report preparation and actual execution separately.

## Hosted execution

On the remote `/services` page, sign in or create a Clerk account, enter the
operator's deployed HTTPS runtime origin, then connect. Use the account menu to
manage the profile or sign out. The browser requests a fresh Clerk session JWT
for each API call and does not save tokens with drafts or exports. It checks the
runtime's advertised Clerk instance before sending tokens, and clears account
records when the signed-in user changes. No remote backend is currently deployed;
see [hosting status and deployment](hosting.md).
The built static page contains Clerk configuration. The `npm start` local page
serves the local editor without Clerk; use the built remote page for Clerk-backed
hosted connections. Its legacy operator-key connection form cannot authenticate
to a Clerk-only backend.
The runtime must allow the page's exact origin. Model choices and preparation
availability come from its capabilities. The connection also displays remaining
monthly credits and their reset time. Preparation may be disabled even when
running existing code is available; use an existing launch command in that case. To move prepared local code remotely,
select its source files or directory for upload explicitly.

Select the files to upload explicitly; saved local path references cannot be sent
to the hosted runtime. The remote create body is `{name, instructions, files, command?}`.
Each file contains `{path, content, encoding: "base64", executable?}`; UTF-8 text
may omit encoding or use `utf8`. This is automatic transport packaging. Each hosted
**Prepare** or **Run** starts a fresh Vercel Sandbox microVM with a 240-second
deadline, including provisioning, plus up to 30 seconds for independent cleanup.
The command should start its services, exercise native clients, and exit with the
test status. Arbitrary public ports and persistent server sessions are not exposed.
Uploaded and generated files are retained by the control plane; running processes,
dependency directories, and caches are not. Put dependency installation in the
launch command so the next VM can reproduce the environment. Stop uncertainty is
reported as `cleanup: "unconfirmed"`, not successful cleanup.

Clerk users and invited legacy accounts have an active free subscription: $0/month, including $5 in
simulation credits each UTC calendar month. Credits do not roll over, no card is
required, and there is no automatic overage. Prepare reserves a fixed Xentropy
credit price for the requested model; Run reserves a fixed price and uses no model.
`GET /v1/plans` publishes configured prices. Execution pauses when the remaining
balance cannot cover an operation. Shared worker availability remains operational;
there are no account call-count or daily/minute admission quotas.

Each admitted attempt consumes its reserved credits, including failed and
indeterminate operations. Creating, reading, exporting, and cancelling a workspace
do not start a charged operation. Invalid requests and matching retained replays
consume no additional credits. After an ambiguous connection failure, use
**Recover last request**; the same operation key retrieves evidence without
creating another worker or charge. See [credit semantics](sandbox-service.md).

The managed API mirrors the local routes under `/v1/workspaces`. Creation returns
201 and a record. `prepare` and `run` wait synchronously and return
`{callId, replayed, record, spec, hosting, charge}`; both require an 8–128 character
`Idempotency-Key`. `prepare` requires an approved `model` and accepts optional
`creditRateVersion`; `run` accepts `{}` or `{creditRateVersion}`. To require a
quoted price, use the operation's 64-character lowercase hexadecimal `rateVersion`
from capabilities or plans. A stale quote returns 409 `credit_price_changed`
before admission. The browser refreshes prices before each fresh operation and
shows its returned charge. Recovery retains the original request and price version.
Read the workspace during execution for its active state, or POST `cancel`.
Authenticated routes require `Authorization: Bearer SESSION_JWT` in Clerk mode.
The backend verifies the signature, expiry, configured issuer, and exact authorized
frontend origin (`azp`); it creates or retrieves the account by Clerk issuer and
user ID. Email or display-name changes do not create another balance. Operator
credentials are rejected in this mode. Deployments without Clerk retain the
legacy operator-key mode. Another account cannot list or access its workspaces. `/v1/subscription` and `/v1/usage` expose
the remaining monthly credits and per-operation credit charges. A completed
idempotent replay returns the original
operation's result, even if a later operation changed the workspace.

The Python helper uses the same workspace commands locally and remotely:

```sh
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN discover
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN connect
python3 xentropy_agent.py --remote create --name "Native workflow" --instructions instructions.md --directory ./context --command sh run.sh
python3 xentropy_agent.py --remote run WORKSPACE_ID
python3 xentropy_agent.py --remote export WORKSPACE_ID --output result.json
```

`connect` reads `XENTROPY_SERVICE_TOKEN` or a hidden terminal prompt, verifies the
account, and saves an owner-only, origin-bound credential outside the repository.
For Clerk, provide a current session JWT from the signed-in application. It expires
quickly and the helper cannot refresh it. Renew with a fresh token and `connect`
for the same account; use a separate `--config` for another account or to migrate
an old operator-key connection. A Clerk API secret is never a user credential.
Each operation prints its recovery key before submission. On an unknown outcome,
repeat that command with `--idempotency-key SAME_KEY`; the helper never retries
automatically. For enabled preparation, use
`--remote prepare WORKSPACE_ID --model APPROVED_MODEL`.

### Operator configuration

Run one persistent managed control plane using `npm run build` then
`npm run start:service`. Follow [account setup](sandbox-service.md); give the
process one durable `XENTROPY_SERVICE_DATA_DIR`. Do not run multiple replicas or
place its ledger in a stateless function. Configure these environment variables
through the deployment's secret/configuration store:

| Variable | Purpose |
| --- | --- |
| `XENTROPY_HOSTED_SANDBOX=vercel` | Select sandbox provider |
| `XENTROPY_SERVICE_WORKSPACES=1` | Enable hosted generic execution |
| `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Complete external-host Sandbox authentication; Vercel-hosted environments may instead use `VERCEL_OIDC_TOKEN` |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Clerk instance for static UI and fallback backend publishable key |
| `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` | Matching backend Clerk instance; secret is server-only |
| `XENTROPY_CLERK_AUTHORIZED_PARTIES` | Exact frontend origins accepted in Clerk session `azp`; defaults to browser origins |
| `CLERK_JWT_KEY` | Optional Clerk public verification key for backend |
| `NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` | Optional static UI default for an actually deployed HTTPS backend |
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
collector stops candidate processes before exporting byte-preserving artifacts.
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
not start a second OS sandbox inside that VM. Local preparation continues to use
Codex's workspace-write mode. This is operator-controlled runtime configuration,
not an option accepted from uploaded files or API callers.

## Verification

Run `npm test` and `npm run test:ui` for deterministic runtime, intake, process
cleanup, and browser regressions. `npm run test:service-live` uses your Codex
login to prepare a small service from a Markdown spec, verifies that the supplied
client stays unchanged, and runs native REST and CBOR calls. It saves the actual
result in `artifacts/service-live.json`; it is a live model call, separate from
the standard validation suite.

`npm run test:service-hosted-live` checks a supplied native workflow in real
Vercel Sandbox capacity using operator credentials. Set
`XENTROPY_HOSTED_LIVE_PREPARE=1`, `XENTROPY_SERVICE_TRUSTED_PREPARATION=1`, and
`CODEX_MODEL` to include one live preparation and one run in the original working directory.
The script allocates at most three VMs, checks that the existing client remains
unchanged, requires confirmed cleanup, and writes sanitized results to
`artifacts/service-hosted-live.json`. This validation consumes provider capacity;
it is separate from `npm test` and does not deploy a public endpoint.
