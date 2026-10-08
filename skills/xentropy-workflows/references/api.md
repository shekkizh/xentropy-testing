# Hosted workspace API

Service traffic never passes through these management routes. REST, RPC, CBOR,
and other formats are implemented and tested by the workspace's software inside
hosted sandboxes. The API stores and runs workspaces on the platform.

## Endpoint and authentication

Use the operator-configured service HTTPS origin through `--base-url`,
`XENTROPY_SERVICE_URL`, or a saved hosted helper config. There is no default endpoint
or local execution mode. The public website is not itself an execution origin.
The repository does not establish that a persistent public backend is deployed.
Loopback HTTP is permitted only for explicit operator/contributor API testing.

Public `GET /v1/capabilities` reports configuration, approved models, published
credit tariffs, and authentication. In Clerk mode it advertises
`{mode: "clerk", publishableKey, issuer}` and `auth: "clerk-session"`. Send
`Authorization: Bearer SESSION_JWT` from the matching signed-in Clerk application.
The backend verifies issuer, authorized party, signature and expiry, then resolves
one durable account per issuer/user. It rejects operator keys in Clerk mode.
Without Clerk, authentication is `operator-issued-bearer` and accepts
`Authorization: Bearer xent_s_...`. Never send tokens to an unverified origin.

The signed-in application's Clerk SDK can obtain its current session token with
[`session.getToken()`](https://clerk.com/docs/js-frontend/reference/objects/session).
Supply the result through a secure environment or the helper's hidden prompt;
never include it in chat, source, command arguments, or shared output.
Clerk sessions expire quickly; the Python helper does not refresh them. Renew the
saved JWT with `XENTROPY_SERVICE_TOKEN` and `connect` for the same account. A Clerk
API secret is not a session token. Use a separate config to change accounts or
authentication mode. Failed authentication never triggers a fallback or automatic
mutation retry.

## Routes

- `GET /v1/plans`: public subscription and operation tariffs.
- `GET /v1/capabilities`: public runtime configuration and preparation availability.
- `GET /v1/subscription`: account status and remaining credits.
- `GET /v1/usage?limit=100&before=CURSOR`: operation charges with pagination.
- `GET /v1/runs?limit=20&before=CURSOR`: account run/preparation history; optional
  `workspaceId`, `operation=prepare|run`, and `outcome` filters.
- `GET /v1/runs/:id`: immutable input/result artifacts, input hash, actual outcome,
  console output, timestamped stream logs when retained, lifecycle events, and charge.
- `GET /v1/analytics?days=30`: account/workspace analytics; `days=all` or integers
  1–365, optional `workspaceId`. Pass rate uses passed/(passed+failed) run outcomes,
  excluding preparation, cancelled, running, indeterminate, and unknown results.
  Credits include all admitted operations. Legacy missing evidence stays unknown.
- `GET /v1/workspaces`: list owned records.
- `POST /v1/workspaces`: create from `{name, instructions, files, command?}`.
- `GET /v1/workspaces/:id`: state and output.
- `GET /v1/workspaces/:id/files`: `{files: ServiceWorkspaceFile[]}` for inspection.
- `POST /v1/workspaces/:id/prepare`: `{model, creditRateVersion?}`.
- `POST /v1/workspaces/:id/run`: `{creditRateVersion?}` or `{}`.
- `POST /v1/workspaces/:id/cancel`: `{}`.

Creation rejects directory/path references. Each file is
`{path, content, encoding: "base64", executable?}`; UTF-8 text can use `utf8` or omit
encoding. All regular file formats are accepted within resource limits. The files
inspection response retains content, encoding, and executable flags, but contains
no workspace instructions or command. The former `/export` route returns 404.
Default command: `["sh","run.sh"]`.

Prepare and Run are synchronous and return
`{callId, replayed, record, spec, hosting, charge}`. `spec` is retained execution
and persistence evidence; it is not a supported archive import/export workflow.
States are draft, preparing, ready, running, passed, failed, and cancelled.
A separate request can read progress or cancel while an operation is active.

## Credits and recovery

Send an 8–128 character `Idempotency-Key` for every Prepare/Run operation. Reusing
the same key and parameters returns the saved result, never a new allocation.
Fetch the selected operation's 64-character lowercase hexadecimal `rateVersion`
from `/v1/plans` or `/v1/capabilities` and send it as `creditRateVersion` to require
that quoted price. A changed price returns 409 `credit_price_changed` before
admission. A retained replay preserves its original charge even after prices change.

Each operation starts a fresh VM with a 240-second deadline and 30-second cleanup
budget. Allow 285 seconds in clients and 300 seconds in proxies.
`hosting.cleanup` is stopped or unconfirmed. Files persist; processes, dependency
directories, and public ports do not.

Intake is limited to 500 files, 8 MiB decoded files, 256 KiB instructions, and 16 MiB
per management request. The free subscription includes $5 in simulation credits
each UTC calendar month, without rollover. Prepare and Run reserve a fixed
Xentropy operation price before admission; failures and indeterminate outcomes
retain that charge. Invalid requests and matching retained replays add no charge.
Credits are an entitlement, not a supplier spending ceiling. There are no account
call-count, daily, or minute quotas. Preparation is restricted to operator-enabled
trusted code. Run needs no model access.

The helper supports discover, connect, models, plans, profile, credits, usage,
create, list, prepare, run, status, cancel, and files. `--wait` polls status where
needed; Prepare and Run already wait for their synchronous result. Exit 2 means
failed/cancelled evidence; exit 3 means polling ended while work is active. Keep
the operation key and original parameters after a timeout or uncertain response.
