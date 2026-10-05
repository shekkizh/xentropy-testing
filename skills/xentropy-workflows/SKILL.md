---
name: xentropy-workflows
description: Simulate services and test workflows from instructions, documents, source code, and native test clients. Use coding-agent service workspaces without input/output schemas or payload conversion; retain structured contract workflows when explicitly useful.
---

# Xentropy workflows

Start with a native service workspace for general service simulation and end-to-end testing. Give the coding agent the user's instructions, context files, code, and existing clients/tests. The agent prepares executable service implementations and a test command. Service traffic uses actual sockets and the protocol selected by the user's software: REST, RPC, CBOR, binary, or other formats supported by that software. Do not invent JSON input/output contracts or ask the user to convert native payloads to JSON.

JSON on the workspace management API is only a control-plane envelope; binary files travel as base64 and are restored byte for byte. It does not define or transform the services' traffic. The structured workflow executor remains available for users who explicitly want schema validation and step assertions.

Loading this skill does not register an agent, upload context, or start a run. Perform those actions when they are part of the user's requested work. Do not publish the platform source or infer permission to call a production service from a request to mock it.

## Connect

The native service workspace requires the local platform runtime. It uses the
runtime's configured Codex CLI or connected ChatGPT authentication for preparation.
For an existing **structured
contract workspace**, the public core CLI also runs directly without a platform
server or agent registration:

```sh
npm install https://github.com/shekkizh/xentropy-core/releases/download/v0.1.0/xentropy-core-0.1.0.tgz --allow-remote=root
npx xentropy validate workspace.json
npx codex login
npx xentropy run workspace.json --model MODEL_SELECTED_BY_USER --trace workflow-trace.json
```

Use the user's own Codex authentication. If login is needed, have them complete
the normal Codex login flow; do not collect passwords or tokens. The public
package validates the same versioned bundle and reports actual responses,
resolved inputs, revisions and execution sources. Inspect its JSON trace and
exit status before reporting success. The package's README and source are at
https://github.com/shekkizh/xentropy-core. A drafted export is not a live run.

For platform API integration, use the execution environment the user selects. The local runtime defaults to `http://127.0.0.1:4317`. Generic native workspaces also support an operator-configured managed hosted runtime through `--service`. Discover its workspace and preparation capabilities before promising execution. The separate `--hosted` endpoint supports legacy structured workflows. If no compatible runtime is available, prepare the instructions and native source/context directory and report that live testing is pending. Do not replace it with a restrictive contract workflow simply to fit a hosted endpoint.

Use the bundled `scripts/xentropy_agent.py` (Python 3 standard library only). When reading this skill from the website instead of an installed plugin, its helper and reference are available at:

- https://xentropy.tech/resources/xentropy_agent.py
- https://xentropy.tech/resources/api-reference.md

Download the helper to the task's working area and inspect it before executing it. It does not require platform source access. Keep credentials outside the repository. Local credentials default to `~/.config/xentropy/agent.json`; legacy hosted credentials use `~/.config/xentropy/hosted-agent.json`; managed service credentials use `~/.config/xentropy/service-agent.json`. All are owner-only and bound to their origin and execution mode.

For the local runtime:

```sh
python3 scripts/xentropy_agent.py --base-url http://127.0.0.1:4317 discover
python3 scripts/xentropy_agent.py --base-url http://127.0.0.1:4317 register --name my-testing-agent
python3 scripts/xentropy_agent.py models
python3 scripts/xentropy_agent.py profile
```

Registration creates a workspace agent credential, not an OpenAI account or API key. The runtime uses its configured Codex CLI login or the user's browser-connected ChatGPT account. If the runtime requests account connection, have the user finish that flow in the local browser. Do not collect ChatGPT passwords, tokens, or an API key. Reuse a valid agent credential instead of creating one for every task.

## Native service workspace

Choose only the source, context, and fixtures needed for the user's test. Keep the
files in their original formats and directory structure. Write plain instructions
describing the services to simulate, the real dependencies to connect, protocol
behavior, and how existing clients should exercise the end-to-end flow. Reuse the
user's tests and protocol libraries. Describe missing information instead of
inventing passing behavior. No component form or JSON schema is required.

