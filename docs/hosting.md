# Hosting generic workspaces

Deploy the static `dist/` site and a single persistent Node.js 24 control plane.
The site drafts workspaces and uses one configured HTTPS platform endpoint.
It contains no serverless execution gateway. Configure `DATABASE_URL` to retain
accounts, workspaces, input versions, and run evidence in Neon/PostgreSQL. A direct
database session holds an exclusive ownership lock; run one control plane per
database schema. Without a database URL, the existing private file ledger remains
available and requires persistent storage.

```sh
npm ci
npm run setup:eve
npm run build
npm run start:service
```

Set `XENTROPY_SERVICE_DATA_DIR` to a private persistent directory for Eve traces
and the optional file ledger. Set the backend `DATABASE_URL` to the Neon connection
URL; `DATABASE_URL_UNPOOLED` takes precedence when configured. For
browser users, configure the matching Clerk publishable and secret keys plus exact
frontend origins before serving. A verified Clerk session provisions the user's
free account automatically; no account-creation CLI step or operator key is needed.
The static developer site uses the same endpoint and account flow; it provides
no local execution or agent registration routes.

`npm run service:account -- create --name pilot-team --plan free` is only for an
operator-managed deployment without Clerk. In that mode, securely deliver the issued credential, retain only
its hash in the ledger, and rotate with
`npm run service:account -- rotate-key --account ACCOUNT_ID`. A Clerk-configured
service rejects these operator keys; it never falls back after session rejection.

## Human-approved agent access

Set `XENTROPY_AGENT_APPROVAL_ORIGIN=https://xentropy.tech` on the persistent backend
when that frontend points to it. It must exactly match both an allowed browser
origin and a Clerk authorized party. HTTP loopback needs explicit development
configuration. Without Clerk or this origin, registration is unavailable; enabling
it never allows operator keys to approve agents. Existing grants remain manageable
with Clerk when new registration is disabled.

Agents create secrets locally and enroll only SHA-256 hashes. Humans review the
short-code request on `/services`, approve a subset of requested scopes, and choose
an expiry of 1–30 days. Grants are account-wide, with required read permission;
separate create, Run, and Prepare scopes control mutations and credit use.
The UI requires explicit recognition of the request; query parameters never
approve it. Names are self-reported. Approval requests expire after ten minutes,
with bounded creation, lookup, and poll throttling. Account history retains the
initiating human or agent at admission. Revocation blocks new requests and
retained replays without erasing evidence or cancelling admitted work.

