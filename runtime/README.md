# Production service agent

This standalone Eve 0.71.2 agent processes individual simulated service requests. It never runs a workflow. Deploy this directory as a Vercel project using `npm ci && npm run build` (Eve emits `.vercel/output` on Vercel). Set `EVE_MODEL` to an AI Gateway model ID and `EVE_RUNTIME_TOKEN` to a random secret of at least 32 characters. Vercel project OIDC authenticates the model gateway; local execution needs `AI_GATEWAY_API_KEY`. Do not expose the runtime token to clients.

The graph API uses `DATABASE_URL`, Clerk keys, `GRAPH_ALLOWED_ORIGINS` (comma-separated exact origins), `EVE_RUNTIME_URL`, the same `EVE_RUNTIME_TOKEN`, `EVE_MODEL`, `GRAPH_INVOCATION_CREDITS` and `GRAPH_MAX_RUN_CREDITS`, `GRAPH_MAX_ACCOUNT_CREDITS` (monthly), optional `GRAPH_MAX_ACTIVE_RUNS` (default 8), and `CRON_SECRET`. No production in-memory persistence or inference substitute exists. The tariff is charged at durable invocation admission, including failed requests; idempotent retries are free. Model input/output limits are 200,000/32,000 tokens per invocation, with a 24-hour safety ceiling. These are bounded model budgets, not a dollar-based billing integration.

Each invocation first creates and records an idle Eve session, then dispatches one structured-output turn. Polling reads the durable event log. Unknown dispatch outcomes are marked indeterminate and never automatically replayed. Cancellation retires Eve sessions; successful completion atomically commits output and explicit service state in Postgres. The agent can execute supplied software with a bash tool in a dedicated Vercel Sandbox (deny-all networking, two vCPUs, ten-minute tool-environment ceiling). The workflow itself remains on the browser/local runner.

Live acceptance requires a deployed runtime, Neon database, and Clerk account; unit tests inject the runtime and do not establish model fidelity or deployment health.

Configure a daily or hourly Vercel cron GET to `/v1/graph/maintenance` with Vercel CRON_SECRET authentication. It closes up to 100 abandoned sessions per tick. `/v1/graph/balance` reports monthly remaining credits.

Production uses `npm run build`, which provisions Eve sandbox templates. CI may run `npm run build:check` without provider credentials to compile only; that output must never be deployed.
