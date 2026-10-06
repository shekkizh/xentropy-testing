# Workspace API

Service traffic never passes through these management routes. REST, RPC, CBOR,
and other formats are implemented and tested by the workspace's software.

## Local

Default origin: `http://127.0.0.1:4317`. `GET /api/register` gives discovery.
For registration, GET `/services`, retain its cookie, GET `/api/bootstrap`, and
POST `{name}` to `/api/register` with `x-xentropy-csrf` from bootstrap. Save the
returned bearer credential privately. Use it on management routes.

- `GET /api/capabilities`, `/api/models`, `/api/agents/me`
- `GET /api/service-workspaces`: list records
- `POST /api/service-workspaces`: create from `{name, instructions, directory, paths?, command?}`
- `GET /api/service-workspaces/:id`: state and output
- `GET /api/service-workspaces/:id/export`: instructions and local path references only
- `POST /api/service-workspaces/:id/prepare`: `{model?}`, returns 202
- `POST /api/service-workspaces/:id/run`: `{}`, returns 202
- `POST /api/service-workspaces/:id/cancel`: `{}`, stops work

`directory` is an existing absolute working directory. `paths` lists additional
absolute file/folder references. Local creation accepts no file contents; preparation
and Run use originals in place. Default command: `["sh","run.sh"]`.
Preparation has a 10-minute limit; local Run defaults to 30 minutes. Poll the record
until terminal. States: draft, preparing, ready, running, passed, failed, cancelled.

## Remote

Use the operator's HTTPS origin and `Authorization: Bearer xent_s_...`. Public
`GET /v1/capabilities` reports configuration and approved preparation models.
Authenticated `/v1/subscription` and `/v1/usage` provide account status and operations.

Workspace routes use `/v1/workspaces`. Remote creation accepts
`{name, instructions, files, command?}` and rejects local directory/path metadata.
Each file is `{path, content, encoding: "base64", executable?}`; UTF-8 text can use
`utf8` or omit encoding. All regular file formats are accepted within resource
limits. Export returns the remote files. Routes have list/get/export and
prepare/run/cancel suffixes. Prepare accepts `{model}`; run/cancel accept `{}`.
Prepare/run are synchronous and return `{callId, replayed, record, spec, hosting}`.
Send an 8–128 character `Idempotency-Key` for every prepare/run operation. Reusing
the same key and parameters returns the saved result, never a new allocation.

Each operation starts a fresh VM with a 240-second deadline and 30-second cleanup
budget. Allow 285 seconds in clients and 300 seconds in proxies. A separate request
can read progress or cancel. `hosting.cleanup` is stopped or unconfirmed. Files
persist; processes, dependency directories, and public ports do not.

Remote intake is limited to 500 files, 8 MiB decoded files, 256 KiB instructions, and
16 MiB per management request. Quotas count admitted prepare/run operations,
including failures. They do not cap model token or currency costs. Hosted preparation
is restricted to operator-enabled trusted code. Run needs no model access.

The helper's `--remote` selects this runtime. Commands are create, list, prepare,
run, status, cancel, and export; local register and remote connect establish access.
Exit 2 means failed/cancelled evidence; exit 3 means polling ended while work is active.
