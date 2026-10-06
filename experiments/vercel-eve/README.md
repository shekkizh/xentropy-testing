# eve component simulation exploration

This isolated project checks whether the public `eve` framework can run Xentropy's
historical stateless component simulation contract from commit `33f14af`. It is
pinned to `eve` 0.71.2 and the public `@xentropy/core` 0.1.0 release used by that
commit's hosted workflow adapter. Its pricing fixture is preserved byte-for-byte
under `experiments/fixtures/pricing`.

The platform has since moved to generic service workspaces: coding agents prepare
ordinary executable services with native interfaces. The current hosted path is
`src/hosting/service-workspace.ts`. This experiment does not replace or benchmark
that coding workflow, and a historical structured-adapter failure does not imply
a failure of the current hosted service-workspace path.

## Offline verification

From this directory, using Node.js 24 or newer:

```sh
npm ci --allow-remote=root --ignore-scripts
npm run check
npm test
npm run build
npm run eval:fixture
```

The default model is a deterministic local `eve/evals` mock. It computes pricing
from the catalog supplied in the prompt. A passing fixture eval proves the eve
HTTP/session/structured-output path and grading mechanics. It measures no model
quality and its synthetic token estimates cannot establish inference cost.
`eve eval` starts and stops a local server itself; no deployment is required.

`build` deliberately passes `--skip-sandbox-prewarm`: this is a compile check,
not a deployable Vercel Sandbox artifact. The no-tools agent does not require a
shell sandbox for these invocations. The current eve build emits a nonfatal
`microsandbox` trace warning. The successful fixture run can also print a local
Workflow connection-refused message during server shutdown; retain the CLI exit
status and eval summary separately from that cleanup diagnostic.

## Deliberate live comparison

These commands incur model charges. Credentials must be supplied in the operator
environment. Neither command uses a personal ChatGPT login. Do not store secrets
in this project or captured reports.

```sh
# OPENAI_API_KEY must already be set securely.
XENTROPY_EVE_MODEL=gpt-6-luna npm run eval:live
XENTROPY_CODEX_MODEL=gpt-6-luna npm run eval:codex
```

A model must support the selected provider and Codex adapter; an inaccessible or
unsupported model fails instead of falling back. `eval:live` uses eve's official
`openai()` direct-provider helper, so it does not require AI Gateway credentials.
It runs three cases serially. `eval:codex` uses the pinned historical core Codex simulator
with a fresh temporary Codex home, the same three cases and a 60-second deadline
per call. Live eve evaluation rejects `NODE_ENV=test` and `EVE_MOCK_AUTHORED_MODELS=1`
to prevent framework mock substitution, and records model identities from the
actual step events. Both commands require an explicit model ID; the examples are choices
to test, not quality or price claims. One live comparison was run on 2026-10-05
Pacific time: both harnesses passed all three cases using GPT-6 Luna. See the
[measured report](../../docs/vercel-eve-exploration.md) and
[sanitized evidence](../results/2026-10-05.json) for usage and limitations.

The eve agent accepts `XENTROPY_EVE_MODE=fixture|live` (fixture by default).
Each case gets a new session, optional default tools and root delegation are
disabled, and no tools, connections, skills, or sandbox integrations are authored.
The dynamic resolver fails before a fourth model step in a session. Session
budgets are 12,000 input and 2,000 output tokens, with a 60-second lifetime.
Eve's token limits are checked after reported usage arrives; the call crossing
one can finish, and the session lifetime lets an active turn settle. These are
not hard token or dollar ceilings. The eval timeout bounds the wait and teardown;
provider cancellation is not a guarantee that remote billing stops instantly.

## Comparison protocol

The evaluator loads `../fixtures/pricing` relative to this experiment directory,
a snapshot of `examples/pricing` from commit `33f14af`, and calls that core
release's exported `simulationPrompt()` directly. Eve receives that exact prompt and output schema;
its authored system instructions are empty. Framework scaffolding, transport,
reasoning defaults and provider configuration can still differ from Codex, so
this compares two complete harness configurations, not identical token streams.

The cases and expected answers live only in `evals/data/pricing.json`. They are
not imported into the agent or sent with the request. Core status-specific
validation and independent exact-answer grading distinguish malformed outputs
from plausible but wrong arithmetic. Responses have exactly `status` and `body`;
provider identity is recorded as `eve-openai`, `eve-fixture`, or `codex` separately,
avoiding the historical core runtime's unconditional `source: codex` label.

Eve writes reports, event streams, usage and per-case logs under `.eve/evals/`.
The Codex baseline prints JSON lines with matching case IDs, component revision,
prompt/schema hashes, duration, reported usage and grading. Missing provider cost
is unknown, not zero. Fixture output is synthetic and must never be included in
live quality or cost averages.

Before drawing a capability or savings conclusion, use multiple independent
repetitions, preserve failures/timeouts, pin the revision and model, compare
per-case accuracy and latency distributions, then apply the exact provider's
input/output/cached/reasoning token prices. Keep Sandbox compute, model
inference and Workflow/control-plane charges separate. These three transparent
pricing cases are an initial holdout from the provider prompt, not a broad
benchmark or an assessment of coding-agent power. Add sealed, more varied cases
before tuning the agent against measured results.

## References and verified scope

- [eve agent configuration](https://eve.dev/docs/agent-config)
- [eve evals and fixture models](https://eve.dev/docs/evals/overview)
- [eve structured output](https://eve.dev/docs/guides/client/output-schema)
- [eve built-in tools](https://eve.dev/docs/concepts/built-in-tools)

On 2026-10-06, `npm run check`, six Node tests, the eve compile check and all
three fixture HTTP evals (27 gates) passed locally. The relocation test checks
that all three fixture revisions, prompt hashes and schema hashes still match
both providers in the retained live evidence. The code uses the installed
0.71.2 package/docs; the available local eve reference checkout was older
(0.67.2). Offline checks alone establish no model quality. The separate live
sample establishes only those three local inference results; no Eve deployment
or production cost was measured.
