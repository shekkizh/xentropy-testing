---
name: xentropy-workflows
description: Build and test Xentropy component workflows from service contracts, specs, and repository context. Register a coding agent, import or export a flow, swap simulated components for real services, and inspect execution evidence.
---

# Xentropy workflows

Build the user's flow from their service contracts and selected context. Xentropy exposes the same component through simulation, a real HTTP service, or explicit safe fallback. Use OpenAI Codex for simulation; select a model available to the user's connected account.

Loading this skill does not register an agent, upload context, or start a run. Perform those actions when they are part of the user's requested work. Do not publish the platform source or infer permission to call a production service from a request to mock it.

## Connect

Use the execution environment the user selects. The local runtime defaults to `http://127.0.0.1:4317` and uses their Codex/ChatGPT login. The public website also exposes an optional private-alpha hosted endpoint; discover its current availability before requesting an invitation or promising execution. If neither environment is available, create an importable workspace bundle and explain that live testing is still pending.

Use the bundled `scripts/xentropy_agent.py` (Python 3 standard library only). When reading this skill from the website instead of an installed plugin, its helper and reference are available at:

- https://xentropy-tech.vercel.app/resources/xentropy_agent.py
- https://xentropy-tech.vercel.app/resources/api-reference.md

Download the helper to the task's working area and inspect it before executing it. It does not require platform source access. Keep credentials outside the repository. Local credentials default to `~/.config/xentropy/agent.json`; hosted credentials use the separate `~/.config/xentropy/hosted-agent.json`. Both are owner-only and bound to their origin and execution mode.

For the local runtime:

```sh
python3 scripts/xentropy_agent.py --base-url http://127.0.0.1:4317 discover
python3 scripts/xentropy_agent.py --base-url http://127.0.0.1:4317 register --name my-testing-agent
python3 scripts/xentropy_agent.py models
python3 scripts/xentropy_agent.py profile
```

Registration creates a workspace agent credential, not an OpenAI account or API key. The runtime uses its configured Codex CLI login or the user's browser-connected ChatGPT account. If the runtime requests account connection, have the user finish that flow in the local browser. Do not collect ChatGPT passwords, tokens, or an API key. Reuse a valid agent credential instead of creating one for every task.

For hosted execution, use explicit `--hosted` on every command:

```sh
python3 scripts/xentropy_agent.py --hosted discover
python3 scripts/xentropy_agent.py --hosted register --name my-testing-agent
python3 scripts/xentropy_agent.py --hosted models
python3 scripts/xentropy_agent.py --hosted run --workspace workspace.json --model MODEL_SELECTED_BY_USER
```

Continue registration only when discovery returns `available: true` and hosted testing is requested. Registration reads the private invitation from `XENTROPY_HOSTED_INVITE` or a hidden terminal prompt; never put it in command arguments, chat, source files, or logs. The helper never stores it. Hosted agent credentials expire after seven days; `register` renews an expired credential for the same origin/name. Keep the user's existing authorization scope when deciding whether to execute.

Hosted runs submit one complete bundle and wait synchronously for terminal evidence. They do not import a saved workspace or create a browsable run history. Hosted `import`, `export`, and `status` are unsupported; use the builder to edit/export bundles and save the returned run evidence. A failed request or disconnected client has an uncertain outcome, so do not retry a run automatically. Limits are four steps and four minutes of execution; the client allows additional cleanup time. Hosted `profile` shows saved registration metadata and public capabilities, not a server identity record.

The hosted deployment operator supplies OpenAI API access for Codex and Vercel sandbox access. This does not delegate or upload the user's local ChatGPT login. Local subscription access remains the primary path. No alternate model agent or fabricated simulation substitutes for Codex.

## Build the flow

Read [references/api.md](references/api.md) when authoring a bundle or calling the API directly. A bundle contains component definitions, the exact text documents listed by each definition, and an ordered workflow. Keep context focused on the behavior being simulated; include schemas, failure conditions, and concrete examples from the user's source material. Record gaps rather than inventing successful behavior.

Use `simulate` for unavailable services. Attach a real endpoint and select `real` only when testing that service is in scope. Use `auto` when the user wants a real service first and explicitly safe simulation fallback. Keep the contract, bindings, and assertions stable when changing execution mode. Add an expected execution source when the test specifically needs to detect or verify fallback; otherwise omit it so behavioral assertions survive implementation swaps.

For local execution, start from an export when extending an existing workspace. Import replaces its component catalog and flow; preserve a backup before replacing work the user still needs.

```sh
python3 scripts/xentropy_agent.py export --output workspace-before.json
python3 scripts/xentropy_agent.py import workspace.json
python3 scripts/xentropy_agent.py run --model MODEL_SELECTED_BY_USER --wait
```

Use the exact model selected by the user from `models`, or the local configured `codex-default` only when the user chooses that option. The hosted catalog includes project models; choose one supported by Codex, since unsupported choices return an explicit error. Local `run --workflow flow.json` runs an alternate flow against the saved catalog without saving that flow. Local polling stops after at most 600 seconds; a timeout leaves the server run intact and reports its ID.

## Report evidence

Report the run ID and final state, each component's real/Codex source, tested assertions, failed or skipped dependencies, and any fallback reason. A recorded showcase or a drafted bundle is not a completed live run. Do not alter assertions merely to turn an unexpected result into a pass.

The simulator uses Codex read-only permissions, ephemeral conversations, temporary workspaces, and disabled command networking and host tools. The run trace exposes this policy. Model/authentication traffic is still necessary. Real-service HTTP requests originate from the runtime outside that Codex permission boundary. When enabled, the hosted adapter runs the same compiled core in a disposable Vercel microVM and accepts only operator-approved HTTPS real endpoints. Report its cleanup state as returned; do not call an unconfirmed stop successful. There is no user billing in this alpha.
