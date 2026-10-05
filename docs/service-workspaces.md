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
2. Add selected files or a folder. Docs, code, configuration, and binary fixtures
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
Import that draft on the local `/services` page to prepare and execute it. If the
browser's storage quota is exhausted, the page tells you to export the draft.
Creating a workspace sends the selected files to your local runtime. Preparation
makes them available to Codex through the configured account.

The control API uses a JSON envelope with base64 file content. This is automatic
packaging, not a requirement that users convert service data or documents to JSON.
Limits are 500 files, 8 MiB of decoded file content, 256 KiB of instructions, and
16 MiB per API request. Folder selection places its contents at the workspace root and preserves nested
relative paths.

Service workspaces are local only. The hosted sandbox, public core CLI, and
existing `/builder` continue to use `xentropy-workspace` JSON contracts. Their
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

## Verification

Run `npm test` and `npm run test:ui` for deterministic runtime, intake, process
cleanup, and browser regressions. `npm run test:service-live` uses your Codex
login to prepare a small service from a Markdown spec, verifies that the supplied
client stays unchanged, and runs native REST and CBOR calls. It saves the actual
result in `artifacts/service-live.json`; it is a live model call, separate from
the standard validation suite.
