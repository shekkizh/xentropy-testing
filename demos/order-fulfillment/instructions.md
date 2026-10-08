# Rebuild the missing order queue

The warehouse application is complete. Its durable Streams dependency is missing. Implement `dependency.mjs` using Node.js 24+ standard libraries (including built-in `node:sqlite`). Leave `scenario.mjs`, `worker.mjs`, and `lib/resp.mjs` unchanged. Run `sh run.sh candidate` to evaluate your implementation. The runner launches the service with:

```sh
node dependency.mjs --host 127.0.0.1 --port PORT --state-dir DIRECTORY
```

Serve actual RESP2 commands on that TCP address, with independent concurrent connections. Persist state inside `--state-dir`. The runner kills the service with SIGKILL and reopens the same directory. Every successful mutation and delivered job must already be durable before the response is sent. No Docker, cloud credentials, HTTP shortcut, or application modifications are required. Node.js 24+ is available in the intended runtime.

Implement this bounded native Valkey Streams contract:

| Command | Required behavior |
| --- | --- |
| `PING` | RESP simple `PONG`. |
| `XADD key * field value [field value...]` | Preserve ordered fields, return a unique increasing stream ID as a RESP bulk string, retain the entry durably. |
| `XGROUP CREATE key group 0 MKSTREAM` | Create stream if needed, start delivery from the beginning, simple `OK`. Repeat creation returns RESP error starting `BUSYGROUP`. |
| `XREADGROUP GROUP group consumer COUNT 1 STREAMS key >` | Deliver the next undispatched entry and add it to the group's pending entry list with owner, delivery time, count 1. Return `[[key, [[id, [field, value, ...]]]]]`; empty is RESP null array `*-1\r\n`. Advance the group cursor durably. |
| `XPENDING key group - + 100` | Return ordered pending rows `[id, consumer, idleMilliseconds, deliveryCount]`. IDs/owners are bulk strings; idle/count are integers. Empty is an empty array. |
| `XCLAIM key group consumer minIdle id [id...]` | Return `[id, [field, value, ...]]` entries eligible at the elapsed idle threshold; transfer owner, reset idle clock, increment delivery count durably. Ineligible/nonpending IDs produce no entry. |
| `XACK key group id [id...]` | Remove matching pending entries durably, return number actually removed as an integer. Repeated ACK returns 0. Retain stream entries. |
| `XLEN key` | Integer retained entry count. |

Group state is per key/group. Report missing groups as RESP errors beginning `NOGROUP`. Unknown commands or invalid shapes return errors. Parse byte lengths and arbitrary TCP segmentation correctly; preserve pipelined response order. Do not put JSON or HTTP wrappers around RESP. Return the documented nested array wire types.

Use real state transitions, not canned responses for known IDs. Concurrent workers must never receive the same *new* entry from the same cursor. Redelivery remains possible; the warehouse application explicitly handles it. You must preserve entries, group cursor, pending ownership and delivery count, and completed acknowledgments after dependency SIGKILL. Use atomic storage transactions or another durable implementation; synchronous durability is required for this workload.

The application deliberately fails before its database transaction and after committing inventory+receipt+order but before XACK. The test must see an unprocessed job recover in the first case and a deduplicated redelivery in the second. Additional messages repeat existing order IDs. A unique application receipt and stock debit share one transaction, so exactly-once **application effects inside that transaction** are the invariant. Do not claim exactly-once delivery from the broker.

Pass the entire runner. `DEMO_REPORT=/absolute/path/report.json sh run.sh candidate` also saves machine-readable results. The bundled full download includes `reference.mjs` as a runnable, bounded simulator; the starter workspace excludes it. Candidate construction must not import or invoke the excluded simulator or bypass the native client. This is a tutorial workload and is not a claim of complete Valkey compatibility: blocking reads, trim, expiry, replication, clustering, AUTH, TLS, external payment/shipping effects, and producer crash between order creation and publication are outside scope.
