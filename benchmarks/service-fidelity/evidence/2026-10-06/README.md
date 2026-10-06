# Development validation — 2026-10-06

The suite is sensitive to real state/protocol defects, and Vercel Sandbox can run
both preparation and isolated grading. These development pilots do **not** establish
an agent winner or a cost advantage. Models, budgets and task hashes are recorded;
reasoning defaults and token caps are not normalized, attempt counts are unequal,
and the harness changed during development.

## Controls

- Audited task versions: Valkey 1.1.0; NATS 1.0.1.
- Pinned Valkey 8.0.1 and NATS 2.10.24: **84/84** positive workflow checks passed
  across seeds 1, 29, 108. All **15/15** mutation runs were triggered and detected.
- After the final client failure-handling fixes: **28/28** positive checks and
  **5/5** detected mutation controls at seed 29.
- A separate live Sandbox probe confirmed candidate UID/GID 65534, denied reads
  of verifier inputs, denied writes to the result file, no credential environment
  variables, and confirmed Sandbox cleanup. This probes those specific boundaries;
  it is not a general adversarial security certification.
- Local repository checks, 14 benchmark regressions, seven Eve adapter tests,
  TypeScript/build checks, 16 Python tests and five browser tests passed.

## Model attempts

All requested `gpt-6-luna`, with a 240-second preparation ceiling, two grading
seeds (7843, 9817), and 2-vCPU Node 24 Sandboxes. Eve observed
`openai/gpt-6-luna`; Codex's SDK did not expose an observed model identifier.

| Audited task | Setup | Attempts | Observed result |
| --- | --- | ---: | --- |
| Stream recovery | Eve | 1 | Completed in 205.8 s; 5/6 workflows passed on each seed; blocked-reader wake-up failed |
| Stream recovery | Codex | 2 | Both reached the 240 s preparation deadline without a terminal completion event |
| JetStream recovery | Eve | 1 | Reached 240 s preparation deadline |
| JetStream recovery | Codex | 2 | Both reached 240 s preparation deadline without a terminal completion event |

The two initial stream attempts used an ambiguous 1.0.0 contract: bare history
ID `0` was not explicitly specified. Both scored 3/6, but those outcomes are
invalid for capability comparison. The contract was clarified, versioned and
rerun. All eight attempts, including these two invalid ones, remain in
[attempts.json](attempts.json) and the corresponding full sanitized reports.

The initial Codex attempt also exposed a process-pipe hang after a terminal
completion event. The worker now exits after persisting terminal evidence, with
real-SDK offline regressions. Later Codex deadlines had **no terminal event** and
remain recorded as budget failures; they are not silently discarded as that
post-completion pipe bug. Preparation timeouts receive `preparation_failed` for
all planned workflows; these are not claims that six protocol assertions ran.

Eve's completed stream attempt reported 349,662 input and 15,884 output tokens.
Its JetStream timeout retained partial telemetry. Codex timeout usage was
unavailable. **Invoice cost remains null.** These telemetry fields cannot support
a reliable price comparison. All preparation and grading cleanup attempts were
confirmed stopped.

The completed Eve candidate is retained in [streams-eve-candidate.json](streams-eve-candidate.json)
for replay without inference. The [final verifier replay](streams-eve-final-replay.json) again passed 5/6 workflows
on both seeds, with the same blocked-reader defect and confirmed cleanup.
Binary hashes, observed versions, source commit requirements and each deliberate
fault's outcomes are in the calibration reports. Machine paths and Sandbox names
were removed from these public evidence copies; source reports remain in the
local run output directories.

Next decision experiment: freeze the harness and task versions, add held-out
workflow families/downstream application flows, run equal independent attempts
across all tasks, then vary model and wall-time budgets. Report fidelity,
reliability, latency and invoiced cost per success together. This pilot's timeout
rate is a reason to sweep budgets, not evidence of a setup's absolute capability.
