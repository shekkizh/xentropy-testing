# Eve preparation adapter

This is a pinned Eve 0.71.2 agent that prepares a service workspace through one
authored `shell` tool. The benchmark owns Sandbox creation, networking, grading,
and cleanup. This adapter only connects to the supplied existing sandbox.

```sh
npm ci
npm test
npm run check
npm run build
node run.mjs /absolute/request.json /absolute/result.json
```

The request contains exactly `prompt`, `model` (AI Gateway provider/model ID, such as
`zai/glm-5.3-flash`, or native OpenAI ID such as `gpt-6-luna`), `sandboxName`, and `timeoutMs`. Use the shared preparation prompt
and task instructions as `prompt`. The launcher reads `AI_GATEWAY_API_KEY` for provider/model IDs or `OPENAI_API_KEY` for native OpenAI IDs, and either
`VERCEL_TOKEN` / `VERCEL_TEAM_ID` / `VERCEL_PROJECT_ID` or `VERCEL_OIDC_TOKEN` from
its trusted process environment. Never put credentials in the request or guest.

Provider/model IDs use Eve's built-in AI Gateway integration; native OpenAI IDs use `eve/models/openai`. Gateway models use `reasoning: 'low'` to leave the bounded preparation budget available for implementation and real tests. General instructions describe the Node 24 environment and prioritize a running service and tiny smoke test before expanding tests. The agent sets `defaultTools: false`, and `tool: false`.
`agent/tools/shell.ts` is its only tool. Each command executes `sh -lc` as the unprivileged `nobody` user in
`/candidate` through a Node supervisor and GNU `timeout`, with a 20-second total
host budget covering connection, execution, and streamed output. The supervisor
waits for stream closure even when a child leaves inherited pipes open; GNU
`timeout` terminates the process group with TERM then KILL. An independent host
abort bounds SDK operations that do not settle. Commands cannot consume the
final 45-second response reserve. Each result reports trusted time remaining,
and returns at most 12,000 characters from each output stream. Commands can read,
write, and test in the isolated guest. A dynamic per-step tool resolver withdraws shell access when only the final
45 seconds remain; the actual model must then produce its final summary.
Commands and smoke tests must terminate their servers and wait for cleanup.
The tool does not forward host environment variables. The supplied sandbox must already contain `/candidate` writable by UID 65534,
have no model/provider credentials, and contain no grading secrets or held-out
tests. Its network policy and ultimate lifetime remain the benchmark's responsibility.

The Eve eval harness sends one preparation turn and observes its events. The
agent has an 80-step limit and session budgets of 600,000 reported input tokens
and 32,000 reported output tokens. Eve checks token budgets between model calls;
the call that crosses a budget may finish. These are adapter limits, not a claim
of identical token budgets across harnesses. The launcher actively terminates
its process group at `timeoutMs`, including local Eve startup in that duration.
It never creates, deploys, stops, or deletes a Sandbox.

The result is sanitized JSON containing `state`, requested `model`,
`observedModels`, `usage`, `durationMs`, `toolCalls`, `summary`, and `errorCode`.
Unavailable metrics are `null`; absent costs are not estimated as zero. Usage is
Eve's reported session usage and excludes unreported costs such as compilation
or infrastructure. Before session usage is available, completed model-call
subtotals are retained with `usage.partial: true`; unknown fields stay absent.
Failed turns retain observed usage and calls when available.
`completed` requires matching model provenance, a settled turn, and a freeform
summary; the benchmark independently grades the generated service. Exit code is
zero only for completion. Mocking environment settings are rejected explicitly.

Each run copies trusted adapter sources into a private temporary directory,
links installed dependencies, exports sanitized event and viewer traces beside the result, and removes the temporary Eve runtime afterwards. The trace manifest records hashes and conversion losses; raw credentials are redacted before evidence leaves the runtime. Offline tests exercise validation, event
accounting, shell isolation, deadlines, and result handling without model or
Sandbox calls. Build and offline tests do not establish live capability or
service fidelity.

References: [Eve evals](https://eve.dev/docs/evals),
[Eve tools](https://eve.dev/docs/tools),
[Sandbox SDK](https://vercel.com/docs/sandbox/sdk-reference).
