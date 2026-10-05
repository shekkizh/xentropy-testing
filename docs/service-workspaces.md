# Service workspaces

A service workspace is instructions plus files and a command. Use it to simulate
an unavailable service, start a collection of components, or run existing clients
and end-to-end tests. The coding agent can read and write ordinary files while
preparing the implementation. Requests and responses do not pass through
Xentropy's JSON contract executor.

## Start from instructions and files

Start the local platform using the repository's setup instructions:

```sh
npm ci
npx codex login
npm run start:local
```

Open `http://127.0.0.1:4317/services`.

1. Give the workspace a name and describe the behavior and testing task. Include
   service routes or protocols, local ports, dependency expectations, and the
   existing client or test command when known.
2. Drag files or folders into the marked area, or use **Add files** / **Add folder**.
   The drop area also opens the file picker with Enter or Space. Docs, code, configuration, and binary fixtures
   retain their bytes and nested relative paths. Folder contents become the
   workspace root. Folder intake skips dependency caches and common credential
   files; review the selection before sharing it with Codex. File readers and dependencies must be available to the local tools;
   preserving a format does not guarantee every format can be interpreted.
3. Create the workspace, select an available model, and choose **Prepare with
   Codex**. The agent prepares runnable files and a `run.sh` entrypoint.
4. Inspect the generated files and preparation output. Download individual files
   or export the whole workspace for review and reuse.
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

## Browser drafts and portability

The public `/services` page can retain a draft in browser storage and export it.
Import that draft on the local `/services` page, or connect a configured hosted
runtime, to prepare and execute it. If the
browser's storage quota is exhausted, the page tells you to export the draft.
Creating a workspace sends the selected files to the connected runtime. Preparation
makes them available to Codex through the configured account.

The control API uses a JSON envelope with base64 file content. This is automatic
packaging, not a requirement that users convert service data or documents to JSON.
Limits are 500 files, 8 MiB of decoded file content, 256 KiB of instructions, and
16 MiB per API request. Folder selection places its contents at the workspace root and preserves nested
relative paths.

The legacy hosted workflow gateway, public core CLI, and existing `/builder`
continue to use `xentropy-workspace` JSON contracts. Their
schema requirements and JSON POST adapters do not apply to service workspace
processes. A service workspace export is a different format from a contract flow.

## Local API

Browser calls use the same local session cookie and `x-xentropy-csrf` value as the
platform. Agent calls use a registered bearer credential. Keep credentials outside
workspace files. The same authorization rules apply to creation, preparation,
execution, cancellation, and exports.

| Request | Result |
| --- | --- |
| `GET /api/service-workspaces` | Saved workspace records |
| `POST /api/service-workspaces` | Create from `{name, instructions, files, command?}` |
| `GET /api/service-workspaces/:id` | Current state, command, output, and error |
| `POST /api/service-workspaces/:id/prepare` | Start preparation with `{model?}`; returns 202 |
| `POST /api/service-workspaces/:id/run` | Run the command with `{}`; returns 202 |
| `POST /api/service-workspaces/:id/cancel` | Cancel preparation or the running process |
| `GET /api/service-workspaces/:id/export` | Export instructions, command, and workspace files |

Each file is `{path, content, encoding: "base64"}`; text can also use
`encoding: "utf8"` (or omit the encoding). An optional boolean `executable`
preserves whether the file should be executable on the local filesystem. The
browser preserves this flag in imports and exports; fresh browser file selections
do not expose it. `path` is relative to the
workspace; `content` preserves its original bytes. A command is an argument
array, such as `["sh", "run.sh"]`. The default is `sh run.sh`. It can start
services, call native clients, and run ordinary test tools.

A record includes `id`, `name`, `instructions`, `command`, `state`, and `output`,
with optional error and timestamps. States are `draft`, `preparing`, `ready`,
`running`, `passed`, `failed`, and `cancelled`. Poll the record for progress and
retain the export and test output as evidence. A prepared workspace has not run;
report preparation and actual execution separately.

## Hosted execution

On `/services`, expand **Connect hosted runtime**, enter the operator's HTTPS
runtime origin and service credential, then connect. The credential stays in
page memory; it is not saved with drafts, exports, URLs, or browser storage.
The runtime must allow the page's exact origin. Model choices and preparation
availability come from its capabilities. Preparation may be disabled even when
running existing code is available; use an existing launch command in that case.

