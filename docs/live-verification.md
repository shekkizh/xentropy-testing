# Verify the deployed service graph

The live test calls a real public HTTP API and the deployed Eve agent. It uses inference credits and requires the hosted API, database, authentication and model provider to be configured. Unit and browser tests do not substitute for this check.

1. Sign in to `/services`, import `test/fixtures/live-smoke.json`, review it, and save the workflow. Keep its ID `live-smoke`, or use your chosen ID below. The real node calls Postman's public echo API with a synthetic amount; two simulated nodes call one arithmetic service instance.
2. Create a runner token scoped to that saved workflow. Save the workflow before issuing the token; the API requires its exact saved revision.
3. Set `XENTROPY_API_URL` to the deployed HTTPS API origin and `XENTROPY_RUNNER_TOKEN` to the token. Optionally set `XENTROPY_LIVE_WORKFLOW_ID` (default `live-smoke`). Never commit these values.
4. Run `npm run test:graph-live`. It fetches the saved graph directly, executes its first case twice in separate fresh sessions, and requires both runs to pass. The fixture verifies count 1 then count 2 inside each session, demonstrating shared state within a run and fresh state across runs.

The report at `artifacts/graph-live.json` contains statuses, timings, admission credits and run IDs. It excludes service inputs, outputs, files, endpoint URLs, credentials and provider error text. Inspect detailed evidence only through authenticated run history. Failure exits nonzero and records the stage that failed. A failure of the public echo endpoint is a real dependency failure, not a reason to substitute mocked output.

The manual live CI workflow needs repository variable `XENTROPY_SERVICE_URL`, secret `XENTROPY_RUNNER_TOKEN`, and optional variable `XENTROPY_LIVE_WORKFLOW_ID`. Renew the scoped token when it expires. Each test execution admits four simulated service calls; ensure its configured budget covers at least two invocations per run.

For a custom saved graph, its first case must select at least one real and one simulated node. Include output assertions and session-state assertions appropriate to that service. The test uses only real configured providers and never injects canned responses.

## Implementation verification, 2026-10-09

The mixed graph passed twice through the shared local runner and graph API, using the actual Neon database and deployed Eve runtime (`zai/glm-5.3-flash`). Each run called the real echo API, then two agent invocations, verified shared service state, and verified fresh state on the next run. This check used an isolated database account that was removed afterward. It does not substitute for the deployed platform API/authentication check. Sanitized evidence is in `docs/evidence/service-graph-live.json`.

A separate direct production Eve check executed supplied Python containing a 245-second delay. The durable call completed in 257,361 ms; its bash tool result contained the program stdout and exit code 0. See `docs/evidence/service-software-live.json`. This verifies software execution and polling beyond four minutes, separately from the mixed workflow check.
