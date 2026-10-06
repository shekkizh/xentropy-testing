# Vercel Sandbox exploration

These opt-in scripts are separate from production routes. They create at most
one ephemeral Sandbox each and never deploy the website or expose a public port.
Run from the repository root after `npm ci`.

Use a linked-project `VERCEL_OIDC_TOKEN`, or supply `VERCEL_TOKEN`,
`VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID` in the environment. The scripts do not
read a developer's cached login, print credentials, or upload the repository.

```sh
# Without --live, neither command creates resources.
node experiments/vercel-sandbox/probe.mjs --live

# Requires operator CODEX_API_KEY and an explicit CODEX_MODEL as well.
npm run build:core
node --import tsx experiments/vercel-sandbox/codex.mjs --live
```

`probe.mjs` allocates 2 vCPU/4 GB with a 120-second timeout and deny-all egress.
It uploads the public pricing catalog and a deterministic reference server,
tests known SKU, unknown SKU and invalid quantity over loopback HTTP, downloads
results and stops the Sandbox. This checks Linux/Node/files/processes/HTTP and
cleanup. It does **not** call an AI model or measure simulation fidelity.

`codex.mjs` invokes the existing `runHostedWorkflow` adapter with one pricing
simulation, a 240-second deadline and a harness-only expected result. It records
creation/install/worker timing and the core's model usage evidence if execution
succeeds. The production network policy is preserved. On 2026-10-05 the live
provider rejected that policy's IPv6 deny CIDRs before creating the sandbox;
therefore no Codex inference or comparative cost was measured.

Both write reports under ignored `artifacts/vercel-exploration/`. Missing
provider costs remain `null`; wall-clock time is not active CPU billing. A failed
run or unconfirmed stop exits nonzero. Inspect results before repeating a run;
each live attempt can consume provider usage. SDK creation failures may have an
unknown allocation outcome, so the provider-side timeout is a backstop.

See [research and measured results](../../docs/vercel-eve-exploration.md) and
the separate [Eve experiment](../vercel-eve/README.md).
