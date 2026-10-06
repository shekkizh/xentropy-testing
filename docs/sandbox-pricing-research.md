# Sandbox and agent evaluation pricing research

Research date: **2026-10-05**. Currency: USD. Sources below are the providers' own
pricing pages and documentation, accessed on that date. Rates are a snapshot;
regional rates, taxes, discounts, and account agreements can change them.

**Xentropy subscriptions are coming soon.** Pricing and commercial terms are
not launched; interested teams should reach out about their requirements. The
operator-admitted free pilot does not collect payments, start subscriptions, or
invoice model or sandbox usage. Its hard admission limits control pilot access
and exposure; they are not prepaid compute or a billing ledger. Provider prices
below inform future commercial design and do not set Xentropy prices.

## What the market meters

| Provider | Published subscription/access pattern | Published usage pattern | Relevance to Xentropy |
| --- | --- | --- | --- |
| [E2B](https://e2b.dev/pricing) | Hobby has no platform fee and a $100 one-time usage credit. Pro is $150/month plus usage, with 100 concurrent sandboxes; concurrency add-ons are offered. Enterprise uses committed usage/custom billing and BYOC. | Running sandboxes are metered by the second. A vCPU costs $0.000014/second; RAM costs $0.0000045/GiB-second. Default sizing is 2 vCPU/4 GiB. | A subscription can pay for access and concurrency while variable execution remains separate. |
| [Daytona pricing](https://www.daytona.io/pricing) | Pay-as-you-go with a $200 free compute offer. Enterprise offers larger limits, SSO, audit logs, and BYOC; volume discounts are available. | CPU $0.0504/vCPU-hour; memory $0.0162/GiB-hour; disk $0.000108/GiB-hour after the first 5 GiB. Billing is calculated per second. | Resource costs should be visible separately from managed endpoint features. |
| [Modal](https://modal.com/pricing) | Starter is $0/month plus compute with $30 monthly compute included. Team is $250/month plus compute with $100 included, unlimited seats, and increased concurrency. Enterprise adds custom terms and governance. | Sandboxes have distinct rates: $0.00003942/physical-core-second, where one physical core equals 2 vCPU; RAM $0.00000667/GiB-second. Compute credits exclude token-metered shared inference endpoints. | Use the sandbox tariff, rather than the cheaper general function tariff, in cost comparisons. Separate infrastructure and inference allowances. |
| [Browserbase](https://www.browserbase.com/pricing) | Developer is $20/month with 100 browser hours and 25 concurrent browsers. Startup is $99/month with 500 hours and 100 concurrent browsers. Scale is custom. | Browser overage is $0.12/hour on Developer and $0.10/hour on Startup. Agent runs, search/fetch, proxy bandwidth, and model usage are separate dimensions; paid model gateway usage follows market pricing. | A product can combine a platform subscription with several explicit meters; a single call count does not explain every cost. |
| [Prime Sandboxes](https://docs.primeintellect.ai/sandboxes/overview) | Disposable microVMs target coding, benchmarking, and agentic RL. The page publishes resource-based pricing rather than a fixed paid environment subscription. | Running CPU $0.02/vCPU-hour, memory $0.0125/GiB-hour, disk $0.0002/GiB-hour. These launch rates are stated to be valid through **2026-12-22**. | Direct RL infrastructure comparator, but its promotional rates should not become a permanent Xentropy cost assumption. |
| [Vercel Sandbox](https://vercel.com/docs/sandbox/pricing) | Pro usage draws on its monthly credit before overage; enterprise terms are custom. | Default `iad1` rates: active CPU $0.128/hour, allocated memory $0.0212/GB-hour, creations $0.60/million. CPU excludes I/O/model waits; memory has a one-minute minimum. | This is the existing Xentropy adapter's provider. Measure CPU and memory separately; wall-clock duration alone is not its supplier invoice. |

Lifecycle also affects cost. Daytona charges reserved CPU, RAM, and disk while
started and during start/stop transitions; stopped or paused environments retain
disk charges. Deleted environments can leave billable snapshots.
([Daytona billing](https://www.daytona.io/docs/billing)) Xentropy's ephemeral
execution should expose cleanup outcomes and promptly stop resources; persistent
environments need a storage policy before being sold.

## The closest evaluation pattern

[Prime hosted evaluations](https://docs.primeintellect.ai/tutorials-environments/hosted-evaluations)
separate two paths. Evaluations using Prime Inference follow the selected model's
pricing without a separate charge for the hosted evaluation sandbox. With a
custom model endpoint, Prime meters sandbox compute while the external provider
bills tokens. Cost depends on model, token usage, examples multiplied by rollouts,
and additional tools. Runs provide aggregate metrics and sample-level results.

That is useful precedent for Xentropy: sell a reusable environment and its
managed execution, allow customers to choose an evaluated agent, and keep the
agent's model cost distinguishable from the simulator's model cost. A component
API call, an evaluation case, a rollout, and a training step are different units.
An evaluation can call many components, and one component can require more
expensive model work than another.

Prime's [hosted training pricing page](https://docs.primeintellect.ai/hosted-training/models-and-pricing)
states that its legacy shared LoRA service stops accepting new runs on
**2026-10-05** and is moving toward dedicated runs. Its legacy per-token training
table is therefore unsuitable as a new long-term benchmark. No public
per-environment licensing rate was established from the reviewed sources. The
public evidence here primarily supports charging for execution, inference,
concurrency, and managed platform features.

Xentropy currently offers stateless contract-driven JSON simulation. Its test
bench supplies cases, assertions, and traces. These are useful building blocks
for evaluating tool-using agents, but they do not establish a stateful RL
environment, training integration, validated reward function, or generalized
behavioral fidelity. Those capabilities need their own implementation and
validation.

## Free pilot limits and future subscriptions

The current offering is a small free pilot. Account access is assigned by the
operator; subscriptions, paid tiers, overages, and checkout are coming soon.
Teams needing larger evaluations or managed service should reach out. No
Xentropy subscription amounts or runtime tariffs are proposed in this document.

| Scope | Hard pilot limit |
| --- | --- |
| Each account | 10 admitted component calls per UTC calendar month; 2 per UTC day; 1 per minute; 1 concurrent call |
| Entire service, across all accounts | 10 admitted component calls per UTC day; 1 concurrent call |
| Component package | 16 KiB |
| Invocation input | 8 KiB |
| Execution | 90-second deadline; only operator-allowlisted models |

**The global limit is essential.** A per-account allowance alone leaves total
operator spend growing with the number of accounts. The shared daily admission
cap bounds new executions to 10 per day regardless of registrations. The shared
concurrency cap restricts simultaneous execution, while monthly and short-window
account limits distribute pilot access. None of these is a financial spending
limit on inference.

Quota semantics should be explicit:

- Count one call when a component invocation is admitted. A failure after
  admission consumes the call because provisioning or inference may already
  have incurred cost.
- Reject invalid or unauthenticated requests and requests beyond available
  quota/concurrency before admission; they consume no admitted-call allowance.
- A workflow with four invoked components consumes four component calls. An
  evaluation case or rollout has no additional implied allowance.
- Check account and global limits together, atomically, before dispatch. A replay
  of an admitted idempotency key must not allocate another worker or consume a
  fresh allowance.
- An admission quota reset is separate from billing and provider usage
  reconciliation. Operator assignments, counters, and displayed limits must
  agree.
- Reach-out and coming-soon links do not create payments, renewable
  subscriptions, or invoices.

Future commercial design could charge for endpoint management, contract
revisions, access management, evaluation evidence, and capacity. Possible paid
differentiation includes trace retention, team permissions, reusable scenario
libraries, regression comparisons, and support. These remain roadmap
candidates. Actual pricing requires measured operating cost and customer demand;
competitor subscription amounts alone do not establish willingness to pay for
Xentropy.

## Runtime and inference economics

The following arithmetic normalizes **one running sandbox with 2 vCPU and
4 GiB/GB memory** for an hour, then divides by 60. It excludes inference,
subscription fees, network, storage beyond included amounts, startup work,
discounts, and platform overhead. Prime includes 5 GiB disk in its example.
Different CPU metering and isolation semantics prevent these figures from being
performance or total-cost equivalence claims.

| Supplier | Illustrative cost/hour | Illustrative cost/minute | Calculation |
| --- | --- | --- | --- |
| [Prime](https://docs.primeintellect.ai/sandboxes/overview) | $0.09100 | $0.00152 | `2 × 0.02 + 4 × 0.0125 + 5 × 0.0002` |
| [E2B](https://e2b.dev/pricing) | $0.16560 | $0.00276 | `(2 × 0.000014 + 4 × 0.0000045) × 3600` |
| [Daytona](https://www.daytona.io/pricing) | $0.16560 | $0.00276 | `2 × 0.0504 + 4 × 0.0162`, first 5 GiB disk free |
| [Modal sandbox](https://modal.com/pricing) | $0.23796 | $0.00397 | `(1 × 0.00003942 + 4 × 0.00000667) × 3600` |
| [Vercel, 100% active CPU](https://vercel.com/docs/sandbox/pricing) | $0.34080 | $0.00568 | `2 × 0.128 + 4 × 0.0212` |

For the capped pilot, assume Vercel `iad1`, 2 fully active vCPU for 90 seconds,
and 4 GB memory conservatively rounded up to two minutes. Compute arithmetic is
`2 × 0.128 × 90/3600 + 4 × 0.0212 × 120/3600`, or about **$0.00923/call**.
Ten calls/day gives about **$0.0923/day**; 310 calls in a 31-day month gives about
**$2.86/month**, excluding inference and other charges.
([Vercel pricing](https://vercel.com/docs/sandbox/pricing)) This is a supplier
compute estimate, not a total budget guarantee or Xentropy tariff.

Actual resource use, startup and cleanup, regional rates, transfers, storage,
control-plane hosting, and provider minimums affect the total. An unconfirmed
cleanup remains uncertain. The supplier timeout and prompt teardown need live
verification before a deadline can be treated as a measured cost ceiling.

**Inference must be tracked separately.** A model allowlist restricts which
models can consume the operator's access. The package and input byte caps limit
incoming material, but they do not specify billed input, output, cached, or
reasoning token counts. Harness overhead and model behavior also matter. The
90-second deadline limits execution time; it does not convert an invocation
into a fixed-priced token allotment. No token price or all-inclusive pilot
budget is assumed here.

For a suite, estimate simulator cost from admitted calls, their actual model
usage, and runtime; estimate the evaluated agent's model and tool costs
separately. Repeated cases, rollouts, retries, large context files, or a more
expensive simulator model can multiply cost without changing endpoint count.

## Before launching paid subscriptions

Keep commercial behavior in the platform, alongside the generic workspace runtime
package. The minimum commercial implementation needs:

1. Persistent accounts, access keys, entitlement history, and atomic admission
   reservations across server instances. Release concurrency on all completion
   and failure paths without undoing consumed monthly calls.
2. Durable, idempotent usage records linked to account, component revision,
   evaluation/case/rollout, request, supplier run, and tariff version. Store
   model input/output/cached usage when available and provider resource meters
   when verifiable; keep missing usage `null`, rather than manufacturing zero.
3. A reservation or hard spending ceiling before dispatch, with predictable
   behavior when token usage, provider cleanup, or execution outcome is unknown.
   Keep platform failures distinct from expected component HTTP responses.
4. An invoice preview showing platform fee, runtime, simulator inference,
   evaluated-agent inference when supplied through Xentropy, and optional tools
   or storage. Explicitly disclose prepaid credits, overage consent, renewal,
   downgrade, cancellation, and retention rules once those are implemented.
5. Provider usage reconciliation and cost measurements from live hosted runs.
   The existing adapter's remote sandbox launch has not yet been verified; local
   simulations and deterministic lifecycle tests do not establish supplier
   invoices or production operating margins.

Do not bundle an unknown amount of inference into a future subscription or turn
an admission counter into an invoice. During the free pilot, gather
cost-per-call and cost-per-case distributions, startup/cleanup overhead, and
quota demand. Use that evidence to decide whether customers prefer transparent
resource/token meters or model-specific simulation credits with a published
conversion table.
