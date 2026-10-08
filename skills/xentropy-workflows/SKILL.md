---
name: xentropy-workflows
description: Build hosted service simulations from instructions, documents, source files, and native test clients, then prepare and run workflows on Xentropy.
---

# Xentropy workflows

Create a hosted workspace from the user's instructions and selected files. Codex
can read docs, code, fixtures, and binary data using coding tools, implement missing
services, and prepare a native command. Do not invent input/output schemas or ask
the user to convert service payloads or documents to JSON.

Use `scripts/xentropy_agent.py` (Python 3 standard library). Website copies are at
https://xentropy.tech/resources/xentropy_agent.py and
https://xentropy.tech/resources/api-reference.md. Inspect a downloaded helper
before execution. See [API reference](references/api.md).

## Connect to the platform

The helper always uses the hosted `/v1` API. Obtain the configured service origin
from the platform operator; the public website is not an execution endpoint.
Provide `--base-url`, `XENTROPY_SERVICE_URL`, or a previously saved hosted config.
There is no default endpoint. A missing deployment cannot be replaced by local
registration or execution.

```sh
python3 xentropy_agent.py --base-url https://SERVICE_ORIGIN discover
python3 xentropy_agent.py --base-url https://SERVICE_ORIGIN connect
python3 xentropy_agent.py models
python3 xentropy_agent.py plans
python3 xentropy_agent.py credits
```

`connect` accepts `XENTROPY_SERVICE_TOKEN` or a hidden interactive prompt. In Clerk
mode, use a current session JWT obtained by the user through the signed-in
application; never request their Clerk secret key or account password. Session
JWTs expire quickly. The helper saves one but cannot refresh it; obtain a fresh
token and run `connect` again for the same account when rejected. It does not
provide a browser login or long-lived agent credential. Deployments without Clerk
use operator-issued credentials. Use a new `--config` when changing auth modes or
accounts. Keep credentials out of context, repositories, and output. The default
config is the private, origin-bound `~/.config/xentropy/service-agent.json`.
Existing hosted configs are supported; local registration credentials are not.

## Create, inspect, and run

Write concise UTF-8 instructions and select relevant context for upload.
`--directory` packages source, documentation, tests, and binary fixtures while
preserving relative paths, original bytes, and executable flags. Secret-bearing
configuration and dependency directories are omitted. Review the selected files
before uploading. Do not include real service credentials in a simulation.

```sh
python3 xentropy_agent.py create --name orders --instructions instructions.md --directory ./selected-files
python3 xentropy_agent.py list
python3 xentropy_agent.py prepare WORKSPACE_ID --model USER_SELECTED_MODEL --credit-rate-version QUOTED_PREPARE_RATE
python3 xentropy_agent.py files WORKSPACE_ID
python3 xentropy_agent.py run WORKSPACE_ID --credit-rate-version QUOTED_RUN_RATE
python3 xentropy_agent.py status WORKSPACE_ID
python3 xentropy_agent.py cancel WORKSPACE_ID
python3 xentropy_agent.py usage
```

Read `plans` or `discover` for the published 64-character `rateVersion` for the
selected model or Run. Pass it with `--credit-rate-version` to require that quoted
price; a changed tariff is rejected before admission. Check available credits and
perform uploads, preparation, and runs within the user's authorized work.

`files` inspects the workspace's stored files through `/v1/workspaces/:id/files`.
There is no workspace archive export or local execution handoff. Preparation is
optional if supplied software already runs. `create --command` accepts an
executable and arguments at the end; otherwise the entrypoint is `sh run.sh`.

Keep the application under test and its assertions real; inspect generated code
and verify unchanged native clients. Do not infer permission to call production
services from a request to simulate them. A prepared workspace is not an executed
test, and process success alone does not prove service fidelity. Report actual
output and assertion evidence.

Prepare and Run execute in disposable hosted sandboxes for up to four minutes.
Persistent service endpoints are not provided. Install dependencies in the
entrypoint so another sandbox can reproduce the run. Discover preparation
availability before using it. Preparation is operator opt-in for trusted code;
supplied-code Run does not require a model key.

Prepare and Run print an operation key before submission. On an unknown outcome,
retain that key and the original parameters, inspect `status` and `usage`, then
use the same command with `--idempotency-key` to recover the same operation. Never
silently submit a new billable operation. A replay keeps the original charge even
if prices have changed. Check cancellation and cleanup evidence.

Upload limits are 500 files, 8 MiB decoded total, and 256 KiB instructions. Native
file formats do not need conversion; interpretation depends on available sandbox
tools. Repository demo fixtures are for contributor verification. Customers open
examples inside the platform, review the draft, and explicitly choose Prepare or
Run; loading an example never spends credits.