Create a workspace with the same files and instructions used locally. Each hosted
**Prepare** or **Run** starts a fresh Vercel Sandbox microVM with a 240-second
deadline, including provisioning, plus up to 30 seconds for independent cleanup.
The command should start its services, exercise native clients, and exit with the
test status. Arbitrary public ports and persistent server sessions are not exposed.
Uploaded and generated files are retained by the control plane; running processes,
dependency directories, and caches are not. Put dependency installation in the
launch command so the next VM can reproduce the environment. Stop uncertainty is
reported as `cleanup: "unconfirmed"`, not successful cleanup.

Every preparation or run consumes one shared admission, including failed or
indeterminate operations. Component calls and generic workspaces use the same
account/global limits: the free account has 10 admissions/month, 2/day, 1/minute,
and 1 concurrent operation, within the service's daily/concurrency limits.
Creating, reading, exporting, and cancelling a workspace do not start billable
workers. After an ambiguous connection failure, use **Recover last request**;
the same operation key retrieves evidence without creating another worker.

The managed API mirrors the local routes under `/v1/workspaces`. Creation returns
201 and a record. `prepare` and `run` wait synchronously and return
`{callId, replayed, record, spec, hosting}`; both require an 8–128 character
`Idempotency-Key`. `prepare` requires an approved `model`; `run` accepts `{}`.
Read the workspace during execution for its active state, or POST `cancel`.
All routes use an account's operator-issued bearer credential. Another account
cannot list or access its workspaces. `/v1/subscription` and `/v1/usage` expose
shared admission counts. A completed idempotent replay returns the original
operation's result, even if a later operation changed the workspace.

The Python helper supports the managed service separately from the legacy
`--hosted` workflow gateway:

```sh
python3 scripts/xentropy_agent.py --service --base-url https://RUNTIME_ORIGIN discover
python3 scripts/xentropy_agent.py --service --base-url https://RUNTIME_ORIGIN connect
python3 scripts/xentropy_agent.py --service service-create --name "Native workflow" --instructions instructions.md --directory ./context --command sh run.sh
python3 scripts/xentropy_agent.py --service service-run WORKSPACE_ID
python3 scripts/xentropy_agent.py --service service-export WORKSPACE_ID --output result.json
```

`connect` reads `XENTROPY_SERVICE_TOKEN` or a hidden terminal prompt, verifies the
account, and saves an owner-only, origin-bound credential outside the repository.
Each operation prints its recovery key before submission. On an unknown outcome,
repeat that command with `--idempotency-key SAME_KEY`; the helper never retries
automatically. For enabled preparation, use
`--service service-prepare WORKSPACE_ID --model APPROVED_MODEL`.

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
| `XENTROPY_SERVICE_BROWSER_ORIGINS` | Comma-separated exact HTTPS page origins; no wildcard |
| `XENTROPY_SERVICE_ALLOW_LOCAL_ORIGINS=1` | Development-only permission to include HTTP loopback page origins |
| `XENTROPY_SERVICE_DOMAINS` | Optional exact public outbound hostnames; npm/PyPI registries are already allowed |
| `CODEX_API_KEY` | Operator-owned model access for preparation |
| `XENTROPY_SERVICE_MODELS` or `CODEX_MODEL` | Approved requested preparation models |
| `XENTROPY_SERVICE_TRUSTED_PREPARATION=1` | Explicitly enable model access for trusted preparation code; defaults off |

Include `dist-service-workspace/` in the deployment (`npm run build:service-workspaces`
stages it); the existing component/workflow adapters still need `dist-service-core/`
and `dist-core/`. Configure the HTTPS proxy for a 16 MiB body and at least a
300-second request timeout. Capabilities are configuration status, not a live
provider health check. No endpoint or deployment is created by changing these flags.

Vercel's egress firewall inserts model authorization outside the preparation VM.
The model key is never written to guest files or environment; Run receives no
model authorization. Private networks and metadata addresses are denied.
During trusted preparation, guest code can itself invoke the allowed Responses
routes using operator funding. The requested-model allowlist does **not** constrain
all guest requests, and admission quotas are **not** token or currency budgets.
Keep preparation off for untrusted public tenants; enabling that requires an
authenticated model relay that enforces model/request/token budgets. Existing-code
execution works without preparation access or a model key.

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
`CODEX_MODEL` to include one live preparation and one run of its exported files.
The script allocates at most three VMs, checks that the existing client remains
unchanged, requires confirmed cleanup, and writes sanitized results to
`artifacts/service-hosted-live.json`. This validation consumes provider capacity;
it is separate from `npm test` and does not deploy a public endpoint.