## Clerk and deployment configuration

Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` for the static build. Set
`CLERK_PUBLISHABLE_KEY` (or the same `NEXT_PUBLIC_` name) and `CLERK_SECRET_KEY` on the
persistent backend. Both must identify the same Clerk instance. Set
`XENTROPY_CLERK_AUTHORIZED_PARTIES` to exact frontend origins, or let it use
`XENTROPY_SERVICE_BROWSER_ORIGINS`. The service requires the verified session's
issuer and authorized party to match these settings. `CLERK_JWT_KEY` is optional
for local signature verification. Secret and Gateway keys belong only on the
backend and are never static build output or uploaded workspace content.

Set `NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` to the deployed HTTPS execution origin
before building the static UI. The build embeds it in the
`xentropy-service-origin` meta tag. The browser uses that endpoint; it has no
runtime origin selector. A missing origin leaves execution unavailable and never
falls back to another backend. The browser verifies the service's advertised
Clerk instance before sending a session token.

For contributor testing, configure the endpoint explicitly to a development
control plane, use matching development Clerk keys, and permit its exact browser
origin on the service. Explicit `NODE_ENV=development`/`test` or
`VERCEL_ENV=development` permits a loopback service origin;
`VERCEL_ENV=production` always requires a non-loopback HTTPS origin. Loopback
addresses are development configuration, not a customer execution mode. `npm start` serves static site files only. It does not
start a control plane. Configuration changes require rebuilding the static site.

The `/services` CSP allows the configured development Clerk domain and the
production domain `clerk.xentropy.tech`. If changing Clerk domains, update
`vercel.json` as well as the publishable key. Production now serves a live Clerk
publishable key; local validation used development keys.

As of 2026-10-08, the Vercel project hosts the static site and has Neon,
Clerk, and Gateway keys, but no deployed execution backend or runtime origin has
been configured.
Setting keys does not deploy that backend. Provision a Node.js 24 host with a
persistent private volume, a single service process, and HTTPS termination before
claiming remote execution is available.

Wrapping this server in Vercel Functions is not a deployment shortcut: its active cancellation state and Eve processes require a persistent owner.
The PostgreSQL adapter preserves that ownership with a dedicated database session;
it does not provide distributed execution ownership for stateless Functions. Functions also have a [4.5 MB request/response limit](https://vercel.com/docs/functions/limitations),
which conflicts with the current file-transfer envelope. An all-serverless version
would require transactional shared persistence, distributed operation ownership,
and object-storage transfers. That execution migration is not implemented.

Configure Sandbox authentication, exact browser origins, and optional preparation
using the variable table in [the workspace guide](service-workspaces.md#operator-configuration).
`XENTROPY_SERVICE_HOST=0.0.0.0` exposes the service to its HTTPS reverse proxy;
`PORT` defaults to 4318. Allow 16 MiB request bodies and at least 300 seconds per
request. Include `dist-service-workspace/` in the deployment. No core artifacts
are required.

Authenticated Clerk users and invited legacy accounts have an active free subscription: $0/month, including $5 in
simulation credits each UTC calendar month, with no rollover or automatic overage.
Configure `XENTROPY_SERVICE_MODEL_CREDIT_RATES` as a JSON mapping from approved
preparation models to positive integer micro-USD prices, and
`XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD` as the positive integer Run price.
One dollar is 1,000,000 micro-USD. Each admitted Prepare or Run reserves its fixed
Xentropy operation price before allocating one fresh sandbox. An unpriced
operation is disabled; published prices appear at `GET /v1/plans`. Shared worker
capacity remains operational, with no account call-count or time-window quota.
Keep `XENTROPY_SERVICE_TRUSTED_PREPARATION` unset for supplied-code execution only.
Preparation is an explicit operator opt-in for trusted code. Eve with
`zai/glm-5.3-flash` through Vercel AI Gateway is the default hosted preparation agent; configure
`AI_GATEWAY_API_KEY`. The Gateway credential remains in the control plane.
`XENTROPY_SERVICE_AGENT=codex` selects the legacy guest broker. Protect and retain
the private `eve-traces/` directory alongside the ledger.

Verify `/v1/capabilities`, authenticated workspace creation, run output, inspected
file bytes through `/v1/workspaces/:id/files`, and provider cleanup after deployment. Capabilities report configuration,
not a provider health check. Do not describe a public runtime as deployed until
that deployed runtime has been verified.

The [2026-10-07 live validation](evidence/clerk-remote-2026-10-07.json) used real
Clerk session verification, Eve/Gateway preparation, and two separate Vercel
Sandboxes. It passed the unchanged native client, confirmed both VMs stopped,
retained the account across a control-plane restart, and replayed without another
charge. The control plane ran locally with development Clerk keys; this evidence
does not establish a deployed public backend.

The version 3 credit ledger migrates version 2 native workspace records. Calendar
months with legacy admitted operations use the full $5 balance because their
historic credit prices are unknown; existing retained replays add no charge.
The next UTC month resets normally. Older component-ledger formats are rejected
without changing files; use a new directory and accounts for those.
After a crash, confirm no process owns a data directory before removing its lock.
Restart marks interrupted operations indeterminate and never silently reruns them.

## Neon storage and migration

The backend creates a dedicated `xentropy` schema with `accounts`, `workspaces`,
`runs`, `agent_authorizations`, and `ledger_state` tables. Account records contain
Clerk identifiers, plan metadata, legacy credential hashes, and scoped agent grants
with credential hashes, expiry, and revocation. Approval requests retain hashed
short codes and credentials, never raw secrets. Workspace records contain instructions,
commands, files, and current state. Run records retain immutable input snapshots,
input hashes, result snapshots, stream logs, lifecycle events, credit reservations,
and idempotency metadata. They contain user source material and must remain private.
The connection URL is never included in static assets, API responses, or trace reports.

Use the standard verified-TLS Neon connection URL. The adapter resolves a Neon
`-pooler` hostname to its direct endpoint because [session ownership requires a
direct connection](https://neon.com/docs/get-started/connect-neon). It never reconnects
automatically after losing ownership or receiving an ambiguous write result;
restart the control plane to recover retained evidence. A second process is refused
before it can change the database. `XENTROPY_SERVICE_DATABASE_SCHEMA` optionally
selects a separate schema for an isolated environment.

To move an existing file ledger, stop its control plane, configure `DATABASE_URL`,
keep the existing `XENTROPY_SERVICE_DATA_DIR`, and run:

```sh
npm run service:account -- migrate-to-neon
```

Import requires an empty database ledger, takes the same exclusive file lock,
preserves historical operation order and evidence, and leaves the original file
unchanged. It refuses an existing database rather than replacing records. There is
no automatic file-to-database import or fallback after a configured database fails.
Version 2 input is migrated using the existing conservative credit policy.

`npm run test:neon` performs opt-in real database verification in a unique temporary
schema and removes only that schema afterwards. It covers account isolation, native
command stdout/stderr, input versions, actual pass/failure analytics, restart,
idempotent replay, pagination, interrupted admissions, and exclusive ownership.
No model inference or Vercel Sandbox allocation is involved in this verification.

The current control plane loads the ledger into memory and writes only changed rows
in transactions. Run lists and analytics omit artifact payloads, but total retained
artifacts still affect owner memory. Large-scale operation requires database-native
history queries and external artifact storage; this adapter retains the current
single-owner execution model.

## Live agent workflow verification

On 2026-10-08, the Astronomy checkout example passed through hash-only agent
registration, explicit human approval, and the credit-backed API using real Neon,
Vercel AI Gateway, and three Vercel Sandboxes: supplied-code Run, Eve preparation
of the missing gRPC payment service, and Run of the generated implementation.
The unchanged native client passed 66 assertions across 11 scenarios. The test
also verified timestamped logs and recorded agent identity, restart persistence,
account isolation, replay without another charge/VM, and durable revocation.
All sandboxes stopped and the unique verification database schema was removed.
See the [sanitized evidence](evidence/agent-workflow-live-2026-10-08.json).

Reproduce with `npm run setup:eve` and `npm run test:agent-workflow-live`, supplying
`DATABASE_URL`, valid Sandbox credentials, and `AI_GATEWAY_API_KEY` securely.
This opt-in script performs billable work. It runs a local control plane with a
cryptographically verified Clerk test identity; it does not use a real human
production session or prove the public site's complete approval flow. Browser
approval, denial, revocation, privacy clearing, and mobile layout have separate
headless coverage. The public site still requires a deployed persistent backend
and `NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` before production account execution can
be tested end to end. Production Secret variables are intentionally omitted from
Vercel environment pulls; configure private backend credentials at its host.

## Clerk session renewal validation

The [real Chrome validation](evidence/clerk-chrome-renewal-2026-10-07.json)
verified the configured development instance using the official ClerkJS 6 and
UI 1 SDKs without request interception. The standalone SDK and the built
Xentropy application both kept their sessions active across 140 seconds and
received multiple newly issued session tokens. Authenticated workspace refreshes
returned HTTP 200 after 70 and 140 seconds. The account menu, profile management,
and explicit sign-out were verified. The actual email-code sign-in flow also
passed the same 140-second renewal and authenticated request checks with a
disposable development test account. Returning to the workspace after sign-out
showed account actions disabled and private workspace details removed.

The [earlier headless fixture result](evidence/clerk-browser-renewal-2026-10-07.json)
remains as historical diagnostic evidence. Its HTTP 401 `signed_out` failure did
not reproduce in real Chrome with the same instance and SDK. The exact difference
between those browser contexts has not been isolated, so the real browser
validation clears the integration renewal gate without claiming a Clerk service
or SDK defect was fixed. No security setting was disabled to make it pass.

Production DNS for `clerk.xentropy.tech` is connected in Clerk, and the deployed
website now selects that production instance. Production end-to-end execution
still requires a deployed backend and matching production keys. The development
validation did not switch environments or deploy a persistent execution backend. Reproduce future checks with real Clerk network traffic,
observe JWT issuance and expiry changes across at least two token lifetimes,
exercise authenticated workspace requests, and verify explicit sign-out. Use a
disposable development test user and remove it after the check.
