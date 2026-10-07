# Benchmark rigor validation — 2026-10-07 UTC

This update tests the premise that iterative editing and execution improve native
service reconstruction over a single completion. An agent advantage is a hypothesis
to measure; the benchmark does not require that outcome to be useful.

## Calibration

[calibration.json](calibration.json) records the final protocol 2.0.0 source hash,
five existing task families, and seeds `1,29,108`:

- **99/99 positive workflow checks passed** against Valkey 8.0.1 and NATS 2.10.24.
- **51/51 mutation runs were triggered and detected**: 13 distinct fault models,
  applied in 17 task/control combinations on each seed.
- No oracle infrastructure failures were recorded.

The reference versions and binary SHA-256 values are retained. Local absolute
binary paths were omitted from this published copy; the calibration certificate
in the decision plan hashes this copy. The runner does not independently prove
the binaries' source commits. CI builds the pinned commits and recalibrates them.

The targeted regression suite also passed **52/52 tests** with the pinned Valkey
binary enabled. Repository type checks, platform/hosting/service tests, 16 Python
tests, builds, and all five browser tests passed locally.

## Live controlled pilot

[pilot/plan.json](pilot/plan.json), [pilot/report.json](pilot/report.json), and
[comparison.json](comparison.json) retain a complete three-arm pilot on
`valkey-transactions` 1.2.0: one preparation per arm and seeds `1,29`, using
`gpt-6.1-sol`, high reasoning, the default service tier, a 240-second generation
deadline, and 32,000 cumulative output tokens. Actual model/tier provenance
matched in every observed response. All preparation and grading VMs stopped.

| Arm | Preparation outcome | Model calls | Tool calls | Frozen artifact on each seed |
| --- | --- | ---: | ---: | --- |
| One-shot | Completed in 113.0 s | 1 | 0 | 7/7 workflows passed |
| Edit-only | 240 s timeout | 6 | 5 | Checkpoint: 7/7 workflows passed |
| Agent | 240 s timeout | 9 | 8 | Checkpoint: 7/7 workflows passed |

The strict completed-candidate score is 1/1, 0/1, 0/1 respectively. **All three
saved implementations passed the bounded service contract.** The failed primary
rows for the iterative arms mean preparation did not finish, not that their code
failed the protocol tests. Available deadline artifacts are preserved separately.
The comparator correctly returns `comparisonEligible: false` with `pilot_only`;
the experiment and compare commands' nonzero exits are expected.

The traces show edit-only writing the server, a launcher and a test file. The
agent inspected the remote environment, wrote server/tests/launcher files, and
used a shell command to edit the server. It did not finish a self-test run before
the deadline. Generation-loop timing excludes VM provisioning/export/cleanup;
the agent's recorded 240.3 s includes the trusted freeze after its deadline.
The grader launches `node server.mjs`; generated launchers and self-tests are
not independently scored. This is service protocol fidelity, not complete
end-to-end application validation.

Every candidate bundle and bounded event trace is retained under
`pilot/valkey-transactions-1-{arm}/`. The timed-out calls lack final provider usage,
so edit-only/agent token totals are explicitly partial and are not cost estimates.
This single-task pilot establishes that a single completion can suffice here;
it cannot establish a stable arm ranking, general necessity of agents, or cost
advantage. It also demonstrates why completion and artifact fidelity must both
be inspected before interpreting a benchmark result.

## Frozen decision plan

[decision-plan.json](decision-plan.json) is a validated, **unexecuted** full-suite
plan: `gpt-6.1-sol`, high reasoning, three independent preparations per task/arm,
three seeds, and all five current tasks. It schedules 45 preparations and 135
grading trials. Each preparation has a 240-second deadline, 32,000 cumulative
output tokens including reasoning, and at most 80 model calls; one-shot is limited
to one call. Invoice costs are unknown.

With the documented model and Sandbox credentials configured, run it from this
unchanged checkout with:

```sh
npm run benchmark -- experiment \
  --plan benchmarks/service-fidelity/evidence/2026-10-07-rigor/decision-plan.json \
  --out /tmp/fidelity-decision-run
```

Planning and validating this matrix makes no model calls. No decision-sized
model comparison or general claim that coding agents are necessary is established
by calibration. Source changes require fresh calibration and a new plan.
