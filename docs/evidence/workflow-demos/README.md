# Recorded workflow demonstrations

These are operator-run demonstrations, not a deployed public execution API or a
held-out benchmark. The fixtures and tests are visible to the model. Each
published success includes the original input hashes, post-run hashes, the actual
prepared workspace, a sanitized viewer trace, and the adapter's conversion
manifest. The complete raw trace archives remain with the operator's run outputs;
this directory publishes the viewer representation and its conversion metadata.

The astronomy run uses Eve with `zai/glm-5.3-flash`. A fresh Vercel Sandbox executed
the generated payment service and the unchanged gRPC workflow tests. The 66
candidate assertions exclude the five upstream-oracle fixtures present only in
the full baseline. Both sandbox operations report confirmed cleanup.

The first order-fulfillment hosted attempt generated a Python candidate but could
not run it because the Node sandbox had no Python interpreter. It is an execution
environment failure, not a measured protocol-fidelity result. That trace and
failed workspace are retained in the operator's archive. The tutorial was revised
to target Node's built-in SQLite support for portable hosted execution.

Do not infer a population success rate, general protocol compatibility, real
payments or shipment delivery, or production reliability from these examples.

The corrected Node-only order run passed all 24 assertions in a fresh Vercel
Sandbox. Both operations confirmed cleanup, and original input bytes match the
exported run workspace. The same authored workload separately passed against
real Valkey 8.0.1; its calibration evidence lives under
`demos/order-fulfillment/evidence/`. No Python attempt is counted as a pass.
