# Run real workflows with replacement services

These examples use separate processes and native network protocols. You can run
the supplied implementation first, then ask Xentropy to prepare a replacement and
execute the same workflow checks. They are bounded examples, not complete cloud
applications or a claim of full protocol compatibility.

Choose one:

| Example | Workflow | Missing dependency | What the checks establish |
| --- | --- | --- | --- |
| [Astronomy checkout](#astronomy-checkout) | Cart, quote, charge, shipment, order completion | gRPC payment service | Correct success and failure propagation across service calls |
| [Order fulfillment](#order-fulfillment) | Publish, consume, commit, acknowledge, recover | Stateful Streams service over RESP2 | Pending-job recovery and application-level deduplication |

The example ZIP contains a supplied runnable implementation. The preparation
workspace JSON omits that implementation so the agent must create it. Tests and
clients remain included: this is a transparent tutorial, not a held-out benchmark.

## What you need

Install Node.js 24, npm, and a POSIX shell (macOS, Linux, or WSL).
Astronomy checkout downloads pinned npm dependencies. Order fulfillment uses
standard libraries. No cloud account is required to run the supplied examples.

For local Xentropy preparation, install the repository dependencies, sign in to
Codex, and start the platform:

```sh
npm ci
npx codex login
npm start
```

Open `http://127.0.0.1:4317/services`. Local preparation uses your Codex login.
Hosted preparation can use Eve and `zai/glm-5.3-flash` through the operator's AI
Gateway configuration. That model choice belongs to the runtime, not these files.

## Astronomy checkout

[Download the complete example](/resources/demos/astronomy-checkout.zip) ·
[Download the preparation workspace](/resources/demos/astronomy-checkout.workspace.json)

This is an authored checkout slice using pinned OpenTelemetry Astronomy Shop
Protocol Buffers interfaces. It is not the full Astronomy Shop deployment. Read
`upstream/NOTICE.md` in the download for the upstream version and reused files.
Payment and shipping represent test operations; no money moves or parcels ship.

The workflow is:

```text
Cart and catalog → Shipping quote → Payment charge → Shipment → Order completion
```

Extract the ZIP, enter its directory and run:

```sh
sh run.sh
```

The runner starts the services on loopback, invokes the native gRPC clients,
checks workflow outcomes, and shuts down its child processes. A passing process
exits zero; an assertion failure exits nonzero. Read the emitted evidence for the
actual scenarios and counts; the browser gallery does not execute this code.

To prepare your own payment replacement, follow the included `instructions.md`.
Use the preparation workspace, which excludes the supplied payment implementation.
The launch command is:

```sh
sh run.sh candidate/server.mjs
```

Inspect both the happy path and failures. A payment rejection must prevent
shipment and completed-order state. An earlier quote failure must prevent the
payment call. A transport failure must be reported, rather than becoming a
successful response. Inspect the included tests for the precise supported cases.

## Order fulfillment

[Download the complete example](/resources/demos/order-fulfillment.zip) ·
[Download the preparation workspace](/resources/demos/order-fulfillment.workspace.json)

This example is an authored fulfillment application using a bounded subset of the
[Valkey Streams protocol](https://valkey.io/topics/streams-intro/). It has separate
queue and worker processes and durable local application state.

```text
Publish order → Read consumer-group job → Commit inventory + receipt → Acknowledge
                             ↓ worker stops before acknowledgement
                      Reclaim pending job → Resume or detect prior commit
```

Extract the ZIP, enter its directory and run:

```sh
sh run.sh
```

The supplied queue simulator implements only the commands needed by this
workflow. Its scope is documented in the download. The application—not the
queue—prevents duplicate inventory changes by committing its order receipt and
inventory change atomically before acknowledging the message.

The preparation workspace omits the queue simulator. Ask Xentropy to implement
`dependency.mjs` using `instructions.md`, then run:

```sh
sh run.sh candidate
```

The checks cover interruptions around the application commit, pending-job recovery,
and durable state across restarts. Read the README for comparing the same client
with an actual Valkey server. A demo passing does not establish complete Valkey
compatibility or production reliability.

## Prepare and run in Xentropy

### Local workspace

1. Download the preparation workspace JSON, then unpack it into a fresh folder:

   ```sh
   node scripts/unpack-demo.mjs /absolute/path/to/example.workspace.json /absolute/path/to/new-folder
   ```

   Run this command from the Xentropy repository. The destination must not exist;
   the unpacker validates the paths before writing any files.
2. In the local platform, enter that folder as **Working directory**. Copy the
   contents of `instructions.md` into **Instructions** and give the workspace a name.
3. Under **Use an existing launch command**, enter the command from the downloaded
   JSON, one argument per line. The commands are also shown above.
4. Create the workspace and select **Prepare with Codex**. Review what the agent
   wrote. It should implement the missing dependency and keep the client and
   checks unchanged.
5. Select **Run workspace**. Preparation completion is not a test pass: inspect
   the separate run result, process output, and evidence file.
6. Introduce a deliberate regression in the generated dependency, then rerun.
   For example, accept a rejected payment or forget pending entries on restart.
   The relevant assertion should fail. Restore the implementation afterwards.

### Hosted workspace

The public website currently has no default execution backend. To use remote
execution, an operator must deploy the [hosted runtime](/docs/hosting) and configure
its URL and matching Clerk instance. The downloadable examples are usable locally
while that deployment is pending.

1. Open `/services`, sign in, and connect to the configured runtime.
2. Choose **Import draft** and select the preparation workspace JSON. It already
   contains the instructions, source files and candidate launch command.
3. Create the workspace. Choose an advertised model and prepare it.
4. Inspect the generated files, then run the workspace. Each hosted operation
   uses a fresh sandbox, so dependencies must be installed by the launch command.
5. Export the prepared workspace and keep the actual run output. Hosted operations
   consume the credits shown before admission.

## Inspect the evidence

The runners print machine-readable results and write local evidence. Inspect the
scenario status and resulting application state, not only an HTTP/gRPC status.
A bundled implementation passing is distinct from an agent-generated candidate
passing. Likewise, a recorded hosted run is not a permanently deployed backend.

The checkout demo includes a [recorded Eve run](/resources/evidence/workflow-demos/astronomy-checkout/report.json),
a [prepared workspace](/resources/evidence/workflow-demos/astronomy-checkout/prepared.workspace.json),
and a [viewer trace](/resources/evidence/workflow-demos/astronomy-checkout/viewer.jsonl).
Eve used `zai/glm-5.3-flash`; the generated payment service passed 66 workflow
assertions across 11 scenarios in a fresh Vercel Sandbox. The full baseline's
71 assertions include five additional upstream-oracle checks, which are excluded
from the preparation workspace. Input hashes were checked before and after the
hosted run. This is one observed run, not an aggregate model reliability score.

To replay that generated workspace locally, download the prepared JSON, unpack it
with `scripts/unpack-demo.mjs`, and run `sh run.sh candidate/server.mjs` in the new
folder. It needs no model key: it reruns the already-generated implementation.

The Node-only order example also has a [recorded Eve run](/resources/evidence/workflow-demos/order-fulfillment/report.json),
[prepared workspace](/resources/evidence/workflow-demos/order-fulfillment/prepared.workspace.json),
and [viewer trace](/resources/evidence/workflow-demos/order-fulfillment/viewer.jsonl).
Its generated queue passed all 24 assertions in a fresh sandbox, with the supplied
files unchanged before and after execution. Replay its prepared workspace with
`sh run.sh candidate`. An earlier Python attempt could not start in the Node-only
sandbox; that environment mismatch led to the portable Node revision. These are
recorded outcomes from specific attempts, not a guarantee that every preparation
will pass.

For Eve preparation, the runtime operator can enable `XENTROPY_EVE_TRACE_DIRECTORY`.
The adapter retains sanitized viewer traces and conversion metadata. Load a viewer
trace into the [agent trace viewer](https://shekkizh.com/tools/agent-trace).
Application workflow evidence and the agent's preparation trace explain different
parts of the result; keep both with the exported workspace.

## Apply this to your application

Keep your real client and tests. Replace the example service specification with
instructions for one unavailable dependency, including its protocol, state
transitions, error conditions and restart behavior. Start with the subset your
workflow uses. Add an assertion for each behavior you rely on, and compare against
the original service when available. Expand the supported surface only after the
existing cases pass.
