# Hosting generic workspaces

Deploy the static `dist/` site and a single persistent Node.js 24 control plane.
The site drafts workspaces and connects directly to the operator's HTTPS runtime.
It contains no serverless execution gateway. Do not place the control-plane ledger
on ephemeral storage or run multiple writers against it.

```sh
npm ci
npm run setup:eve
npm run build
npm run service:account -- create --name pilot-team --plan free
npm run start:service
```

Set `XENTROPY_SERVICE_DATA_DIR` to a private persistent directory for both account
creation and serving. Store the issued credential securely; only its hash is saved
in the ledger. Deliver credentials privately. Rotate with
`npm run service:account -- rotate-key --account ACCOUNT_ID`.

Configure Sandbox authentication, exact browser origins, and optional preparation
using the variable table in [the workspace guide](service-workspaces.md#operator-configuration).
`XENTROPY_SERVICE_HOST=0.0.0.0` exposes the service to its HTTPS reverse proxy;
`PORT` defaults to 4318. Allow 16 MiB request bodies and at least 300 seconds per
request. Include `dist-service-workspace/` in the deployment. No core artifacts
are required.

Invited accounts have an active free subscription: $0/month, including $5 in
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

The version 3 credit ledger migrates version 2 native workspace records. Calendar
months with legacy admitted operations use the full $5 balance because their
historic credit prices are unknown; existing retained replays add no charge.
The next UTC month resets normally. Older component-ledger formats are rejected
without changing files; use a new directory and accounts for those.
After a crash, confirm no process owns a data directory before removing its lock.
Restart marks interrupted operations indeterminate and never silently reruns them.
