# Eve + GLM service-fidelity evaluation — 2026-10-07 UTC

The final adapter completed all **5/5** preparations. **1/5** generated services passed every workflow on both seeds; **26/66** individual workflow checks passed (39.4%). Completion improved after the timeout repair, while protocol fidelity remains limited in this small development run.

This records development evaluation of genuine Eve 0.71.2 using `zai/glm-5.3-flash` through Vercel AI Gateway, followed by a tested remote execution service. The bounded benchmark uses five public service contracts and 33 hidden native-protocol workflows. Each frozen generated artifact is graded in fresh, isolated VMs on seeds `1` and `29`. Grader code and outcome feedback never enter agent preparation.

All preparations use a 240-second deadline, 32,000-session-output-token limit, 600,000-session-input-token limit, at most 80 model steps, and Node.js 24 / 2-vCPU Vercel Sandboxes. Eve enforces its session token threshold between steps, so observed totals can exceed the nominal threshold on the last step.

## Retained attempts

Primary success requires a completed agent preparation and passing protocol assertions. A failed preparation stays failed even if its diagnostic checkpoint works. “Artifact checks” below includes both completed artifacts and failed-preparation checkpoints; unavailable artifacts count as zero in the planned denominator.

| Configuration | Preparations completed | Primary workflow checks | Artifact checks, diagnostic |
| --- | ---: | ---: | ---: |
| [baseline](baseline/summary.json) | 0/5 | 0/66 | 14/66 |
| [low-reasoning](low-reasoning/summary.json) | 0/10 | 0/132 | 46/132 |
| [final](final/summary.json) | 5/5 | 26/66 | 26/66 |

The baseline used provider-default reasoning and one preparation per task. The first iteration requested low reasoning and supplied general guidance to use available local Node tools, write runnable code early, and execute a small real smoke test before building a large test harness. It ran two independent preparations per task. These traces exposed a host-tool deadline defect: a command that left output pipes open could occupy the remaining preparation window despite the SDK timeout argument.

The final iteration keeps the same model and preparation/token limits. A remote supervisor now terminates the shell process group, and an independent 20-second host lifecycle deadline covers connection, execution and output collection. Elapsed connection time is subtracted from the guest deadline using a monotonic clock. The agent receives remaining-time feedback, and new tool calls are withdrawn in the final 45 seconds so it can give a genuine completion message. Task specifications and graders are unchanged.

The [live timeout probe](shell-timeout-probe.json) uses a **7-second test override**, not the production 20-second tool limit. It verified a foreground hang and a parent that exited while a TERM-resistant descendant retained its output pipes: results returned in 4.36 and 6.44 seconds, partial output was retained, no guest processes remained, and the VM stopped. It uses the same TERM/KILL supervisor. The final adapter also has a regression for connection time consuming the host budget.

The final validation has only **one preparation per task**, with two grading seeds per artifact. It is lower-confidence development evidence, not a repeated or controlled model comparison. Seeds are not independent generated solutions. The earlier iteration used more independent attempts; source hashes, scheduling/concurrency, and settings also differ, so these totals do not establish causal improvement or a stable agent ranking. “Low” is the requested Eve configuration, not independent proof that every backend honored an identical reasoning budget.

## Final task results

| Task | Preparation | Primary checks, seeds 1 / 29 | Artifact checks, seeds 1 / 29 |
| --- | --- | --- | --- |
| nats-jetstream | completed | 0/6 / 0/6 | 0/6 / 0/6 |
| nats-routing | completed | 4/5 / 4/5 | 4/5 / 4/5 |
| valkey-expiry-pubsub | completed | 2/6 / 2/6 | 2/6 / 2/6 |
| valkey-streams | completed | 0/9 / 0/9 | 0/9 / 0/9 |
| valkey-transactions | completed | 7/7 / 7/7 | 7/7 / 7/7 |

## Calibration and provenance

The [final calibration](final-calibration.json) passed **66/66** positive checks against pinned Valkey 8.0.1 and NATS 2.10.24, and detected **34/34** exercised mutation controls (13 distinct fault models). All five final reports and this calibration share the same source fingerprint:

```text
f54bcdc5b73049c077978667bddf77dd47ed6e35b4e44ca353c43904642c5fcb
```

The [baseline calibration](baseline-calibration.json) and [low-reasoning calibration](low-reasoning-calibration.json) are retained separately. Baseline subprocess launches straddled trace-export source edits and have two source hashes; those attempts remain development evidence, not a frozen comparison. The low-reasoning suite has one stable fingerprint. The superseded pre-monotonic-timeout calibration was not used for final validation.

[`configuration/`](configuration/) records model, requested reasoning, resource bounds, source hashes, agent instructions and shell/tool implementations for all three phases. Baseline agent configuration was recovered from the source observed before iteration, rather than copied from a runtime directory after its deletion; its provenance says so explicitly. The exact supplied benchmark prompts are also retained in each viewer trace.

## Telemetry and cleanup

| Phase | Reported input tokens | Reported output tokens | Provider-reported USD | Partial-usage preparations |
| --- | ---: | ---: | ---: | ---: |
| baseline | 323,467 | 78,247 | 0.078059 | 3 |
| low-reasoning | 1,497,681 | 140,993 | 0.224892 | 9 |
| final | 1,915,239 | 105,145 | 0.339858 | 0 |

Provider-reported token/cost telemetry can be partial on interrupted requests. These are not reconciled invoices or total execution costs; Sandbox charges are unknown. Cost-per-success claims are unsupported. Latencies include concurrency and service variability; the runs do not isolate model speed.

Across the three benchmark phases, 56 created preparation/grading VMs have recorded cleanup status; 56 were confirmed stopped and 0 were not confirmed stopped. Individual reports retain every cleanup result. The timeout-probe VM and [remote service smoke VMs](remote-service/README.md) are additional separately recorded executions.

## Traces and replay artifacts

Every attempted preparation is retained, including failures. Each phase contains plain reports, candidate bundles when export succeeded, and one `traces.tar.gz` per attempt. Extract an archive into a new directory and import `viewer.jsonl` into a generic JSONL trajectory viewer. `events.jsonl` retains sanitized original Eve events; `otlp/` retains available sanitized local trace segments. The viewer is derived and cannot reconstruct hidden reasoning or unrecorded requests. Interrupted traces can be incomplete.

Each archive includes its manifest, original source manifest and a transformation ledger. File hashes were checked before export and recomputed after stream-aware secret sanitization and removal of local identity paths/sandbox names. Viewer records were regenerated from sanitized source events. Earlier exporters could reset their redaction counter, so historical redaction totals are explicitly unknown; additional export redactions are recorded separately. Candidate content hashes are checked against preparation evidence.

Archive SHA-256 hashes are in each phase’s `summary.json`; [files.json](files.json) indexes the complete retained evidence. This repository is private. No traces or source code were uploaded to a public trajectory host.

The [remote service evidence](remote-service/README.md) demonstrates actual authenticated API preparation and execution on synthetic workflows. These smoke results establish those tested service paths; they do not imply that the model reliably completes the much harder fidelity suite.
