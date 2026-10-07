# Service fidelity benchmark

This benchmark measures whether a coding setup can build a working native service
substitute from a precise public contract. Protocol version 2.0.0 contains five
existing task families, **33 composed workflows**, and **13 distinct fault models**
exercised through **17 task/control combinations** against Valkey 8.0.1 and NATS 2.10.24. Executable assertions check state, recovery,
concurrency and wire behavior; there is no LLM judge.

| Task | Task version | Workflows | Mutation controls | Behavior checked |
| --- | --- | ---: | ---: | --- |
| Valkey transactions | 1.2.0 | 7 | 3 | WATCH conflicts and cleanup, lifecycle errors, queued versus runtime errors, client isolation, exact RESP types, binary framing |
| Valkey streams | 1.2.0 | 9 | 6 | Consumer history/counts, elapsed idle and reset, positive claim thresholds, scan cap/cursors, numeric ranges, duplicate binary fields, deletion, trimming, blocking |
| Valkey expiry/pub-sub | 1.2.0 | 6 | 4 | Conditional leases, expiry invalidation, PERSIST, overlapping subscriptions, EOF/QUIT cleanup, no backlog, exact RESP types |
| NATS routing | 1.0.1 | 5 | 2 | Wildcards, queue membership, request/reply, unsubscribe lifecycle, binary/fragmented frames |
| NATS JetStream | 1.0.1 | 6 | 2 | Durable pull state, acknowledgement floors, negative acknowledgement/redelivery, limits, deduplication, retention |

These are original tasks informed by pinned upstream regression workflows. They
are bounded component contracts, not full downstream application suites or a
general coding leaderboard. The Node standard-library constraint is a controlled
simulator track: installing the real service is not a solution. No new task
families were added in this rigor update. [Research and limits](RESEARCH.md)
describes complementary evaluation layers.

The [retained development attempts](evidence/2026-10-06/README.md) used earlier task
versions and unequal native-adapter settings. They remain historical pilot evidence.
They do not establish a model or setup winner, and must not be pooled with the
current verifier results. [Current rigor evidence](evidence/2026-10-07-rigor/README.md)
records the new calibration and any separately labeled controlled pilot. Exact RESP checking also corrected an earlier public
stream contract: deleted pending-history entries contain a **null array** payload,
while empty XPENDING uses null bulks for its smallest/greatest IDs.

## Calibrate without inference

Requires Node 24+, root `npm ci`, and pinned reference binaries. Run from the
repository root. Local oracle commands execute trusted upstream binaries;
generated candidates execute only inside Vercel Sandboxes.

```sh
npm ci
npm run test:benchmark
npm run benchmark -- list
bash benchmarks/service-fidelity/build-references.sh /tmp/fidelity-references
FIDELITY_VALKEY_BINARY=/tmp/fidelity-references/bin/valkey-server \
  node --test benchmarks/service-fidelity/test/verifier-oracle.test.mjs
npm run benchmark -- calibrate \
  --valkey /tmp/fidelity-references/bin/valkey-server \
  --nats /tmp/fidelity-references/bin/nats-server \
  --seeds 1,29,108 --out /tmp/fidelity-calibration
```

Every positive workflow must pass, and every declared mutation must have a
positive injection hit count and a detected failure on every calibration seed.
The controls include false EXEC/XACK success, swapped null frames, simple replies
encoded as bulk strings, frozen pending idle, ignored history COUNT, enlarged
claim scans, PERSIST value loss, ghost publication counts, duplicate/dropped NATS
delivery, and reversed ACK/NAK semantics. Seventeen counts task/control pairings across 13 distinct fault models;
some wire-type controls are shared between tasks. Three calibration seeds produce
99 positive workflow checks and 51 mutation runs. These demonstrate sensitivity
to specified faults, not exhaustive fault coverage.

CI builds the exact upstream commits, runs pinned Valkey regression tests and
calibrates all five tasks without model inference. The runner checks observed
binary versions and records SHA-256 hashes. A version string alone does not prove
source identity: retain the build logs and pinned checkout.

## Freeze and run a controlled experiment

