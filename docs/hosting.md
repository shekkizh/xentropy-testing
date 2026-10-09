# Deploy the graph platform

Deploy the frontend and `api/graph.mjs` on the existing Vercel project. The graph itself executes in the browser or local runner. Deploy `runtime/` as a separate Eve service; this hosts individual simulations, not workflows.

## Simulation runtime

Use Node.js 24+, install with `npm ci --prefix runtime`, and build with `npm run build --prefix runtime`. The runtime pins Eve independently of historical benchmarks. Vercel builds emit the managed Workflow deployment. Set:

- `EVE_MODEL`: approved AI Gateway model ID, matching the graph API.
- `EVE_RUNTIME_TOKEN`: random server-only secret of at least 32 characters.
- AI Gateway authorization through project OIDC or `AI_GATEWAY_API_KEY`.

The channel verifies the shared secret. Never expose it in browser configuration or runner tokens. The agent may use an isolated, network-denied sandbox to inspect supplied software. It never executes the customer's workflow. Use `npm run build:check --prefix runtime` only for CI compilation without provider allocation. Production must use the full build to provision sandbox templates; compile-only output cannot execute software and must never be deployed.

## Management API

Required configuration:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon/PostgreSQL pooled connection with verified TLS |
| `CLERK_PUBLISHABLE_KEY` | Matching Clerk frontend/backend instance |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | Public browser sign-in configuration |
| `CLERK_SECRET_KEY` | Server-only Clerk authentication |
| `GRAPH_ALLOWED_ORIGINS` | Exact comma-separated browser origins |
| `EVE_RUNTIME_URL` | Deployed Eve origin |
| `EVE_RUNTIME_TOKEN` | Same secret as the Eve runtime |
| `EVE_MODEL` | Expected runtime model ID |
| `GRAPH_INVOCATION_CREDITS` | Positive integer fixed price per admitted invocation |
| `GRAPH_MAX_RUN_CREDITS` | Maximum credits consumed by a run |
| `GRAPH_MAX_ACCOUNT_CREDITS` | Monthly account credit allocation |
| `GRAPH_MAX_ACTIVE_RUNS` | Active-session ceiling; default 8 |
| `CRON_SECRET` | Authenticates session cleanup maintenance |

Units are integer micro-USD simulation credits. Preserve the existing free-account allocation with `GRAPH_MAX_ACCOUNT_CREDITS=5000000`; choose and publish the invocation tariff and run ceiling explicitly. No paid subscription or automatic overage is enabled. Matching idempotent replays incur no further admission charge.

The frontend uses same-origin `/v1/graph` by default. `NEXT_PUBLIC_XENTROPY_SERVICE_ORIGIN` is optional for a separately hosted management API. The configured origin must use HTTPS outside explicit localhost development.

`vercel.json` routes `/v1/graph/*` to the serverless handler and schedules authenticated daily maintenance (compatible with the existing Hobby plan). The maintenance operation closes abandoned runs and retries resource cleanup. Sessions expire after 24 hours without a heartbeat; the daily sweep can perform physical cleanup on the following tick. New database tables use the `graph_` prefix and leave historical tables untouched. Each run has a transactional row; account quotas use short row locks rather than a process-wide database ownership lock.

To operate the same API locally for development, load configuration securely and run `npm run start:service`. The local frontend uses `npm start`. Missing configuration is an explicit error, not a switch to a mock or legacy executor.

## Release verification

Run `npm run check`, `npm test`, `npm run test:benchmark`, `npm run build`, runtime checks/build, and `npm run test:ui`. The benchmark's optional upstream-binary tests require its pinned reference executables.

For actual inference, configure a saved mixed real/simulated fixture and scoped token, then run `npm run test:graph-live`. Keep generated evidence separate from unit tests. Verify runtime health, authentication, real model output, session isolation, recovery, and cleanup before calling deployment complete.

The production API loader imports `.generated/graph-api.mjs`, produced by `scripts/build-api.mjs` during the site build. Esbuild bundles the complete Eve, AI SDK, Clerk, Fastify, and Postgres JavaScript dependency graph so deployment does not depend on tracing Eve’s internal package imports. Only Node built-ins and the unused optional `pg-native` driver remain external; production uses the JavaScript Postgres driver. The generated directory is ignored by Git and recreated for each build.
