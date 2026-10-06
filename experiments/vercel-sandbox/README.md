# Vercel Sandbox exploration

This opt-in probe is separate from production routes. It creates at most
one ephemeral Sandbox and never deploys the website or exposes a public port.
Run from the repository root after `npm ci`.

Use a linked-project `VERCEL_OIDC_TOKEN`, or supply `VERCEL_TOKEN`,
`VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID` in the environment. The scripts do not
read a developer's cached login, print credentials, or upload the repository.

```sh
# Without --live, the probe creates no resources.
node experiments/vercel-sandbox/probe.mjs --live

# Optional: reproduce the historical 33f14af adapter's IPv6 policy rejection.
node experiments/vercel-sandbox/probe.mjs --live --legacy-policy

# Verify the current generic native-workspace path, without model preparation.
XENTROPY_HOSTED_LIVE_PREPARE=0 npm run test:service-hosted-live
```

`probe.mjs` allocates 2 vCPU/4 GB with a 120-second timeout and deny-all egress.
It uploads the public pricing catalog and a deterministic reference server,
tests known SKU, unknown SKU and invalid quantity over loopback HTTP, downloads
results and stops the Sandbox. This checks Linux/Node/files/processes/HTTP and
cleanup. It does **not** call an AI model or measure simulation fidelity.

The pricing fixture is a byte-for-byte snapshot from commit `33f14af`, retained
under `experiments/fixtures/pricing` because main removed structured components
during this exploration. The historical hosted Codex attempt failed before
inference on IPv6 deny CIDRs. `--legacy-policy` reproduces only its creation
policy, without model calls; if allocation succeeds, it switches to deny-all
before running the deterministic probe. Current native workspaces use a separate
adapter and must be assessed separately. The old adapter-dependent script was
removed so the exploration does not restore production code deleted on main.

The probe writes reports under ignored `artifacts/vercel-exploration/`. Missing
provider costs remain `null`; wall-clock time is not active CPU billing. A failed
run or unconfirmed stop exits nonzero. Inspect results before repeating a run;
each live attempt can consume provider usage. SDK creation failures may have an
unknown allocation outcome, so the provider-side timeout is a backstop.

See [research and measured results](../../docs/vercel-eve-exploration.md) and
the separate [Eve experiment](../vercel-eve/README.md).
