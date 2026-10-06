# Provenance and license

Behavioral reference: NATS server 2.10.24, commit `1d6f7eaf0bd966dd02c95b8d5f624868f1a62544`.

- Project: https://github.com/nats-io/nats-server
- Exact native client regression source: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/client_test.go
- Exact license: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/LICENSE
- Upstream license identifier: Apache-2.0; copyright The NATS Authors.

Relevant regression families include header delivery, queue subscriptions, no-echo queue delivery, and cumulative auto-unsubscribe. The benchmark client, instructions and workflows are new code authored for this repository, not copied upstream tests. The upstream server is downloaded/built separately and is not redistributed in this task. Preserve its license/notice obligations if distributing a reference binary or source bundle.

The reference binary can be built without a global install using a temporary GOBIN, GOCACHE and GOMODCACHE and `go install github.com/nats-io/nats-server/v2@v2.10.24`. The Go module origin record resolves this tag to the pinned commit. Run with the manifest's arguments, substituting a private storage directory and available localhost port.
