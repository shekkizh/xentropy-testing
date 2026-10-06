# Provenance and license

Behavioral reference: NATS server 2.10.24, commit `1d6f7eaf0bd966dd02c95b8d5f624868f1a62544`.

- Project: https://github.com/nats-io/nats-server
- Exact broad JetStream regression source: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/jetstream_test.go
- Exact consumer regression source: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/jetstream_consumer_test.go
- Exact consumer implementation for protocol ambiguity resolution: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/consumer.go
- Exact license: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/LICENSE
- Upstream license identifier: Apache-2.0; copyright The NATS Authors.

Relevant upstream regression families include consumer ACK-floor filling, maximum delivery attempts, maximum pending ACKs, NAK redelivery, workqueue subject filtering, purge with consumers, and multiple consumer filters. The benchmark scenarios are independently written native-protocol workflows, not copied tests or real user traces. Public requirements explicitly disclose every scored semantic family.

The reference binary is built separately with `go install github.com/nats-io/nats-server/v2@v2.10.24` and temporary GOBIN/GOCACHE/GOMODCACHE paths. Its Go module origin record resolves to the pinned commit. No upstream implementation or binary is included here. Distribution of upstream source/binaries must preserve applicable Apache license and notice obligations.

Version-specific oracle calibration matters: 2.10.24 uses status 408 to end partially filled no-wait batches. Pending-ACK saturation holds a request until expiry; it is not a max-batch validation error (409). Reference runs verified these details directly.
