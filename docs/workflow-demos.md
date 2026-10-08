# Build and test a replacement service

These examples run separate processes over native network protocols. Open a
starter on Xentropy, prepare its missing dependency, and execute the supplied
workflow checks. They are bounded tutorials, not complete cloud applications or
a claim of full protocol compatibility. Their clients and tests are visible.

| Example | Workflow | Missing dependency | What the checks establish |
| --- | --- | --- | --- |
| [Astronomy checkout](/services?example=astronomy-checkout) | Cart, quote, charge, shipment, order completion | gRPC payment service | Success and failure propagation across service calls |
| [Order fulfillment](/services?example=order-fulfillment) | Publish, consume, commit, acknowledge, recover | Stateful Streams service over RESP2 | Pending-job recovery and application-level deduplication |

## Open an example on Xentropy

1. Choose an example above. It loads instructions, source files, and the launch
   command as a browser draft. The missing dependency is excluded from the files.
2. Review the draft and sign in to the configured platform.
3. Create the workspace, choose an advertised model, and review the credits
   before preparing the missing dependency.
4. Inspect the generated files. The implementation should preserve the supplied
   client and tests.
5. Run the workspace and inspect its execution result, output, and assertions.
   Preparation completion is separate from a passing run.
6. Refine the instructions when behavior differs and test again. Use assertions
   for both successful behavior and failure propagation.

Loading a starter never creates a workspace, prepares code, runs tests, or spends
credits. The browser accepts only the two known example IDs and fetches their
starter data from `/resources/demos/<id>.workspace.json`; there is no user JSON
import flow. Each admitted Prepare or Run consumes its quoted credits, including
failed attempts. Inspect retained files and results on the platform.

The public static site currently has no configured persistent execution backend.
The deployment must supply a [platform endpoint and authentication](/docs/hosting)
before the steps that create or execute a workspace are available. Recorded
reports and the introductory browser simulation remain accessible meanwhile.

## Astronomy checkout

[Open astronomy checkout](/services?example=astronomy-checkout)

This is an authored checkout slice using pinned OpenTelemetry Astronomy Shop
Protocol Buffers interfaces, not the full Astronomy Shop deployment. The starter
includes `upstream/NOTICE.md` identifying the upstream version and reused files.
Payment and shipping are test operations; no money moves or parcels ship.

```text
Cart and catalog → Shipping quote → Payment charge → Shipment → Order completion
```

The starter omits the payment implementation. Its instructions ask the agent to
create `candidate/server.mjs`, and the platform launch command is
`sh run.sh candidate/server.mjs`. The runner installs pinned dependencies, starts
services in the sandbox, invokes native gRPC clients, checks outcomes, and shuts
down its child processes. An assertion failure exits nonzero.

Inspect both happy paths and failures. A payment rejection must prevent shipment
and completed-order state. An earlier quote failure must prevent the payment
call. A transport failure must be reported. The included tests define the exact
supported cases.

## Order fulfillment

[Open order fulfillment](/services?example=order-fulfillment)

This authored fulfillment application uses a bounded subset of the
[Valkey Streams protocol](https://valkey.io/topics/streams-intro/). It runs queue
and worker processes with durable application state inside the workspace.

```text
Publish order → Read consumer-group job → Commit inventory + receipt → Acknowledge
                             ↓ worker stops before acknowledgement
                      Reclaim pending job → Resume or detect prior commit
```

The starter omits the queue simulator and asks the agent to implement
`dependency.mjs`. The platform launch command is `sh run.sh candidate`.
The application prevents duplicate inventory changes by committing its order
receipt and inventory change atomically before acknowledging the message.

Checks cover interruptions around the application commit, pending-job recovery,
and durable state across restarts. A passing tutorial does not establish full
Valkey compatibility or production reliability. Each platform operation runs in
a fresh VM, so its command recreates the required runtime environment.

## Inspect recorded evidence

The runners print machine-readable results and write evidence into the workspace.
Inspect scenario status and resulting application state, not only transport status.
A supplied baseline passing is distinct from a generated candidate passing.
A recorded sandbox run does not establish a permanently deployed backend.

The checkout example includes a
[recorded Eve report](/resources/evidence/workflow-demos/astronomy-checkout/report.json)
and a [viewer trace](/resources/evidence/workflow-demos/astronomy-checkout/viewer.jsonl).
Eve used `zai/glm-5.3-flash`; its generated payment service passed 66 workflow
assertions across 11 scenarios in a fresh Vercel Sandbox. The internal baseline's
71 assertions include five additional upstream-oracle checks excluded from the
starter. Input hashes were checked before and after the hosted run. This is one
observed run, not an aggregate model reliability score.

The Node-only order example has a
[recorded Eve report](/resources/evidence/workflow-demos/order-fulfillment/report.json)
and a [viewer trace](/resources/evidence/workflow-demos/order-fulfillment/viewer.jsonl).
Its generated queue passed all 24 assertions in a fresh sandbox, with supplied
files unchanged before and after execution. An earlier Python attempt could not
start in the Node-only sandbox; that environment mismatch led to the portable
Node revision. These are recorded outcomes from particular attempts.

Operator-enabled Eve traces explain preparation, while application evidence
explains workflow behavior. Open a viewer trace in the
[agent trace viewer](https://shekkizh.com/tools/agent-trace). Private preparation
traces are retained by the operator; uploading a trace publicly is never automatic.

## Apply this to your application

Keep your real client and tests. Upload instructions for one unavailable
dependency, including protocol, state transitions, error conditions, and restart
behavior. Begin with the subset your workflow uses. Add an assertion for each
behavior you rely on, and compare against the original service when available.
Expand the supported surface after the existing cases pass.

## Contributor verification

The repository retains executable baselines under `demos/` for `npm run test:demos`.
These internal fixtures support regression testing and upstream comparisons.
Recorded evidence under `docs/evidence/` remains immutable. Customer examples
open platform drafts; the public site does not package baseline ZIPs or prepared
workspace downloads for execution elsewhere.
