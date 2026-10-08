# Managed workspace service

Upload instructions, documents, source, binary fixtures, and tests to Xentropy. The management API creates workspaces and executes native commands;
it does not wrap individual service calls or require input/output schemas.
Start with one unavailable dependency and its existing consumer. Prepare the
missing implementation, run the native tests, then check the same tests against
the real service when available.

The browser uses a single deployment-configured platform endpoint. The account
card above the editor offers **Create account** and **Sign in**. After Clerk
authentication, workspaces load automatically and the account menu manages your
profile and sign-out. Account status and execution availability are shown
separately. If workspace loading fails, retry from the account card.
The browser obtains a current session token for each management request using Clerk's SDK renewal and never saves it in a draft.
Deployments without Clerk can use an operator-issued account credential.

An operator must deploy the persistent execution service and configure the
website's endpoint and matching authentication. See [deployment](hosting.md):
no backend origin is currently configured for the static production site. Until
then, execution is unavailable. The browser has no runtime selector or local
fallback. Once connected, the workspace shows your credits and reset time.

For an agent:

```sh
python3 xentropy_agent.py --base-url https://PLATFORM_ORIGIN discover
# Supply a fresh Clerk session JWT securely, or use the hidden interactive prompt.
python3 xentropy_agent.py --base-url https://PLATFORM_ORIGIN connect
python3 xentropy_agent.py create --name orders --instructions instructions.md --directory ./selected-files
python3 xentropy_agent.py run WORKSPACE_ID
```

Set `XENTROPY_SERVICE_URL`, pass `--base-url`, or use a saved connection; there is
no implicit endpoint. `connect` verifies the account and saves the origin and token in an owner-only
file. Clerk session JWTs are short-lived. Obtain a fresh token through the signed-in
application's Clerk session, then set `XENTROPY_SERVICE_TOKEN` securely and run
`connect` again for the same account when it expires. The helper has no browser
login or automatic token refresh; it does not accept a Clerk secret API key as a
user credential. Use a separate `--config` for another account or an older
operator-key connection. See [Clerk session tokens](https://clerk.com/docs/guides/sessions/session-tokens).
Never paste tokens into chat, source files, command arguments, or shared logs.

Use `prepare WORKSPACE_ID --model APPROVED_MODEL` only when preparation is enabled.
Otherwise upload executable code and run it on the platform. Run needs no model.
Each operation uses a fresh VM, so install dependencies in the reproducible command.

## Free subscription and credits

**$0/month, including $5 in simulation credits each month.** Signed-in users have
an active free subscription. No card is required, no automatic overage applies,
and unused credits do not roll over. The balance resets at the start of each UTC
calendar month. When the balance cannot cover the next operation, execution
pauses until the reset. Paid subscriptions and checkout are not available.

Prepare has a fixed Xentropy operation credit price for each approved model. Run
has a fixed credit price and uses no model. The operator must configure these
prices before execution; there is no inferred or default provider tariff.
`GET /v1/plans` publishes the configured prices. These are Xentropy simulation
credits, not cash or a pass-through invoice for provider tokens or compute.

| API | Credit information |
| --- | --- |
| `GET /v1/plans` | Free plan and `pricing: {kind: "fixed-workspace-operation-credit", unit: "micro-USD", prepareRates, runRate}` |
| `GET /v1/subscription` | Active subscription and `credits: {unit: "micro-USD", includedMicroUsd, usedMicroUsd, remainingMicroUsd, resetsAt, rollover: false}` |
| `GET /v1/usage` | Execution records with `charge: {amountMicroUsd, rateVersion, period}` |
| Prepare/Run result | Original operation evidence and the same `charge` record |

One dollar is 1,000,000 micro-USD; the free month's included balance is 5,000,000.
Each preparation rate names `model`, `amountMicroUsd`, and `rateVersion`;
`runRate` names its amount and version, or is `null` when unconfigured.
The credit charge is atomically reserved before a worker starts. Every admitted
attempt consumes that price, including failed and indeterminate operations.
Invalid or unauthenticated requests, unconfigured prices, insufficient credits,
and unavailable worker capacity consume no credits. A matching retained replay
returns the original result without another charge.

Clients can include `creditRateVersion` in Prepare or Run, using the operation's
64-character lowercase hexadecimal `rateVersion` from plans or capabilities.
A changed price returns 409 `credit_price_changed` before admission or charging.
The browser refreshes prices and balance before a fresh operation and displays
the returned charge. A retained replay keeps its original price and charge.

Prepare/run require an `Idempotency-Key`. The helper prints one before sending the
request. If the outcome is unknown, reuse the exact key to recover the saved result;
a new key means a new operation. A later price change does not reprice a retained
operation. Charges stay assigned to their admission month, including completion
or recovery after the month changes.

Credit exhaustion returns 402 `credits_exhausted`; a missing operation price
returns 503 `credit_rate_not_configured`. Shared worker capacity returns 503
`service_busy`. The service has no per-account operation count, daily, or minute
quota. Execution still has the file, deadline, and worker constraints described
in [the workspace guide](service-workspaces.md).

## Operator prices and recovery

Configure `XENTROPY_SERVICE_MODEL_CREDIT_RATES` as a JSON object mapping approved
preparation model IDs to positive integer micro-USD prices. Configure
`XENTROPY_SERVICE_RUN_CREDIT_MICRO_USD` as a positive integer Run price. For example,
`{"APPROVED_MODEL":100000}` and a Run value of `10000` would set **illustrative
operator-defined Xentropy credit prices** of $0.10 for Prepare and $0.01 for Run.
These examples are not launched prices, supplier costs, or recommended tariffs.
Publish the actual configured rates through the runtime before admitting work.

The version 3 ledger migrates version 2 native workspace records. A calendar month
with legacy admitted operations conservatively uses the entire included balance
because the historic prices are unknown. Retained legacy replays still add no
charge; the next UTC month resets normally. Older component-ledger formats remain
unsupported. Preserve the ledger and confirm a crashed process has stopped before
removing its lock. Interrupted work is indeterminate and is never silently rerun.

A $5 credit entitlement does not establish a $5 supplier spending ceiling. Trusted
preparation can make operator-funded model requests; retain provider spend controls
and keep preparation disabled for untrusted tenants until an enforcing relay is
available. See [execution boundaries](service-boundary.md).

See [workspace API and limits](service-workspaces.md),
[execution boundaries](service-boundary.md), and the
[focused roadmap](managed-wedge-roadmap.md). The own-platform supplied-code workload has passed through this API in a real
Vercel Sandbox, with confirmed cleanup and replay accounting; see the roadmap's
retained evidence. Public deployment and missing-dependency fidelity remain
separate checks.
