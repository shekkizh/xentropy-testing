# Remote service smoke evidence

These two real smoke runs used eve 0.71.2 with AI Gateway model zai/glm-5.3-flash before the generic-instruction and low-reasoning iteration. Their authored configuration had no reasoning-effort override and must not be described as low-effort runs. The reports record native workspace preparation and execution, and authenticated service API preparation/execution with unchanged client behavior. They do not establish general service fidelity or benchmark superiority.

- [Hosted workspace report](hosted-workspace/report.json) and [measured preparation result](hosted-workspace/result.json).
- [Authenticated service API report](service-api/report.json) and [measured preparation result](service-api/result.json).
- [Index and measured facts](index.json); [archive file hashes](manifest.json).

Each run has viewer.jsonl for local upload into shekkizh.com's Agent Trace viewer, traces.tar.gz containing sanitized original event records and OTLP segments, trace-manifest.json, and viewer-validation.json. The archive preserves its original source hash manifest and a transformation ledger. Streams are retained without truncation; secret replacements and local identity removals are recorded as transformations. Original source files remain unchanged. Earlier redaction counts were reset by the old exporter; only additional replacements in this export are known.

Internal headless viewer checks confirmed assistant text, tool calls/results and available reasoning for both original real traces with no browser errors. Disable the viewer's System toggle for a concise demonstration; lifecycle and incremental tool-input metadata remain available in the records. No preview tabs were opened.

Only reports, measured results, sanitized trace records and hash metadata are included. Environment files, account ledgers, operator credentials, and session tokens are excluded. Exact configured operator secrets were scanned privately without printing values. This archive is in the private repository and has not been approved for public trace hosting.

## Low reasoning configuration before the timeout repair

[API report before the timeout repair](service-api-final/report.json) and [measured preparation result](service-api-final/result.json) record the repeated authenticated prepare → separate native Run → replay smoke with the generic service-preparation guidance and an authored low reasoning option, before the later shell timeout repair. The label for this configuration is `low-reasoning-pre-timeout-repair`; the directory name `service-api-final` is retained for stable artifact references. The unchanged binary client passed, with exactly two admitted operations; replay did not create another execution. The preparation reported 4,007 input tokens, 420 output tokens, two shell calls, and $0.00081105 in provider cost telemetry. Hidden reasoning is not reconstructed; this viewer contains no emitted reasoning blocks.

This result is retained separately from both original preiteration smoke tests. Its source event records and OTLP spans are in [traces.tar.gz](service-api-final/traces.tar.gz), including the recorded generic system instructions. [viewer.jsonl](service-api-final/viewer.jsonl) is ready for local upload to Agent Trace. Its headless viewer check verified one assistant message and four tool bubbles (two calls and two results), with no browser errors. The corrected source exporter retained its redaction count; its transformation ledger records additional archive sanitization separately.

The `reasoningEffort: low` annotation inside the third trace archive describes the authored configuration. OTLP records the model and exact generic system instructions; it does not record the outbound reasoning option or establish that the provider honored it. The archive bytes and their original hashes are preserved. This smoke predates the bounded-shell and finalization-reserve repair; separate live timeout probes and the later patched benchmark validate that repair.

## Shell timeout repair regression

[Live no-model regression report](../shell-timeout-probe.json) records a foreground hanging command and a shell that exits while a TERM-resistant child retains output pipes. Both returned `command_timeout`, retained partial stdout, and left no running candidate processes; the Sandbox stopped. This is a real execution regression probe without a model call. The probe used a seven-second command-budget override; production allows twenty seconds and reserves the final forty-five seconds for a truthful response. It validates command bounding and cleanup separately from the earlier API smoke, which predates this repair.
