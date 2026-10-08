---
name: xentropy-workflows
description: Connect a coding agent with human-approved account access, build hosted service simulations from native files, run workflow tests, and inspect retained history and analytics on Xentropy.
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

Request a separate agent credential with only the scopes needed for the task:

```sh
python3 xentropy_agent.py --base-url https://SERVICE_ORIGIN discover
python3 xentropy_agent.py --base-url https://SERVICE_ORIGIN register --name workflow-agent --scope workspaces:write --scope workspaces:run
python3 xentropy_agent.py auth-status --wait
python3 xentropy_agent.py plans
python3 xentropy_agent.py credits
```

Give the returned approval link and code to the human principal. They sign in,
review the agent name and permissions, choose an expiry, and explicitly approve
or deny. Never approve on their behalf or use their session to approve yourself.
Approval is pending for ten minutes; access can last 1–30 days and is revocable
from the account's Agent access panel. The agent name is self-reported.

`workspaces:read` is required and reads all workspaces, files, history, analytics,
and credits in that principal's account. `workspaces:write` permits creation;
`workspaces:run` permits Run and Run cancellation; `workspaces:prepare` permits Prepare
and preparation cancellation, including model credits. Request Prepare only when needed.
Scope approval permits API access; it does not authorize unrelated tasks or spend.
Perform operations within the user's instructions and approved credit budget.

The helper creates a secret locally and sends only its hash for registration.
It stores the secret in an owner-only, origin-bound file outside the repository:
`~/.config/xentropy/service-agent.json`. Do not print it or place it in chat,
source, a URL, or uploaded files. Use a separate `--config` for each agent/account.
Existing credentials are never overwritten by registration. Pending agents cannot
use account APIs. `auth-status` observes the poll interval and stops on transport
errors; a lost registration response requires a new request with a separate config.

`connect` can import an already approved agent credential through the secure
`XENTROPY_SERVICE_TOKEN` environment or a hidden terminal prompt. Existing human
Clerk session and operator-key configurations remain supported. For human Clerk
sessions, use a current session JWT from the signed-in application; never request
a password or Clerk secret key. The helper cannot refresh that JWT. If agent access
expires or is revoked, request a new human approval with a separate config; do not
fall back to a human credential. See the [API reference](references/api.md) for
registration and scope details.

## Create, inspect, and run

Write concise UTF-8 instructions and select relevant context for upload.
`--directory` packages source, documentation, tests, and binary fixtures while
preserving relative paths, original bytes, and executable flags. Standard credential filenames
and dependency directories are omitted. A connected secret in instructions or
selected file bytes is rejected before upload. Review the selected files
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
python3 xentropy_agent.py history --workspace WORKSPACE_ID
python3 xentropy_agent.py run-details RUN_ID
python3 xentropy_agent.py run-files RUN_ID --snapshot input
python3 xentropy_agent.py analytics --days all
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
if prices have changed. Check cancellation and cleanup evidence. Use `history` and `run-details` for the
recorded actor, immutable input hash, actual outcome, timestamped logs, lifecycle
events, and charge. `run-files` prints retained file bytes without altering them.
Missing legacy evidence stays unknown; analytics excludes unknown outcomes from
pass-rate calculations.

Upload limits are 500 files, 8 MiB decoded total, and 256 KiB instructions. Native
file formats do not need conversion; interpretation depends on available sandbox
tools. Repository demo fixtures are for contributor verification. Customers open
examples inside the platform, review the draft, and explicitly choose Prepare or
Run; loading an example never spends credits.
