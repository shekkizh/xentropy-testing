# Service fidelity benchmark

This experimental benchmark measures whether a coding agent can build a working
native service substitute from a precise public contract. Version 0.1 contains
five tasks and 28 composed workflows derived from the regression suites of
Valkey 8.0.1 and NATS 2.10.24. It tests state, recovery, concurrency and protocol
behavior with executable assertions, without an LLM judge.

| Task | Workflows | Behavior that a happy-path mock misses |
| --- | ---: | --- |
| Valkey transactions | 6 | WATCH conflicts, atomic visibility, queued versus runtime errors, client isolation, binary framing |
| Valkey streams | 6 | Consumer ownership, pending history, recovery cursors, deletion, trimming, blocking, delivery counts |
| Valkey expiry/pub-sub | 5 | Conditional leases, expiry invalidation, PERSIST, overlapping subscriptions, disconnect cleanup |
| NATS routing | 5 | Wildcards, queue membership, request/reply, unsubscribe lifecycle, binary/fragmented frames |
| NATS JetStream | 6 | Durable pull state, acknowledgement floors, negative acknowledgement/redelivery, limits, deduplication, retention |

These are original tasks based on real upstream regression workflows. They are
not full downstream application test suites or a general coding leaderboard.
[Research and next layers](RESEARCH.md) explains which existing datasets to reuse
for those complementary questions. The Node standard-library constraint is a
controlled simulator track: installing the real reference service is not a
solution. A future production-reuse track should permit dependencies and score
its provisioning cost separately.

See [development validation and retained attempts](evidence/2026-10-06/README.md)
for oracle controls, live pilots, corrections and limitations.

## Run

Requires Node 24+, the root `npm ci`, and pinned reference binaries for local
oracle calibration. Commands below run from the repository root. Local oracle
commands execute trusted upstream binaries; generated candidates only execute
inside Vercel Sandboxes.

```sh
npm ci
npm run test:benchmark
node --import tsx benchmarks/service-fidelity/run.mjs list
bash benchmarks/service-fidelity/build-references.sh /tmp/fidelity-references
node --import tsx benchmarks/service-fidelity/run.mjs calibrate \
  --valkey /tmp/fidelity-references/bin/valkey-server \
  --nats /tmp/fidelity-references/bin/nats-server \
  --seeds 1,29,108 --out /tmp/fidelity-calibration
```

`calibrate` requires every positive control to pass and every task's deliberate
fault to be triggered and detected. It corrupts a real upstream reply or state
transition: false EXEC success, duplicate XACK success, PERSIST losing its value,
duplicate NATS delivery, and NAK treated as ACK. These controls demonstrate
sensitivity to specific faults; they do not establish exhaustive fault coverage.
CI builds the exact upstream commits and runs this calibration without inference.
The runner checks binary versions and records their hashes. A version string is
not proof of source identity: preserve the build logs and pinned checkout, too.

For live generation, provide `OPENAI_API_KEY` and either Vercel OIDC credentials
or all of `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` in the trusted host
environment. Preparation and grading incur usage on that account. For Eve, first
run `npm ci --prefix benchmarks/service-fidelity/adapters/eve`.

```sh
node --import tsx benchmarks/service-fidelity/run.mjs run \
  --adapter codex --model gpt-6-luna --tasks valkey-streams \
  --seeds 7843,9817,108 --attempts 3 --out /tmp/fidelity-codex
node --import tsx benchmarks/service-fidelity/run.mjs run \
  --adapter eve --model gpt-6-luna --tasks valkey-streams \
  --seeds 7843,9817,108 --attempts 3 --out /tmp/fidelity-eve
```

The model ID is explicit and must be available to the account. Omit `--tasks` to
run all five. Omit `--seeds` for three new random seeds; keep the same seeds across
setups for paired comparisons. Each attempt generates one candidate from scratch,
then grades that unchanged candidate on every seed in fresh VMs. Seeds vary names,
values, payload sizes and selected workflow parameters. They do not create new
workflow families. A new output directory is required to avoid overwriting evidence.

To evaluate an implementation prepared by another setup, put its UTF-8 source
files, including `server.mjs`, in a directory and use:

```sh
node --import tsx benchmarks/service-fidelity/run.mjs grade \
  --tasks valkey-streams --candidate /absolute/candidate \
  --seeds 7843,9817,108 --out /tmp/fidelity-imported
```

## Isolation and budgets

Only `public/` files and the common platform preparation prompt enter the
preparation VM. No verifier or grading seed is supplied. Codex uses the pinned
0.160.0 SDK/CLI with native coding tools; Eve 0.71.2 uses a Sandbox shell tool.
Codex's Responses authorization is injected by Vercel's network broker; Eve calls
the provider from its trusted host. Provider credentials are not written into
candidate files. Codex preparation has a Responses-only egress rule; Eve's guest
has no egress. Neither can fetch upstream test sources from the guest.

Each preparation has a 240-second agent deadline, plus separately measured VM
provisioning/cleanup. Eve includes local app startup in its deadline and has its
own step/token caps; Codex does not have identical token caps. Consequently this
compares the configured setups under a common wall-time ceiling, not identical
internal tools, token budgets or reasoning defaults. Reasoning settings remain
adapter defaults and are not normalized in v0.1. Both use 2-vCPU Node 24 preparation and grading
VMs. The image tag is recorded but not an immutable image digest.

Grading starts a fresh VM with no network egress or model credentials. Trusted
verifier files are root-only; the candidate runs as UID/GID 65534 with a minimal
environment and a 60-second task deadline. Candidates cannot replace the result
file by printing JSON. Artifacts are bounded, validated and copied as ordinary
files; symlinks are rejected. Every VM has a lifetime backstop and an explicit
stop attempt; cleanup uncertainty is recorded.

The verifiers are public in this repository. Withholding them during a run
reduces leakage but does not guarantee training-data novelty or resistance to
deliberately adversarial code. Before a consequential model choice, maintain
private held-out workflow families and inspect candidates for hard-coded answers.

## Read the evidence

`report.json` records task/harness hashes, versions, seeds, all outcomes, generation
metadata, raw provider token telemetry when available, timing and cleanup. The
candidate bundle is retained per task/attempt for replay. Preparation failures
retain the entire planned denominator. Setup/transport errors are separate from
agent failures and make the comparison ineligible. Partial checkpoint reports
remain provisional until the full planned matrix finishes.

Primary score is strict task success: **every workflow must pass**. Also report
success across all seeds for each generated candidate and a task/category macro
average. A task with many easy assertions cannot dominate the overall score.
Unknown invoice costs remain `null`; elapsed wall time and token counts are not
Vercel invoices. Never infer that Eve is cheaper solely from one token ratio.

Start with the same model and prompt across harnesses, then vary models. Use at
least three independent preparations per task, report every attempt and paired
task-level uncertainty, and add more task families before declaring a winner.
The runner deliberately does not manufacture statistical confidence from the
small v0.1 task set. Capture inference, Sandbox, storage and retry charges before
calculating cost per successful task. `comparisonEligible` means a complete run
without known infrastructure failures, not sufficient statistical evidence.

`oracle`, `calibrate`, `grade`, and `run` exit nonzero on incomplete/failing runs;
this is expected for candidates that fail fidelity tests. Inspect the retained
report rather than dropping those attempts.
