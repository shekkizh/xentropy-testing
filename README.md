# Xentropy

Simulate services and test a complete workflow with a generic coding agent.
Provide instructions, docs, code, and existing clients. The agent prepares
ordinary runnable software; tests communicate through its native interfaces,
including REST, RPC, CBOR, text, and binary formats. No input/output contract or
service-payload conversion is required.

## Local setup

```sh
npm ci
npx codex login
npm start
```

Open `http://127.0.0.1:4317`. Describe the task, enter the existing working
directory and any additional context paths, and create a workspace. Local setup
stores paths only: no inputs are copied or uploaded. Preparation edits the original
working directory; Run uses the current files there. Prepare with Codex, inspect the generated files, then run. Existing
code can run directly with its own command. The default entrypoint is `sh run.sh`.
Set `CODEX_MODEL` to suggest a preparation model. Run uses no model.

Local execution runs trusted code on this machine. Local preparation uses the
machine's Codex CLI authentication in an isolated temporary Codex home. The
platform does not maintain a second browser account-login flow.

## Remote execution

The same setup page connects to an operator-provided HTTPS runtime. Remote setup
accepts drag-and-drop files and folders of any regular file type, preserving bytes.
It uploads instructions and files and runs the service and native client together in a fresh
Vercel Sandbox. Files and output persist; VM processes do not. Hosted execution
is bounded to four minutes, with no persistent public service ports.

See [workspace setup and API](docs/service-workspaces.md),
[operator deployment](docs/hosting.md), [account setup](docs/sandbox-service.md),
and [architecture](docs/architecture.md). Deployment and operator credentials
are required; building this repository does not create a public execution API.

## Agent integration

Use the bundled [agent skill](skills/xentropy-workflows/SKILL.md) and Python helper.
One command family manages native workspaces locally or with `--remote`:
`create`, `list`, `prepare`, `run`, `status`, `cancel`, and `export`.
The helper references local paths by default and packages file bytes only with `--remote`. Management metadata uses JSON;
the services' protocols remain unchanged.

## Development

```sh
npm run check
npm test
python3 -B -m unittest discover -s test -p 'agent_helper_test.py'
npm run build
npm run test:ui
```

The production build stages `dist-service-workspace/` and the static site in
`dist/`. Live checks are separate: `npm run test:service-live` uses Codex;
`npm run test:service-hosted-live` uses paid sandbox capacity. See the workspace
guide for their credentials and limits.

This platform has one generic execution model. The schema-based flow builder,
component invocation APIs, automatic real-to-simulated fallback, and old core
packages have been removed. Old managed ledgers are rejected without modification;
use a new data directory and recreate pilot accounts. Old helper credentials
likewise require a new config path (and a new local registration name, or revoke
the old registration first). No migration or compatibility adapter is provided.