```sh
python3 scripts/xentropy_agent.py service-create --name "Checkout prototype" --instructions instructions.md --directory ./prototype-context
python3 scripts/xentropy_agent.py service-prepare WORKSPACE_ID --model MODEL_SELECTED_BY_USER --wait
python3 scripts/xentropy_agent.py service-export WORKSPACE_ID --output prepared-service.json
python3 scripts/xentropy_agent.py service-run WORKSPACE_ID --wait
python3 scripts/xentropy_agent.py service-status WORKSPACE_ID --wait
```

`service-create` copies nested Markdown, source files, and binary fixtures without
rewriting them, and preserves whether a file is executable. It omits `.git`, dependency/cache directories, common credential
locations, `.env` files, and private-key files; it rejects symlinks and colliding
paths. Select context deliberately: exclusions are conveniences, not a secret
scanner. Limits are 500 files, 8 MiB of decoded files, 256 KiB of UTF-8 instructions,
and 16 MiB per management request.

The default command is `sh run.sh`. Preparation lets Codex build the service and
test setup from the files and instructions. Inspect the prepared files and command
before execution. If a working test command already exists, supply it as the last
option, for example `--command python3 tests/e2e.py --verbose`, and run directly
without preparation. Commands are argument arrays; use `sh run.sh` for shell
orchestration. Arrange service startup, readiness, client tests, and teardown in
that command. Native service code runs on the local machine with its runtime
user's permissions and networking; use trusted code and dependencies.

Preparation reaching `ready` means code is prepared, not that tests passed.
`service-run` starts the configured command separately. Report workspace ID,
state, command, captured output/error, and the actual tests and protocols exercised.
`passed` means the command exited zero; assess the test output before claiming
end-to-end coverage. Do not change assertions to make a failure pass.

Use `service-list`, `service-status ID`, `service-cancel ID`, and
`service-export ID --output new-file.json` for ongoing work. Exports retain the
full file bytes and configuration in a management archive; users do not need to
author that JSON. Polling timeout exits 3 without cancelling active work; failed
or cancelled completion exits 2. Resume polling with `service-status --wait`.
Never automatically repeat a preparation or run after a transport timeout.

## Hosted native service workspaces

Use the operator-provided HTTPS runtime origin; do not assume the public website
is the managed execution host. In the browser, `/services` supports dragging files
and folders and connecting a hosted runtime with an in-memory service credential.

```sh
python3 scripts/xentropy_agent.py --service --base-url https://RUNTIME_ORIGIN discover
python3 scripts/xentropy_agent.py --service --base-url https://RUNTIME_ORIGIN connect
python3 scripts/xentropy_agent.py --service models
python3 scripts/xentropy_agent.py --service service-create --name "Native workflow" --instructions instructions.md --directory ./context --command sh run.sh
python3 scripts/xentropy_agent.py --service service-run WORKSPACE_ID
python3 scripts/xentropy_agent.py --service service-export WORKSPACE_ID --output result.json
```

`connect` reads the operator-issued credential from secure `XENTROPY_SERVICE_TOKEN`
or a hidden terminal prompt. Never put credentials in arguments, chat, workspace
files, or logs. Saved credentials are reusable only with the matching origin/mode.
Use `--service service-prepare WORKSPACE_ID --model APPROVED_MODEL` only when
`serviceWorkspaces.prepareAvailable` is true. Preparation can be unavailable
while running supplied code is available; do not claim it is enabled from the
top-level component capability flag.

Hosted preparation and execution each use a fresh VM, with a 240-second total
deadline and up to 30 seconds of cleanup. Run a bounded service-plus-client/test
command and inspect its actual output. Native protocols and binary fixtures stay
unchanged. No persistent public service ports are exposed. Include dependency
installation in the launch command because dependencies/caches are not exported.
The account retains workspace files and operation evidence.

Each prepare/run consumes one admission shared with component calls, including
failed operations. The free pilot allows 10/month, 2/day, 1/minute, and one
concurrent account operation, within global caps. The helper prints an operation
key before submission. After an unknown outcome, recover using the same command
and `--idempotency-key SAME_KEY`; do not start another operation or invent a result.
Report `record.state`, output, and `hosting.cleanup`. Unconfirmed cleanup remains
unconfirmed. Preparation's requested-model allowlist and VM admission counts are
not inference-spend caps. Hosted preparation is an operator opt-in for trusted code;
do not enable it for untrusted tenants without an enforcing model relay.

## Optional hosted structured workflows

For hosted execution, use explicit `--hosted` on every command:

```sh
python3 scripts/xentropy_agent.py --hosted discover
python3 scripts/xentropy_agent.py --hosted register --name my-testing-agent
python3 scripts/xentropy_agent.py --hosted models
python3 scripts/xentropy_agent.py --hosted run --workspace workspace.json --model MODEL_SELECTED_BY_USER
```

Continue registration only when discovery returns `available: true` and hosted testing is requested. Registration reads the private invitation from `XENTROPY_HOSTED_INVITE` or a hidden terminal prompt; never put it in command arguments, chat, source files, or logs. The helper never stores it. Hosted agent credentials expire after seven days; `register` renews an expired credential for the same origin/name. Keep the user's existing authorization scope when deciding whether to execute.

Hosted runs submit one complete bundle and wait synchronously for terminal evidence. They do not import a saved workspace or create a browsable run history. Hosted `import`, `export`, and `status` are unsupported; use the builder to edit/export bundles and save the returned run evidence. A failed request or disconnected client has an uncertain outcome, so do not retry a run automatically. Limits are four steps and four minutes of execution; the client allows additional cleanup time. Hosted `profile` shows saved registration metadata and public capabilities, not a server identity record.

The hosted deployment operator supplies OpenAI API access for Codex and Vercel sandbox access. This does not delegate or upload the user's local ChatGPT login. Local subscription access remains the primary path. No alternate model agent or fabricated simulation substitutes for Codex.

## Structured workflow compatibility

Read [references/api.md](references/api.md) when authoring a bundle or calling the API directly. A bundle contains component definitions, the exact text documents listed by each definition, and an ordered workflow. Keep context focused on the behavior being simulated; include schemas, failure conditions, and concrete examples from the user's source material. Record gaps rather than inventing successful behavior.

Use `simulate` for unavailable services. Attach a real endpoint and select `real` only when testing that service is in scope. Use `auto` when the user wants a real service first and explicitly safe simulation fallback. Keep the contract, bindings, and assertions stable when changing execution mode. Add an expected execution source when the test specifically needs to detect or verify fallback; otherwise omit it so behavioral assertions survive implementation swaps.

For local execution, start from an export when extending an existing workspace. Import replaces its component catalog and flow; preserve a backup before replacing work the user still needs.

```sh
python3 scripts/xentropy_agent.py export --output workspace-before.json
python3 scripts/xentropy_agent.py import workspace.json
python3 scripts/xentropy_agent.py run --model MODEL_SELECTED_BY_USER --wait
```

Use the exact model selected by the user from `models`, or the local configured `codex-default` only when the user chooses that option. The hosted catalog includes project models; choose one supported by Codex, since unsupported choices return an explicit error. Local `run --workflow flow.json` runs an alternate flow against the saved catalog without saving that flow. Local polling stops after at most 600 seconds; a timeout leaves the server run intact and reports its ID.

## Report evidence

Report the run ID and final state, each component's real/Codex source, tested assertions, failed or skipped dependencies, and any fallback reason. A recorded showcase or a drafted bundle is not a completed live run. Do not alter assertions merely to turn an unexpected result into a pass.

The structured simulator uses Codex read-only permissions, ephemeral conversations, temporary workspaces, and disabled command networking and host tools. These restrictions describe the structured executor, not native service commands. The run trace exposes this policy. Model/authentication traffic is still necessary. Real-service HTTP requests originate from the runtime outside that Codex permission boundary. When enabled, the hosted adapter runs the same compiled core in a disposable Vercel microVM and accepts only operator-approved HTTPS real endpoints. Report its cleanup state as returned; do not call an unconfirmed stop successful. There is no user billing in this alpha.

### Multiple cases on one flow

For a test bench, use the local platform's `workflow.testCases` extension and shared `GET/PUT /api/test-cases` API. Create named cases with per-step input, expected response, mode, or scenario overrides; use `stopAfterStep` for expected upstream errors. Preserve bindings and component topology. Case inputs and expected assertions replace those objects rather than deep-merging them. Expected outputs remain validation-only.

Use the helper's `cases`, `save-cases FILE`, `run-tests --model USER_MODEL --wait`, `test-status ID --wait`, and `cancel-tests` commands. `--case ID` can be repeated to select individual cases. Poll `/api/test-runs/:id` after the suite's HTTP 202 response; retain per-case traces and report failed and skipped cases accurately. Export/import preserves cases. This is a local platform extension, not yet a standalone core or hosted-suite capability; pass a resolved `{name, steps}` workflow to those individual-flow executors. See the [API reference](references/api.md).
