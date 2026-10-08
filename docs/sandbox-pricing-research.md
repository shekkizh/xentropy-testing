# Sandbox and agent evaluation pricing research

Research date: **2026-10-05**. Currency: USD. Sources below are the providers' own
pricing pages and documentation, accessed on that date. Rates are a snapshot;
regional rates, taxes, discounts, and account agreements can change them.

**Xentropy's invite-only free subscription is $0/month, including $5 in simulation
credits each UTC calendar month.** Credits do not roll over, require no card,
and permit no automatic overage. Paid subscriptions are coming soon. The operator
configures fixed Xentropy credit prices for Prepare per approved model and for
Run, which uses no model. The configured service publishes those prices at
`GET /v1/plans`. Credits pay for Xentropy operations; they are not a pass-through
supplier invoice. Provider prices below inform operating-cost research and do
not set Xentropy's credit prices.

[v0's current pricing page](https://v0.app/pricing) lists free access at $0/month,
a seven-message daily limit, and $5 in **one-time** credits for new users. It is
precedent for explaining free access separately from credits, not evidence for
Xentropy's monthly amount. Xentropy's recurring $5 allowance is its own product
decision and does not copy v0's daily message cap.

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

For Xentropy, Prepare and Run are distinct operations. A preparation can create
an executable dependency once, then multiple native test runs can use those files
without another model invocation. An agent evaluation, a test case, and a
workspace run are different units; one run may contain many service calls.

The current product prepares ordinary software from instructions and files, then
runs existing native clients and tests in the same workspace. State comes from
that software. There is no separate response generator, managed outer evaluator,
reward function, or training loop. Passing tests do not establish equivalence to
a real dependency. The [focused roadmap](managed-wedge-roadmap.md) requires a
comparative missing-dependency pilot before broadening the product.

## Free subscription and credit semantics

| Property | Current behavior |
| --- | --- |
| Free subscription | $0/month; $5 in simulation credits each UTC calendar month |
| Renewals | Calendar UTC reset; no rollover, card, or automatic overage |
| Prepare | Fixed configured Xentropy credit price per approved model |
| Run | Fixed configured Xentropy credit price; no model required |
| Exhausted balance | Execution pauses with `credits_exhausted` until renewal |
| Invalid/rejected work | No credit charge or worker allocation |
| Admitted failed/indeterminate work | Original credit charge retained |
| Matching retained replay | Original evidence returned; no additional charge |
| Worker availability | Shared operational capacity; no user daily/minute or count quota |
| Operation duration | Four-minute provisioning/execution deadline plus bounded cleanup |

The ledger reserves integer micro-USD credits before dispatch and retains the
price, tariff version, and admission month. One dollar is 1,000,000 micro-USD.
Prepare rates are configured through `XENTROPY_SERVICE_MODEL_CREDIT_RATES`; the
Run rate uses `XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD`. Missing prices disable the
respective operation. See [service documentation](sandbox-service.md).

A fixed credit tariff gives users a predictable entitlement but does not measure
supplier cost. Account count still multiplies operator exposure. Control account
invitations and shared worker capacity, and measure actual provider spend before
choosing tariffs or enabling larger public access. Trusted preparation's model
broker does not enforce a hard per-guest token/currency budget; the $5 credit
allowance is not such a budget. Supplied-code Run has no model authorization.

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

For an illustrative native workspace operation, assume Vercel `iad1`, 2 fully
active vCPU and 4 GB memory for the full four-minute deadline. Compute arithmetic
is `2 × 0.128 × 240/3600 + 4 × 0.0212 × 240/3600`, or about **$0.02272/operation**,
excluding inference, transfers, control-plane hosting, startup/cleanup outside
the example, and other charges. CPU waiting on model or network calls is not
active CPU. This is supplier compute arithmetic, not a measured ceiling or an
Xentropy tariff. [Vercel pricing](https://vercel.com/docs/sandbox/pricing)

Actual preparation costs also depend on model requests and token usage. Generated
files can be reused in later Run operations, which need no model. Track preparation
and run costs separately, including failures, repeated samples, startup, cleanup,
and human correction time. Missing provider usage remains unknown, not zero.

## Evidence needed before paid subscriptions

The free offering has accounts, atomic credit reservations, idempotent retained
results, and per-operation tariff records in a single-process persistent ledger.
Those mechanics do not establish production margins or validated demand. Before
setting paid terms:

1. The own-platform supplied-code workload has passed in a real Vercel Sandbox
   with confirmed cleanup and replay accounting; see the roadmap's live evidence.
   Verify stored workspace files, actual preparation, deployed runtime access, and supplier
   usage separately. This run did not establish an invoice or production margin.
2. Compare one actual missing-dependency task with a coding agent plus ordinary
   shell/CI. Measure setup time, correction work, repeated-run cost, and errors
   caught by independent native tests.
3. Observe independent users returning with a second change and a concrete paid
   pilot commitment. Competitor fees do not establish willingness to pay here.
4. Reconcile supplier usage with retained operation records and choose tariffs
   that can cover measured costs and support. Keep user credit prices distinct
   from supplier token/resource rates.

Keep the roadmap on this evidence. Additional billing tiers, broader orchestration,
and an evaluation/training platform are outside the current wedge.
