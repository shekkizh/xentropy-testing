# Managed workspace service

Use the same instructions, documents, source, binary fixtures, and tests locally
or remotely. The management API creates workspaces and executes native commands;
it does not wrap individual service calls or require input/output schemas.

An operator must deploy the runtime and issue an account credential. See
[deployment](hosting.md). In the UI, open **Connect hosted runtime**, enter its
HTTPS origin and credential, and connect. The credential stays only in page memory.

For an agent:

```sh
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN discover
# Set XENTROPY_SERVICE_TOKEN securely or use the hidden interactive prompt.
python3 xentropy_agent.py --remote --base-url https://RUNTIME_ORIGIN connect
python3 xentropy_agent.py --remote create --name orders --instructions instructions.md --directory ./selected-files
python3 xentropy_agent.py --remote run WORKSPACE_ID
```

Use `prepare WORKSPACE_ID --model APPROVED_MODEL` only when preparation is enabled.
Otherwise upload executable code or prepare locally first. Run needs no model.
Each operation uses a fresh VM, so install dependencies in the reproducible command.

The invite-only free plan currently allows ten admitted operations per month,
two per day, one per minute, and one concurrent operation per account. The operator
also sets shared daily/concurrency limits. Failed and interrupted admitted work
counts. Account status and remaining admissions are at `/v1/subscription`; records
are at `/v1/usage`. Payments and paid subscriptions are not enabled.

Prepare/run require an `Idempotency-Key`. The helper prints one before sending the
request. If the outcome is unknown, reuse the exact key to recover the saved result;
a new key means a new operation. Quotas count operations, not token usage or cost.

See [workspace API and limits](service-workspaces.md) and
[execution boundaries](service-boundary.md).
