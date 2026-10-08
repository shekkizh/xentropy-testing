# Executed order fulfillment evidence

The full delivered `sh run.sh simulator` and `sh run.sh valkey` scenarios were executed locally on 2026-10-07. Both completed **24 named assertions** using the same unmodified native RESP2 client. Reports preserve the actual timestamps, client SHA-256, process event trace, and limitations. The successful results are 17 retained jobs, 19 worker deliveries after two worker failures, 14 unique fulfilled orders and receipts, 4 deduplicated applications, inventory 68, and pending count 0.

| Artifact | Observed outcome |
| --- | --- |
| `simulator-report.json` | Bounded Node.js TCP Streams simulator: passed 24 assertions. |
| `valkey-report.json` | Actual upstream Valkey 8.0.1 TCP service: passed the same 24 assertions. |
| `mutations-report.json` | Deliberately broken ACK and lost-pending-state candidates: both rejected with process exit code 1. |

Runtime actually used: macOS, Node.js **v26.7.0**. The implementation requires Node.js 24+; this evidence does not claim a Node 24 run. No Docker, external endpoint, service credentials, or cloud resources were used. Each execution ran separate localhost broker and warehouse worker processes, with temporary state directories removed afterward.

Real Valkey source: upstream commit `4fbab5740bfef66918d6c2950dd2b3b4e07815a2` (Valkey 8.0.1). The available compiled binary used for these runs reported:

```text
Valkey server v=8.0.1 sha=00000000:1 malloc=libc bits=64 build=fcf2c38697d30256
binary SHA-256: 65c3779325659e91694f844797f6e992f4310d3ee41e4d0812b8d46808050702
```

The runner configured `--appendonly yes --appendfsync always --save ''` and issued SIGKILL twice, preserving the same state directory between starts. A binary is not bundled. Build your own pinned upstream Valkey or pass an installed binary via `VALKEY_SERVER` to reproduce; report the version you actually used.

The mutation probes copied the exact delivered application and client into separate temporary directories and replaced only the Node.js dependency. Mutation `no-ack` reinserts a pending entry after ACK while returning success; it failed `precommit recovery ACK removes its pending entry`. Mutation `lost-pending` erases the PEL at startup; it failed `broker SIGKILL/restart preserves stream and PEL ownership`. Mutation report paths are the actual temporary paths, not repository locations. These failures show the runner checks queue state rather than accepting the application's final output alone.

The native client was copied byte-for-byte from `benchmarks/service-fidelity/clients/resp.mjs`; local `cmp` succeeded. The simulator supports only the documented command forms. The evidence establishes this workload's behavior, not general Valkey protocol equivalence, replication correctness, or exactly-once broker delivery. Inventory, receipt, and order dedup happen in one application SQLite transaction; effects outside that transaction and producer publication recovery are outside scope.

The final delivered dependency uses Node.js built-in `net` and `node:sqlite`; Python is not a runtime requirement. A separate missing-executable probe also exited 1 with a structured failure report describing spawn ENOENT and cleaned up its temporary state. The hosted candidate first generated for the earlier Python contract was not a protocol failure: the fresh hosted Node runtime lacked Python. That deployment/runtime mismatch prompted this all-Node contract revision.
