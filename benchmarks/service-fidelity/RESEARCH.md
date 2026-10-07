# Benchmark selection and limits

Research checked against primary sources on 2026-10-06. These choices concern service-simulator construction: an agent receives a behavioral contract and builds a replacement service. Success requires a native client to observe correct state transitions across a workflow.

The current service-fidelity suite contains **original tasks informed by pinned upstream regression suites**, with independently written protocol clients and workflows. It is not an import of an established dataset and is not yet a set of full-repository downstream application workflows. Its real upstream services serve as executable reference oracles. Passing these bounded subsets does not establish compatibility with an entire service or with arbitrary large applications.

## Current protocol and evidence boundary

Protocol 2.0.0 retains five task families and contains 33 composed workflows with
13 distinct fault models exercised through 17 task/control combinations. Valkey tasks are version 1.2.0 (7 transaction, 9 stream,
6 expiry/pub-sub workflows); NATS tasks remain 1.0.1 (5 routing, 6 JetStream).
Exact RESP2 checking now preserves null-array versus null-bulk distinctions and
simple versus bulk strings. Added checks cover transaction lifecycle, elapsed
stream idle/reset, positive claim thresholds, history COUNT, capped recovery scans,
numeric ranges, duplicate binary fields, and subscription disconnect/QUIT cleanup.
Pinned Valkey calibration exposed an older public null-frame mistake for deleted
pending-history payloads; previous task-version results retain their attribution.
Mutation coverage demonstrates rejection of specified faults and does not prove
exhaustive behavioral coverage.

The current controlled workflow is `calibrate` → `plan` → `experiment` → `compare`.
The plan fixes one-shot, edit-only and agent arms using the same requested native
model, reasoning effort, public prompt/files, service tier, deadlines and cumulative
output/model-call ceilings. Their tools differ by design: no tools, file tools,
and file tools plus isolated execution respectively. Paired results therefore
address the value of those capabilities on these bounded contracts. The separate
native Codex/Eve adapters retain unequal setup defaults and are development tracks.
See [the runnable protocol](README.md) for exact commands and evidence fields.

A decision plan requires completed positive and triggered/detected mutation
calibration matching current task/harness hashes and grading seeds, at least three
independent preparations per task/arm, and at least two seeds. A pilot plan can be
smaller and is explicitly ineligible for a decision. Neither designation proves
sufficient statistical power, unseen-behavior coverage or superiority outside the
selected contracts. Seeds are repeated tests of the same frozen candidate; only
new preparations provide independent attempts. Failed budget-limited preparations
stay in the primary denominator even when a retained checkpoint passes diagnostic
grading. Unknown invoice costs remain null.

The retained 2026-10-06 model attempts are historical development pilots, with
changed contracts, unequal attempt counts, unnormalized native-adapter budgets
and incomplete model provenance. They cannot establish a model/setup winner or
cost advantage and cannot be combined with current-version controlled results.
Verifier calibration alone supports no model or setup winner claim. Any controlled
pilot retained with this update is separate development evidence and remains
ineligible for a decision; see [current evidence](evidence/2026-10-07-rigor/README.md).

## Existing resources

