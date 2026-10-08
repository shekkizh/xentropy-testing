# Managed execution wedge and roadmap

Use Xentropy's managed service for our own platform first. The service already
accepts instructions and native files, prepares executable code when enabled,
and runs existing clients and tests in disposable workspaces. Dogfooding should
exercise that same public management API and credit ledger.

The wedge is **test one missing dependency with the clients and tests you already
have**. Supply its behavior instructions and current project files, prepare the
replacement, and run the native workflow. When the real dependency is available,
point the same consumer and assertions at it. Preparation creates ordinary
software; subsequent runs need no model. Requests keep their existing protocol.

## Why this use case is worth testing

A missing dependency can block integration even when its consumer exists.
Xentropy can provide a repeatable place to prepare and run the replacement while
preserving the native client. That is a useful internal use case and a plausible
customer job. It remains a value hypothesis until we measure the work saved.

A coding agent plus a shell or existing CI can also implement and run a fake.
[Prism](https://github.com/stoplightio/prism) already supports specification-based
HTTP mocks, and [WireMock's MCP tools](https://docs.wiremock.io/ai-mcp/mcp-tools)
let agents manage mock APIs and inspect requests. Code generation, hosted compute,
and agent access alone are not sufficient differentiation. Compare Xentropy with
the best available workflow using identical instructions and tests.

Our initial customer is a developer with an actual unavailable dependency and
an existing consumer test. Prefer one bounded read-only dependency for the first
pilot. Complex stateful environments, broad cloud emulation, training loops,
and an outer evaluation agent do not answer this first value question.

## Delivery stages and gates

| Stage | Deliverable | Evidence and gate | Current status |
| --- | --- | --- | --- |
| 1. Use our own execution path | Existing hosted browser connection plus visible monthly credits; versioned operation prices and durable reservations; runnable own-platform workload | Deterministic checks verify account isolation, credit exhaustion/reset, replay, failure accounting, and native platform behavior in the workload | Integration implemented; validation runs are recorded separately |
| 2. Verify actual managed execution | Run the own-platform native workload through `/v1/workspaces` in a real Vercel Sandbox | Passing output, injected regression detected, confirmed cleanup, retained replay, and exactly one original credit charge in the saved report | Verified for the supplied-code own-platform workload on 2026-10-06; public runtime deployment and hosted preparation are separate |
| 3. Test the missing-dependency wedge | One actual blocked workflow; prepare one replacement from instructions while preserving the consumer and independent tests | Same tests against replacement and a reference/real implementation; compare setup and correction effort with coding agent plus shell/CI | Pending selection of an actual development dependency |
| 4. Verify independent reuse | Two or three teams bring their own blocked workflow and use the existing product | At least two return for a second change and identify a concrete paid pilot budget or commitment | Pending independent users; no customer evidence claimed |

The recorded Stage 1 workload started the then-current internal platform inside
a workspace and exercised its native management routes, authorization boundaries,
original binary client, and an injected failing fixture. Those historical local
management routes are now retired from the customer surface; the recorded
evidence remains unchanged. It is a supplied-code
workload, not proof that an unavailable external dependency has been simulated
faithfully. It performs no model inference.

On **2026-10-06**, `npm run test:platform-dogfood` passed through the actual credit
control plane and a real Vercel Sandbox. The run exercised the actual platform's
native routes, authorization, existing file references, original binary client,
and injected fixture failure. Cleanup was confirmed stopped. Replaying the same
operation key returned the same call, and the ledger retained exactly 100,000
micro-USD ($0.10) of credits. This is an internal illustrative test tariff, not a
supplier invoice or public production price. The run used no model inference.
See the [retained live evidence](evidence/platform-dogfood-2026-10-06.json).

The script creates a temporary account/control plane and writes
`artifacts/platform-dogfood.json`. Run it with operator Sandbox credentials to
repeat this check. A missing-credentials report is a blocker report, not a passing
remote smoke test. This result verifies the supplied-code workload in a real VM;
it does not establish hosted preparation fidelity, an external missing-dependency
pilot, or a deployed public runtime.

### GitHub CI

The **Own platform through hosted Xentropy** workflow runs this same check from
GitHub Actions on `main`. It starts a temporary Xentropy control plane, submits
the platform through its workspace API, and executes in a real Vercel Sandbox.
This validates our managed execution path; it is separate from testing a deployed
public control plane. No model key is used. Each run uploads
`artifacts/platform-dogfood.json`, including unsuccessful runs where evidence can
be retained.

Configure these repository Actions secrets with a CI-specific Vercel credential:
`VERCEL_TOKEN`, `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`. Then run the workflow
manually on `main` and inspect its live report. A dispatched or enabled run with
missing credentials fails; it never substitutes a mock or counts as live validation.
See [GitHub's secret setup](https://docs.github.com/en/actions/how-tos/write-workflows/choose-what-workflows-do/use-secrets).

After the manual run passes, set the repository Actions variable
`XENTROPY_PLATFORM_DOGFOOD_ENABLED` to `true` to run automatically for relevant
changes merged into `main`. Until activation, automatic live jobs are skipped;
the existing pull-request validation continues to run. The workflow has no
pull-request trigger and provides provider credentials only to its live step.
Runs serialize without cancelling an active sandbox job; GitHub keeps the latest
pending run. This is one live smoke check, with no new product features.

For stage 3, select a real missing dependency before writing another showcase.
Keep behavior requirements separate from the independent consumer assertions.
Use representative normal, boundary, and error cases, including withheld cases,
and retain the original client. Repeat the runs, investigate false passes, then
switch the consumer to the reference or real dependency without rewriting the
assertions. Record preparation edits and maintenance after a requirement change.

## Proposed pilot success and stop criteria

These are decision targets, not existing results or service guarantees:

- Reduce total setup and correction effort by at least 50% against the best
  coding-agent plus shell/CI baseline for the selected task.
- Reach at least 95% agreement on the pilot's independently reviewed behavior
  cases, with no observed false pass on designated critical cases. Report the
  cases and sample count; do not generalize a small pilot into universal fidelity.
- Detect the seeded consumer regressions. Distinguish failed assertions,
  preparation/run failures, and uncertain cleanup in the evidence.
- Show repeat usage that saves work after a second requirement change, with
  latency and total preparation/run cost acceptable to the users doing the job.
- Obtain independent reuse and a concrete paid pilot commitment before expanding
  subscriptions or product scope.

Narrow or stop the managed product hypothesis if the ordinary coding-agent
workflow is equally quick and more reliable, if maintenance exceeds time saved,
or if simulated behavior gives false confidence. Internal execution can remain
useful without claiming validated customer demand.

## Free subscription supports the experiment

Invited accounts receive $0/month, including $5 in simulation credits each UTC
calendar month, without rollover, a card, or automatic overage. Configure and
publish fixed Prepare prices per model and a fixed Run price; the ledger pauses
execution when the next operation exceeds the balance. Invalid requests and
matching retained replays add no charge. Admitted failures and indeterminate
outcomes retain their original charge. Shared worker capacity remains operational.

Credits are Xentropy entitlement, not a supplier spending ceiling. Measure actual
preparation inference, run compute, startup/cleanup, and human correction effort
separately. Reusing prepared code means Run does not need another model call.
See [credit semantics](sandbox-service.md) and [cost research](sandbox-pricing-research.md).

Keep this roadmap focused on evidence for one missing dependency. New orchestration
features, protocol adapters, public model preparation, paid checkout, and a broader
evaluation platform wait for a demonstrated need from that workflow.
