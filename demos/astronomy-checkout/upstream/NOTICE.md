# Upstream attribution and pin

OpenTelemetry Astronomy Shop / opentelemetry-demo, The OpenTelemetry Authors.
Repository: https://github.com/open-telemetry/opentelemetry-demo
Tag: 2.1.3
Commit: 91356a39d5a0dc601317b55339b7abfafd91b481
License: Apache-2.0 (vendored LICENSE); original SPDX headers retained.

Unmodified vendored files:

- demo.proto — upstream pb/demo.proto (used for actual gRPC network traffic).
- charge.js — upstream src/payment/charge.js (executed by isolated validation oracle with infrastructure substitutes).
- payment-package.json — upstream src/payment/package.json (dependency provenance only).
- shipping-main.rs — upstream src/shipping/src/main.rs (reference for transport scope only, not executed).

The upstream payment manifest also carries its historical ISC field; this demo retains it verbatim. Source files carry Apache-2.0 SPDX identifiers and the repository license is included. No claim is made that the full upstream service runtime is running. The authored files implement the bounded network workflow described in README.md.