| Resource | What it evaluates | Role here and reuse constraints |
| --- | --- | --- |
| [Harbor](https://docs.harborframework.com/tasks/overview) | Framework-independent task bundles containing instructions, environment, verifier and optional oracle solution. | A suitable future interchange format. Its [Apache-2.0 license](https://raw.githubusercontent.com/harbor-framework/harbor/main/LICENSE) covers the framework; imported task dependencies still need their own attribution. The current runner is not a Harbor integration. |
| [Terminal-Bench 4.0.0](https://github.com/harbor-framework/terminal-bench/releases/tag/v4.0.0) | Difficult terminal work across many domains. Official release dated August 26, 2026. | Use a pinned calibration subset for shell/tool competence, reported separately from simulator fidelity. Exact dataset selector: `terminal-bench/terminal-bench@4.0.0`. The repository has an [Apache-2.0 license](https://raw.githubusercontent.com/harbor-framework/terminal-bench/main/LICENSE); inspect bundled task assets before redistribution. |
| [SWE-bench Pro V2](https://huggingface.co/datasets/ScaleAI/SWE-bench_Pro) | Repository issue/patch tasks; V2 `v2.0.0` dated September 22, 2026 has 642 tasks and a separate HARD-51 subset. | Useful complementary evidence for codebase comprehension and repair. The original 731-task V1 is a different release. Tooling is MIT; task statements, patches and tests retain their respective upstream repository licenses. Pin dataset revision and image digest. |
| [τ-bench](https://github.com/sierra-research/tau2-bench) | Agents performing policy-bound workflows inside provided tool environments. The repository now calls the release τ³-bench. | Borrow stateful workflow and reliability ideas. This evaluates use of supplied environments, not construction of faithful service substitutes. [Version 1.0.1](https://raw.githubusercontent.com/sierra-research/tau2-bench/main/CHANGELOG.md), July 15, 2026, changed banking-knowledge grading; scores across that boundary are not interchangeable. The repository is [MIT licensed](https://raw.githubusercontent.com/sierra-research/tau2-bench/main/LICENSE). |
| [AppWorld](https://github.com/StonyBrookNLP/appworld#-license) | Interactive work across nine simulated apps and 457 APIs, evaluated using task outcomes and database state. | Promising later source of cross-service workflows. Public framework is Apache-2.0; protected API/task/app material adds an encrypted-public-redistribution requirement, including derivatives. Do not copy unpacked protected artifacts into this public benchmark. |
| [ToolSandbox](https://github.com/apple-aiml-research/ToolSandbox/blob/main/README.md) | Stateful tool use with intermediate and final milestones and dependencies between actions. | A useful design reference. Its [custom Apple license](https://raw.githubusercontent.com/apple/ToolSandbox/main/LICENSE) and separate component notices must be retained as applicable; do not label it MIT or Apache. It is not a direct simulator-building benchmark. |

License descriptions above identify source terms, not a blanket clearance for every bundled file. The current suite's task attribution files identify each pinned service source and its license; upstream implementations are acquired separately rather than copied into public task packets.

## Recommended layers

1. **Protocol and state fidelity (current bounded suite).** Native-wire, multi-step scenarios against real services: transactions, retries, filtering, ownership, retention and recovery. Validate that the oracle passes and deliberately faulty implementations fail. Keep these scores separate from agent-building results.
2. **Downstream application workflows (next dataset expansion).** Pin a large OSS application and its service clients. Run an existing application integration flow first with the real dependency, then unchanged against the agent-built replacement. Candidate inputs include the supported contract and allowed application context; final verification controls its own fixtures. Select examples from multiple repositories and languages, and record exact source/test identifiers and licenses. This is the missing bridge from service subsets to representative application testing.
3. **General engineering calibration.** A small pinned SWE-bench Pro / Terminal-Bench selection helps explain whether failures arise from general repository work, tool use or simulator semantics. Report a separate track rather than mixing unrelated scores into a single percentage.

## Evaluation protocol

- Freeze a plan before inference. Hold model, reasoning, prompt/files, service tier and budget ceilings constant across capability arms, then compare model choices under separately frozen plans. Record model/version, reasoning setting, prompt, tools, image, seed and budgets. Count failed attempts, repairs and infrastructure costs.
- Keep development and decision sets separate by workflow family or repository. Changing IDs or payload seeds helps expose hardcoded responses, but is not a substitute for holding out entire behaviors. Public task sources may have appeared in training data; avoid claims of zero contamination.
- Store hidden tests outside the candidate's filesystem and credentials. Grade a frozen artifact using a trusted external verifier. Harbor itself defaults to a shared verifier environment, so a future Harbor adapter must explicitly select its [separate verifier mode](https://docs.harborframework.com/tasks/separate-verifier). Merely uploading tests late is insufficient isolation.
- Use repeated paired preparations on identical task versions and seeds. Report completed preparations, strict all-workflow/all-seed candidate success, descriptive paired differences, failure type and raw attempts. Add an appropriate uncertainty analysis before making a consequential choice; the current comparator does not manufacture confidence intervals from the small task set. Treat extra seeds within one workflow as correlated observations, not independent new tasks.
- Measure actual model charges, cached/output/reasoning usage where available, sandbox runtime, verification and retries. Report total cost per successful task and latency alongside fidelity. Input-token reduction alone cannot establish savings.
- Choose a setup only after the decision set is locked and independently validated. A small pilot can reveal clear defects but cannot establish broad parity or a stable winner.
