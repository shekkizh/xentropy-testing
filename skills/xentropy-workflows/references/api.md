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

For agents, prefer human-approved account access. This is a device-style approval
protocol on the platform; it is not an OAuth token endpoint. Capabilities expose
`agentAuthorization` with `supported`, `registrationAvailable`, `approvalOrigin`,
`requestExpiresInSeconds: 600`, and `maxGrantDays: 30`. Registration requires Clerk
and an explicit approved frontend origin. Existing grants can still be managed if
new registration is disabled. Never send credentials to the public website.

1. Generate `xent_a_` plus 43 base64url characters from 32 random bytes locally.
   Keep it in an owner-only credential file. Send its lowercase SHA-256 hash,
   name (1–120 characters), and unique requested scopes to anonymous
   `POST /v1/agent-authorizations`. Read access is mandatory.
2. The response returns `{id, userCode, verificationUri, expiresAt, interval: 5,
   status: "pending", name, scopes}`. Give the URL and code to the human.
   Approval requires their current Clerk session and explicit permission review.
   The URL contains only a short code, never the credential or its hash.
3. Poll `POST /v1/agent-authorizations/:id/poll` with the locally generated bearer
   credential and `{}`. Wait at least the returned interval between polls; the
   server also throttles requests. Status is `pending`, `denied`, `expired`, or
   `approved` with a safe agent record. The server never returns a token. Requests
   expire after ten minutes. Revoked or expired grants cannot authenticate.
4. Once approved, use that credential against the same API origin. Account access
   binds to the approving human's account; operations use their subscription.

| Scope | Access |
| --- | --- |
| `workspaces:read` | All account workspaces, source files, history, logs, analytics, usage, and subscription |
| `workspaces:write` | Create workspaces |
| `workspaces:run` | Run workspaces and cancel active runs; may consume Run credits |
| `workspaces:prepare` | Prepare workspaces and cancel active preparation; may consume model credits |

Approval may narrow the requested scopes but must retain read. Grant expiry is
1–30 days. Grants are account-wide, not restricted to selected workspaces. Names
are self-reported, not attested identities. Grant approval does not substitute for
the human's instructions to perform a task or call real production services.
Revocation prevents new requests, including retained replays; it does not erase
history, refund admitted work, or automatically cancel an already admitted job.
Cancel the job explicitly if required. Agent credentials cannot approve, deny,
list, or revoke other grants. Human management never accepts operator keys.

`connect` remains compatible with a current Clerk session JWT obtained through
[`session.getToken()`](https://clerk.com/docs/js-frontend/reference/objects/session)
or an operator credential on a deployment without Clerk. Supply it through a
secure environment or hidden prompt, never chat, source, or command arguments.
Clerk sessions expire quickly and the helper cannot refresh them; renew the saved
JWT for the same account with `connect`. A Clerk API secret is not a session token.
Use separate configs for different agents, accounts, or authentication modes.
Failed authentication never triggers a fallback or automatic mutation retry.

## Routes

- `GET /v1/plans`: public subscription and operation tariffs.
- `GET /v1/capabilities`: public runtime configuration and preparation availability.
- `POST /v1/agent-authorizations`: public hash-only enrollment.
- `POST /v1/agent-authorizations/:id/poll`: possession-authenticated approval status.
- `GET /v1/agent`: active agent's safe grant metadata.
- `GET /v1/agent-authorizations?userCode=ABCD-EFGH`: human-only pending request lookup.
- `POST /v1/agent-authorizations/:id/approve`: human-only `{scopes, expiresInDays}`.
- `POST /v1/agent-authorizations/:id/deny`: human-only `{}`.
- `GET /v1/agents`: human-only own-account grants, including expired/revoked ones.
- `POST /v1/agents/:id/revoke`: human-only `{}`; account-isolated and idempotent.
- `GET /v1/subscription`: account status and remaining credits.
- `GET /v1/usage?limit=100&before=CURSOR`: operation charges with pagination.
- `GET /v1/runs?limit=20&before=CURSOR`: account run/preparation history; optional
  `workspaceId`, `operation=prepare|run`, and `outcome` filters.
- `GET /v1/runs/:id`: immutable input/result artifacts, input hash, actual outcome,
  console output, timestamped stream logs when retained, lifecycle events, and charge.
  `actor` records the human or agent identity at admission;
  legacy actors are unknown. Workspace `createdBy` remains unchanged across runs.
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

The helper supports discover, register, auth-status, connect, models, plans,
profile, credits, usage, create, list, prepare, run, status, cancel, files, history,
run-details, run-files, and analytics. `run-details` lists file paths; `run-files`
prints exact retained input/result bytes and refuses to print a connected secret.
`--wait` polls status where
needed; Prepare and Run already wait for their synchronous result. Exit 2 means
failed/cancelled evidence; exit 3 means polling ended while work is active. Keep
the operation key and original parameters after a timeout or uncertain response.
