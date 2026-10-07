# Hosting generic workspaces

Deploy the static `dist/` site and a single persistent Node.js 24 control plane.
The site drafts workspaces and connects directly to the operator's HTTPS runtime.
It contains no serverless execution gateway. Do not place the control-plane ledger
on ephemeral storage or run multiple writers against it.

```sh
npm ci
npm run setup:eve
npm run build
npm run start:service
```

Set `XENTROPY_SERVICE_DATA_DIR` to a private persistent directory. For remote
browser users, configure the matching Clerk publishable and secret keys plus exact
frontend origins before serving. A verified Clerk session provisions the user's
free account automatically; no account-creation CLI step or operator key is needed.
Clerk user management applies only to the remote service. Local Codex authentication
is unchanged.

`npm run service:account -- create --name pilot-team --plan free` is only for an
operator-managed deployment without Clerk. In that mode, securely deliver the issued credential, retain only
its hash in the ledger, and rotate with
`npm run service:account -- rotate-key --account ACCOUNT_ID`. A Clerk-configured
service rejects these operator keys; it never falls back after session rejection.

## Clerk and deployment configuration

Set `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` for the static build. Set
`CLERK_PUBLISHABLE_KEY` (or the same `NEXT_PUBLIC_` name) and `CLERK_SECRET_KEY` on the
persistent backend. Both must identify the same Clerk instance. Set
`XENTROPY_CLERK_AUTHORIZED_PARTIES` to exact frontend origins, or let it use
`XENTROPY_SERVICE_BROWSER_ORIGINS`. The service requires the verified session's
issuer and authorized party to match these settings. `CLERK_JWT_KEY` is optional
for local signature verification. Secret and Gateway keys belong only on the
backend and are never static build output or uploaded workspace content.

`NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` optionally supplies the static UI's default
HTTPS execution origin. The browser checks that the runtime advertises the same
Clerk instance before sending a session token. Configure that origin only after an
actual backend exists. When changing Clerk instances, update the `/services` CSP
script host in `vercel.json` to match the new Clerk Frontend API domain, and rebuild.
Use a production Clerk instance and its domain configuration for public production
sign-in; the presently supplied keys identify a development instance.

As of 2026-10-07, the Vercel project hosts the static site and has Clerk/Gateway
keys, but no deployed execution backend or runtime origin has been configured.
Setting keys does not deploy that backend. Provision a Node.js 24 host with a
persistent private volume, a single service process, and HTTPS termination before
claiming remote execution is available.

Wrapping this server in Vercel Functions is not a deployment shortcut: its file
ledger, process lock, active cancellation state, and Eve processes require a
persistent owner. Functions also have a [4.5 MB request/response limit](https://vercel.com/docs/functions/limitations),
which conflicts with the current file-transfer envelope. An all-serverless version
would require transactional shared persistence, distributed operation ownership,
and object-storage transfers. That migration is not implemented.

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
`zai/glm-5.3-flash` through Vercel AI Gateway is the default remote agent; configure
`AI_GATEWAY_API_KEY`. The Gateway credential remains in the control plane.
`XENTROPY_SERVICE_AGENT=codex` selects the legacy guest broker. Protect and retain
the private `eve-traces/` directory alongside the ledger.

Verify `/v1/capabilities`, authenticated workspace creation, run output, exported
bytes, and provider cleanup after deployment. Capabilities report configuration,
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

Production DNS for `clerk.xentropy.tech` is connected in Clerk, but the configured
local and Vercel keys still select the development instance. Complete the existing
production key and CSP setup described above before releasing production remote
execution. This validation did not switch environments or deploy a persistent
execution backend. Reproduce future checks with real Clerk network traffic,
observe JWT issuance and expiry changes across at least two token lifetimes,
exercise authenticated workspace requests, and verify explicit sign-out. Use a
disposable development test user and remove it after the check.