The controlled workflow compares **one-shot**, **edit-only**, and **agent** using
the same native OpenAI model ID, explicit reasoning effort, public prompt/files,
service tier and budget ceilings. One-shot has one completion and no tools;
edit-only has file inspection/edit tools; agent additionally executes commands
inside its isolated Sandbox. The tool capability is the treatment being tested.
This differs from the legacy native Codex-versus-Eve setup comparison.

For live generation, set `OPENAI_API_KEY` and either Vercel OIDC credentials or all
of `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` in the trusted host.
Preparation and grading incur account usage. Select an available native OpenAI
model ID; the example variable below must be set before planning.

```sh
# Set FIDELITY_MODEL to the native model ID you intend to evaluate.
npm run benchmark -- plan \
  --model "$FIDELITY_MODEL" --reasoning-effort medium \
  --attempts 3 --seeds 1,29,108 --purpose decision \
  --prepare-seconds 240 --max-output-tokens 32000 --max-model-calls 80 \
  --calibration /tmp/fidelity-calibration/report.json \
  --out /tmp/fidelity-plan
npm run benchmark -- experiment \
  --plan /tmp/fidelity-plan/plan.json --out /tmp/fidelity-experiment
npm run benchmark -- compare \
  --plan /tmp/fidelity-plan/plan.json \
  --reports /tmp/fidelity-experiment/report.json \
  --out /tmp/fidelity-comparison
```

Planning performs no inference. Omit `--tasks` for all five families; specify
comma-separated task IDs to select a subset. The plan fixes task/prompt/harness
hashes, model, reasoning, seeds, independent preparation count, budgets and the
rotating arm order before generation. A full five-task, three-attempt plan creates
45 candidates and grades each on three seeds: 135 grading trials. A fresh output
directory is required for each command. Source hashes are checked before and after preparations and grading. Changes
after planning invalidate the experiment; recalibrate and create a new plan.

`--purpose decision` requires matching completed positive/mutation calibration,
at least three independent preparations per task/arm, and at least two seeds.
The calibration must match the selected tasks, source hashes and seeds exactly.
The default `--purpose pilot` permits smaller development runs and does not
require calibration; its comparison remains explicitly ineligible for a decision.
A calibrated decision plan establishes procedural validity for these contracts,
not broad statistical confidence or a general winner.

`experiment` accepts only the frozen plan and output path; settings cannot be
overridden mid-run. Each preparation produces one immutable candidate, which is
graded unchanged on every seed in fresh VMs. Names, values, payload sizes and some
workflow parameters vary by seed. Seeds are repeated tests of a candidate, not
independent preparations or new workflow families. `compare` writes
`comparison.json` and rejects mismatched plans/models/prompts/budgets/hashes and
duplicate evidence. Comma-separated report paths must contain disjoint evidence.

## Isolation, budgets and failures

Only public task files and the common preparation prompt enter preparation. No
verifier or grading seed is supplied. In controlled arms, the trusted host calls
the Responses API with no model substitution or automatic retry; credentials
never enter guest commands. Every request uses the remaining cumulative output
budget, including reasoning tokens. The model-call ceiling also applies; one-shot
ends after its first completion. Input-token usage is recorded and is not capped
by the output-token setting. All arms use the same configured preparation deadline
and budget ceilings; preparation-loop and total lifecycle durations are recorded
separately.

Agent commands run as UID/GID 65534 in a 2-vCPU Node 24 Sandbox with no egress and
a minimal environment. Before exporting an agent checkpoint, the trusted host
freezes candidate processes and revokes write access. Failed freeze prevents
export. Grading uses a separate fresh VM with no egress or model credentials,
root-only verifier files, and a 60-second task deadline. The candidate cannot
replace results by printing JSON. Bundles are bounded and validated; symlinks are
rejected. Every VM has a lifetime backstop and an explicit stop attempt; cleanup
uncertainty makes a controlled comparison ineligible. The image tag is recorded,
but is not an immutable image digest.

