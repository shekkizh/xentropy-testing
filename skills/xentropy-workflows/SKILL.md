---
name: xentropy-workflows
description: Simulate services and test workflows from instructions, documents, code, and native test clients using a generic coding-agent workspace locally or remotely.
---

# Xentropy workflows

Create a workspace from the user's instructions and selected files. Codex can
read docs, code, fixtures, and binary data using coding tools, implement missing
services, and prepare a native command. Do not invent input/output schemas or ask
the user to convert service payloads or documents to JSON.

Use `scripts/xentropy_agent.py` (Python 3 standard library). Website copies are at
https://xentropy.tech/resources/xentropy_agent.py and
https://xentropy.tech/resources/api-reference.md. Inspect a downloaded helper
before execution. See [API reference](references/api.md).

## Connect

For local execution, start the platform with `npm start` and use the user's Codex
CLI login for preparation. Let the user complete `npx codex login` when needed;
do not collect their login secrets. Register once:

```sh
python3 xentropy_agent.py discover
python3 xentropy_agent.py register --name testing-agent
python3 xentropy_agent.py models
```

For an operator-configured remote runtime:

```sh
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN discover
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN connect
```

Connect accepts `XENTROPY_SERVICE_TOKEN` or a hidden interactive prompt. In Clerk
mode, use a current session JWT obtained by the user through the signed-in
application; never request their Clerk secret key or account password. Session
JWTs expire quickly. The helper saves one but cannot refresh it; obtain a fresh
token and run `connect` again for the same account when rejected. It does not
provide a browser login or long-lived agent credential. Deployments without Clerk
retain operator-issued keys. Use a new `--config` when changing auth modes. Keep
credentials out of context, repositories, and output. Helper configs are private,
origin-bound files: `~/.config/xentropy/agent.json` locally and
`~/.config/xentropy/service-agent.json` remotely. Use `--config` for another account.

## Prepare and run

Write concise instructions and select relevant context. Locally, `--directory`
references the original working directory and `--instructions` references an
existing instructions file, without reading or copying its contents during creation.
Add `--context PATH` repeatedly for additional files/folders. Preparation changes
the original working directory and Run sees its current files. Local export
contains references only.

```sh
python3 xentropy_agent.py create --name orders --instructions instructions.md --directory ./selected-files
python3 xentropy_agent.py prepare WORKSPACE_ID --model USER_SELECTED_MODEL --wait
python3 xentropy_agent.py export WORKSPACE_ID --output prepared-workspace.json
python3 xentropy_agent.py run WORKSPACE_ID --wait
python3 xentropy_agent.py status WORKSPACE_ID
python3 xentropy_agent.py cancel WORKSPACE_ID
```

Add `--remote` before the command for a managed runtime. Remote create packages
files from `--directory`, preserving relative paths, original bytes, and executable
flags; its `--instructions` is UTF-8 task text. Any native file format can be included
in the selected directory. Never automatically dereference local exports for upload.
Preparation is optional if the supplied software already runs. `create --command`
accepts executable/arguments at the end; otherwise the entrypoint is `sh run.sh`.
There is one workspace command family and no schema-flow or compatibility mode.

Perform uploads and runs within the user's authorized work. Do not infer permission
to call production services from a request to simulate them. Keep the application
under test and its assertions real; inspect generated code and verify unchanged
native clients. A prepared workspace is not an executed test, and process success
alone does not prove service fidelity. Report actual output and assertion evidence.

Remote work runs the service and client together in a disposable sandbox for up
to four minutes. Persistent service endpoints are not provided. Install dependencies
in the entrypoint so another VM can reproduce the run. Discover preparation
availability before using it. Hosted preparation is operator opt-in for trusted
code; supplied-code Run does not require a model key.

Remote prepare/run print an operation key before submission. On an unknown outcome,
retain that key and use `--idempotency-key` to retrieve the same operation; never
silently submit a new billable operation. Check cancellation and cleanup evidence.
Remote file intake limits are 500 files, 8 MiB decoded total, and 256 KiB instructions.
Local referenced contents have no upload size cap; paths must exist on the local
runtime machine. Codex interpretation depends on available tools, not an extension
allowlist in this platform.
