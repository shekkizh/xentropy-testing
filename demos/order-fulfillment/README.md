# Durable order fulfillment over native Streams

A warehouse receives orders on a Valkey-compatible Streams queue. Two independent workers debit stock and issue one receipt per order. The demo uses real local TCP connections and separate service and worker processes; it injects SIGKILL at specific application boundaries and restarts the service's durable state.

[Open this example in Xentropy](/services?example=order-fulfillment), review the starter draft, then create, prepare, and run it on the configured platform. Loading the example does not start an operation or spend credits. Preparation and execution require platform access and sufficient credits. Xentropy builds the missing queue service as `dependency.mjs` from [instructions.md](instructions.md).

## Contributor fixture checks

The following commands maintain this repository's executable fixtures. They require Node.js 24+ (built-in `node:sqlite`), with no npm installation, Docker, or credentials.

```sh
sh run.sh                     # Bundled bounded Node.js Streams simulator
sh run.sh candidate           # Your dependency.mjs implementation
VALKEY_SERVER=/path/to/valkey-server sh run.sh valkey  # Actual Valkey
DEMO_REPORT=/tmp/order-report.json sh run.sh
```

The runner prints JSON with each executed assertion, process event trace, summary, native-client hash, and limitations. It starts on a dynamically selected localhost port, creates fresh temporary durable directories, and cleans them and child processes after completion. A service outside the runner is never contacted. `VALKEY_SERVER` selects a local binary; reference mode configures AOF with `appendfsync always` and disables periodic snapshots. The platform starter retains the exact application/client files.

The repository includes `reference.mjs`, a **bounded simulator**, for internal comparison. The platform starter excludes that implementation and its evidence files.

The workload exercises:

1. An unacknowledged delivery appears in XPENDING. Claiming before its idle threshold fails; an eligible claim transfers ownership and increases the delivery count.
2. A worker dies before committing an order. Recovery claims the job, creates its receipt, and debits stock once.
3. A worker dies after its transaction commits and before XACK. The service then dies and restarts. The recovered worker finds the durable receipt and acknowledges without a second debit.
4. Two workers drain twelve more orders plus three duplicate messages. Seventeen queue entries produce fourteen receipts; stock falls from 100 to 68.
5. A second service restart preserves acknowledgments and the consumer cursor. Pending stays empty and completed jobs are not replayed.

Deduplication uses the durable order ID, with receipt creation, inventory debit, and order fulfillment in one SQLite transaction. An external payment or shipment would require a separate durable idempotency boundary. The producer's order insert and XADD are not an atomic outbox; producer crashes between those operations are outside this exercise. The broker makes no exactly-once promise.

`reference.mjs` implements only the command forms used here, with built-in SQLite WAL + FULL synchronous transactions. This simulator's passing workload is not proof of full Valkey equivalence. The same byte-for-byte native client and workload were also executed against upstream Valkey 8.0.1; see [evidence](evidence/README.md) for the exact runtime and pinned reports.

The native client `lib/resp.mjs` is copied unchanged from this repository's `benchmarks/service-fidelity/clients/resp.mjs`. It handles RESP2 nested arrays, integer replies, distinct null sentinels, byte length framing, and partial frames. This demo does not import application or benchmark files outside its directory.
