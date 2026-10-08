# Replace payment inside a gRPC checkout workflow

This demo uses the pinned OpenTelemetry Astronomy Shop protobuf and exercises a payment replacement through a complete bounded checkout slice. Four independent Node processes provide cart/catalog, shipping, payment, and checkout. A fifth process drives real gRPC requests and verifies effects across services.

[Open this example in Xentropy](/services?example=astronomy-checkout), review the starter draft, then create, prepare, and run it on the configured platform. Loading the example does not start an operation or spend credits. Preparation and execution require platform access and sufficient credits. The starter omits the supplied reference implementation and vendored validation source; Xentropy builds the missing `candidate/server.mjs` from [instructions.md](instructions.md).

## Contributor fixture checks

The following commands are for maintaining this repository's executable fixtures. The reference implementation remains in the repository for internal comparison. These checks require Node 22+ and npm; Docker and credentials are unnecessary.

```sh
sh run.sh                         # run supplied reference payment adapter
sh run.sh candidate/server.mjs    # run your replacement
```

The first run installs exact dependencies from `package-lock.json`. Success prints JSON with `status: "passed"`, assertion count, and per-scenario results, and writes `evidence/latest.json`. Server state uses fresh temporary JSONL journals and is deleted during cleanup. Child processes bind ephemeral loopback ports and are terminated even when assertions fail. A failing scenario exits nonzero.

`workspace.json` defines the explicit file allowlist and exclusions used to build the platform starter draft.

The mixed basket follows `AddItem → GetCart → GetProduct → GetQuote → Charge → ShipOrder → EmptyCart`. Two telescopes and three star maps cost USD 285.375; shipping costs USD 7.75, so the exact payment is USD 293.125. Assertions check the receipt, generated IDs, actual payment amount, nanos carry, cart clearance, captured-payment count, and cross-process action order. A second successful scenario changes quantities, country, card brand, and amount.

Failure scenarios include invalid checksum, unsupported card brand, expired card, rejected shipping address, unavailable payment, payment deadline, unavailable carrier after payment, empty cart, and negative amount. Failed payment must preserve the cart and stop shipment. A quote failure stops payment too. A carrier failure after payment preserves the cart and produces no committed receipt, but the payment remains captured. This deliberately exposes the compensation gap; the slice has no refunds, retry idempotency, or durable distributed transaction. Journals prove state for one run, not production durability.

Upstream scope is explicit:

- `upstream/demo.proto` is unchanged from [OpenTelemetry demo 2.1.3](https://github.com/open-telemetry/opentelemetry-demo/tree/91356a39d5a0dc601317b55339b7abfafd91b481), commit `91356a39d5a0dc601317b55339b7abfafd91b481`. The gRPC methods and messages are reused.
- `reference/upstream-oracle.mjs` executes the unchanged upstream `src/payment/charge.js` against five fixtures, with real `simple-card-validator@1.1.0`. Telemetry API, logger, UUID generator, and flagd infrastructure are substituted; paymentFailure is fixed at zero. This validates upstream acceptance and rejection behavior without claiming to run its full instrumented service.
- All local network servers, the checkout orchestration, pricing fixtures, shipping calculation, and reference gRPC payment adapter are authored for this exercise. The payment adapter follows upstream card acceptance; it adds explicit invalid-money/month checks and deterministic fault controls. The pinned upstream Rust shipping server uses HTTP; our shipping daemon is an authored gRPC adapter against the protobuf interface.
- No upstream service image, full Astronomy Shop deployment, collector, UI, Redis, Kafka, or real payment provider runs here. The demo establishes the listed workflow and validation constraints, not full service parity.

Vendored sources retain copyright headers and the Apache 2.0 license; see [upstream/NOTICE.md](upstream/NOTICE.md). The baseline evidence is an executed reference result, not generated-candidate evidence. An agent must implement its own candidate and run the verifier before claiming a replacement passed.
