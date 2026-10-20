# Vercel Sandbox and Eve exploration

Research and live checks: **2026-10-05 America/Los_Angeles** (2026-10-06 UTC).
Scope: branch-only exploration of stateless JSON component simulation, not a
production migration or a claim of service-building agent parity.

**Baseline boundary:** the measured model comparison used commit `33f14af` and
public core 0.1.0. While this ran, main moved to generic native service workspaces
and removed structured components (PR #9). This branch incorporates main through
`4ba9447`; the original pricing files are preserved only as experiment fixtures.
Their revision/prompt/schema hashes still match the recorded live measurements.

## Finding

**Vercel is a viable infrastructure candidate.** The existing CLI account's
linked team returned `billing.plan: pro` from Vercel's API, and a real disposable
Sandbox passed three deterministic component HTTP cases. A separate live check
of **current main's native-workspace runner also passed**, preserving native
HTTP and binary CBOR behavior, with confirmed cleanup. The historical Codex
adapter failed on its IPv6 policy. Current main uses a different native-workspace
adapter with supported IPv4 deny ranges and exact-domain allowlists; the old
failure must not be presented as a failure of that current path.

**Eve is worth evaluating, but is not inherently cheaper or less capable than
Codex.** It is a beta agent framework with configurable models, durable sessions
and tools. Quality depends on the model, instructions, tools and recovery
behavior. Its Vercel integrations include Functions, Workflows, Sandbox and AI
Gateway. [Eve documentation](https://vercel.com/docs/eve)

## Platform fit and cost

| Question | Current evidence |
| --- | --- |
| Is Sandbox available on Pro? | Yes; the linked account is Pro and allocation succeeded. |
| Can it run component test processes? | Verified Node 24 on Linux, uploaded files, a loopback HTTP server, assertions, artifact download and stop. |
| Is the entire platform ready for stateless Vercel Functions? | No. Workspace files and the service ledger require durable storage; long runs need durable orchestration and artifact retention. Sandbox itself is execution infrastructure. |
| Can Eve handle the original JSON simulation task? | Yes on the three measured cases. The prototype reuses the historical core prompt/schema and validates results independently. This is not a drop-in implementation for the new native workspace path. |
| Can Eve replace the workspace coding agent? | Not evaluated. The platform's service-building agent must create files, install dependencies, run servers, recover from failures and satisfy tests. That needs a separate benchmark. |

Pro Sandbox limits currently include 24-hour sessions, up to 8 vCPU/16 GB RAM,
64 GB disk with SDK 3+, and 15 exposed ports. In `iad1`, active CPU is
$0.128/CPU-hour and allocated memory is $0.0212/GB-hour. Pro's $20 monthly usage
credit applies before overage; it is shared credit, not unlimited Sandbox time.
Creation, transfer and storage can add charges. CPU excludes I/O wait while
memory remains allocated. [Sandbox pricing](https://vercel.com/docs/sandbox/pricing)

For scale only: 2 fully active CPU and 4 GB allocated for one minute cost about
`(2 × 0.128 + 4 × 0.0212) / 60 = $0.00568` before other charges. This is an
illustration, not the invoice for our five-second probe or an all-in agent cost.

Eve has no flat price that establishes savings: costs can include Functions,
Workflow events/storage, Sandbox, model tokens and tracing. Measure turns,
tools, tokens and infrastructure per successful case. [Eve pricing](https://vercel.com/docs/eve/pricing)
AI Gateway has no model-token markup; its credits are distinct from ordinary
Vercel compute credits. [AI Gateway pricing](https://vercel.com/docs/ai-gateway/pricing)
Codex API-key usage follows API pricing, while included subscription usage is
separate; do not convert a subscription allowance directly into per-token cost.
[Official OpenAI pricing guidance](https://learn.chatgpt.com/docs/pricing)

## Measured Sandbox results

The scripts are in [experiments/vercel-sandbox](../experiments/vercel-sandbox/README.md).
Account secrets were supplied only in process memory. The pricing probe uploaded
its public synthetic fixture and reference server; the native smoke uploaded
synthetic service/client code and the trusted runner artifact. The probes created disposable sandboxes; no Eve
application was deployed and no production deployment was requested.

| Check | Result |
| --- | --- |
| Infrastructure probe | Passed, Node v24.19.0/Linux, 2 vCPU/4096 MB, 5,149 ms total including lifecycle calls. |
| Known SKU | `WIDGET-1 × 2` returned 200, subtotal 5000 cents, USD. |
| Unknown SKU | Returned 404 with `unknown_sku`. |
| Invalid quantity | Returned 400 with `invalid_input`. |
| Cleanup | Sandbox stop confirmed. |
| Current native-workspace runner at `4ba9447` | Passed supplied-code execution in 6,206 ms; native PUT/query/headers/XML and binary CBOR assertions passed; stop confirmed. No model preparation was requested. |
| Historical Codex adapter at `33f14af` | Failed at creation: HTTP 400, `Invalid CIDR "::/128"`. No model invocation took place. |
| Equivalent IPv6 representation | Fully expanded `0:0:0:0:0:0:0:0/128` was also rejected. |
| Stricter IPv6 block | `::/0` was also rejected. |
| Actual supplier cost | Not retrieved; recorded as unknown, not zero. |

The initial deterministic probe had a catalog-lookup bug; it failed, stopped
successfully, and passed after correcting the fixture. It is not included as a
model-quality failure because no model was involved.

This exploration did not change the historical adapter's policy. Official firewall docs
mention IPv6 ranges, so these errors do not justify assuming IPv6 cannot be
reached. The provider discrepancy is retained as a historical finding, separate
from current main's native-workspace implementation and its own validation.
[Sandbox firewall documentation](https://vercel.com/docs/sandbox/concepts/firewall)
Historical local adapter tests passed (8/8), which did not detect this provider-side issue.
The current native run used the repository's `test-service-hosted-live.ts` with
preparation disabled. Its evidence is retained under `currentNativeWorkspace`
in the [result file](../experiments/results/2026-10-05.json).

## Live Eve versus Codex sample

Both ran locally with **GPT-6 Luna**, the public core 0.1.0 pricing component,
identical prompt/schema hashes per case, and one repetition of three cases.
Observed Eve model events identified `openai/gpt-6-luna`; mock settings were off.

| Measurement | Historical core Codex harness | Eve 0.71.2 |
| --- | ---: | ---: |
| Exact correct status/body and schema | 3/3 | 3/3 |
| Reported input tokens, total | 40,213 | 2,046 |
| Reported output tokens, total | 152 | 118 |
| Median measured case duration | 2.55 s | 1.89 s |
| Verified supplier invoice | Unknown | Unknown |

Eve reported about **94.9% fewer input tokens** in this narrow sample. That is
evidence of a smaller inference payload for this configuration, not a proven
94.9% reduction in the final bill. Codex additionally reported cache-write and
reasoning usage; the [sanitized evidence](../experiments/results/2026-10-05.json)
retains original usage fields instead of adding unlike token categories.
Harness reasoning defaults and framework overhead differ. Timings include each
runner's per-case execution path but exclude common setup, and were not collected
in an isolated performance benchmark.

All six cases succeeded on their first recorded evaluation; internal provider
retries were not separately instrumented. This makes Eve a
promising option for simple stateless contract simulation. It does not establish
parity on unknown services, stateful behavior or service-building tasks. Neither
Eve's hosted deployment nor its full Vercel operating cost was measured. Its
local eval exited 0 with 27 passing gates, followed by a Workflow shutdown
connection-refused diagnostic; that framework cleanup issue remains visible in
the local log.

## Evaluation and decision criteria

The isolated [Eve experiment](../experiments/vercel-eve/README.md) has independent
dependencies and no production route wiring. Its offline fixture verifies the
evaluation plumbing; that result must not be represented as Eve model quality.
Expected answers stay in the evaluator and are not added to the agent prompt.

Extend the initial sample with these separate comparisons, on identical held-out
requests and repeated runs:

1. Current native service-workspace Codex agent with a named model, preserving
   original clients and testing generated files, commands, recovery and protocols.
2. Eve with the same model where both support it, separating framework effects.
3. Eve with a cheaper model, measuring the quality/cost tradeoff.
4. A direct structured-output model call as an overhead baseline for simple JSON
   simulation, which may not need a general agent loop at all.

Score exact status/body semantics, schema validity, failures, latency, retries,
input/cached/output tokens, sandbox lifetime and actual provider charges.
Include unknown identifiers, boundaries, deliberately invalid outputs and
unseen catalog/input variants. Price arithmetic alone cannot establish general
simulation fidelity. The useful economic metric is total cost per accepted
result, including failures and retries.

Before broader adoption, add explicit provider provenance, durable job/result
storage, cancellation/cleanup evidence, measured spend controls and a larger
representative benchmark. Keep control-plane/provider credentials out of
model-controlled files. The exploration branch is intentionally unmerged.