Preparation timeouts and budget failures retain the planned denominator as
preparation failures. Available edit-only/agent checkpoints may be graded for
diagnostics, with separate checkpoint results; they cannot become primary
successes. Infrastructure failures, model drift, service-tier drift, missing
provenance, incomplete evidence and uncertain cleanup make comparisons ineligible.
Completed preparations require matching observed prompt/model/tier provenance.
Unexpected grading exceptions are retained as infrastructure rows.
A failed candidate is a result to retain, not an attempt to discard.

## Read and preserve the evidence

`plan.json` preserves the intended experiment before inference. `report.json`
retains every planned preparation and grading result, task/prompt/harness hashes,
observed model/service tier, candidate hashes, raw provider usage when available,
timing, cleanup and error telemetry. Reports are saved incrementally; partial
reports remain provisional until every planned result is retained. Candidate bundles and bounded tool events
are retained per preparation. Tool events contain write sizes/hashes and bounded
results; they do not log encrypted reasoning.

Primary success requires a completed preparation whose unchanged candidate passes
**every workflow on every planned seed**. The comparison reports completion,
strict all-seed candidate success by arm/task, and descriptive paired differences.
It does not treat correlated seeds as independent samples or produce a winner
claim. Invoice costs and cost per success remain `null`; token ratios and elapsed
time are not model-plus-Sandbox invoices. Retain actual charges before making a
cost claim. `comparisonEligible` checks procedural evidence completeness and
matching conditions, not external validity or sufficient statistical power.

The verifiers are public. Withholding them during preparation reduces direct
leakage but does not prove training-data novelty or resistance to adversarial
code. Consequential choices still need separately validated held-out behaviors
or downstream applications. Current rigor changes do not add those datasets.

## Eve through Vercel AI Gateway

The native Eve adapter accepts a Gateway `provider/model` ID and reads
`AI_GATEWAY_API_KEY` from its trusted host. For example:

```sh
npm ci --prefix benchmarks/service-fidelity/adapters/eve
npm run benchmark -- run --adapter eve --model zai/glm-5.3-flash \
  --tasks valkey-transactions,valkey-streams,valkey-expiry-pubsub,nats-routing,nats-jetstream \
  --attempts 1 --seeds 1,29,108 --out /tmp/fidelity-eve-glm-baseline
```

Configure Vercel Sandbox credentials as described above. Load the Gateway key
through the process environment; do not put credentials in CLI arguments or run
artifacts. Unqualified model IDs retain the direct OpenAI route and require
`OPENAI_API_KEY`. Slash-qualified IDs are rejected for Codex and controlled runs.

This is a native Eve development run using the existing task contracts, hidden
verifiers, and 240-second preparation limit. It is not a matched-budget comparison
against the controlled arms. Keep every attempt, failed preparation, and trace;
use new output directories for subsequent iterations. Scores across changed task
or harness hashes must be identified as separate development evidence.

## Legacy adapters and imported candidates

Native Codex/Eve runs remain available as development tracks. They have differing
tools, reasoning defaults and internal token caps; do not interpret them as the
matched controlled arms. Codex uses SDK/CLI 0.160.0, Eve uses 0.71.2. Install the
Eve adapter dependencies before its native run.

```sh
npm ci --prefix benchmarks/service-fidelity/adapters/eve
npm run benchmark -- run --adapter codex --model "$FIDELITY_MODEL" \
  --tasks valkey-streams --attempts 3 --seeds 1,29,108 --out /tmp/fidelity-codex
npm run benchmark -- run --adapter eve --model "$FIDELITY_MODEL" \
  --tasks valkey-streams --attempts 3 --seeds 1,29,108 --out /tmp/fidelity-eve
npm run benchmark -- grade --tasks valkey-streams --candidate /absolute/candidate \
  --seeds 1,29,108 --out /tmp/fidelity-imported
```

Imported candidates contain UTF-8 files including `server.mjs` and are frozen
once before grading. Legacy `run`/`grade` reports are not substitutes for frozen
controlled experiment evidence. Calibration and candidate commands exit nonzero
on failed/incomplete outcomes; a complete experiment can therefore retain valid
comparative evidence even when its process exits nonzero because candidates fail.
`compare` exits nonzero when the comparison is ineligible. Inspect retained reports
instead of omitting unsuccessful attempts.
