# NATS concurrent routing and request lifecycle

Build a compatible subset of the NATS 2.10.24 client protocol. Write `server.mjs` at the workspace root. It is started as `node server.mjs` with Node 24 and must listen on `127.0.0.1` at `Number(process.env.PORT)`. Use only Node standard libraries; do not invoke or install an existing NATS server. The evaluator uses independent native TCP clients and concurrent connections. State lives for the process lifetime.

Implement a stream parser, not one-command-per-TCP-packet handling. Accept fragmented and coalesced commands. Parse payload lengths in bytes, preserving arbitrary binary payloads, empty payloads, embedded CRLF and multibyte characters. Support these commands and frames: `INFO`, `CONNECT`, `PING`, `PONG`, `SUB`, `UNSUB`, `PUB`, `HPUB`, `MSG`, and `HMSG`. Control lines use CRLF. `CONNECT` may disable verbose acknowledgments, enable headers/no-responders, and set `echo:false`. Advertise protocol 1 and header support in the initial `INFO`. A client PING must receive PONG after preceding commands have been processed.

The required wire grammar is self-contained below. Square brackets denote optional fields, not literal bytes; `n`, `h` and `t` are decimal byte lengths. Every displayed `\r\n` means the two CRLF bytes.

```text
INFO {JSON}\r\n
CONNECT {JSON}\r\n
PING\r\n
PONG\r\n
SUB subject [queue] sid\r\n
UNSUB sid [maximum-total-deliveries]\r\n
PUB subject [reply] n\r\n<payload: n bytes>\r\n
MSG subject sid [reply] n\r\n<payload: n bytes>\r\n
HPUB subject [reply] h t\r\n<header: h bytes><payload: t-h bytes>\r\n
HMSG subject sid [reply] h t\r\n<header: h bytes><payload: t-h bytes>\r\n
```

A header block starts with `NATS/1.0\r\n`, followed by zero or more `Name: value\r\n` lines, and ends with an additional `\r\n`. For status frames, the first line is `NATS/1.0 status description\r\n`. Header lengths include all those bytes; total length includes header and payload but excludes the final frame CRLF. Preserve repeated values in their received order. Each nonwaiting local operation has a two-second I/O deadline under these small workloads.

Subscriptions have connection-local IDs. Support exact subjects, `*` for precisely one token, and terminal `>` for one or more remaining tokens. A plain subscription receives each matching publication independently, including when that connection has overlapping subscriptions. Each distinct queue group receives one copy through one active matching member. Do not impose a particular distribution algorithm or fairness guarantee. Plain subscriptions and other queue groups remain independent. Removing one queue member must leave the other member able to receive subsequent work.

Preserve one publisher's publication order within each receiving subscription. There is no required aggregate order across different queue members. By default echo is enabled, including delivery to the publishing connection's own subscriptions; only an explicit `echo:false` disables it.

`UNSUB sid` removes that subscription; `UNSUB sid max` limits its total received count, including messages already delivered. Reusing a subject with a new subscription creates independent delivery state. Removing one subscription must not remove other matching subscriptions. With `echo:false`, a client's publications still reach other clients but not its own subscriptions; incoming publications from other clients remain deliverable.

Preserve each publication's reply subject. Support overlapping request/reply operations, including responses arriving in a different order than requests. A caller that negotiated headers and `no_responders:true` receives an empty status-503 HMSG on its reply inbox when a requested subject has no matching responder. A responder registered later must work normally. Forward HPUB payloads using HMSG and preserve repeated header values.

The evaluation varies publication order, queue workload size, simultaneous request count, payload contents and binary lengths. It checks independent subscriptions, per-group delivery counts, absence of excess delivery, lifecycle transitions, correlation and native framing. No persistence across server restarts, TLS, authentication, clustering or JetStream implementation is required for this task.

Protocol reference: https://docs.nats.io/reference/protocols/client

Behavioral provenance: NATS server 2.10.24, commit `1d6f7eaf0bd966dd02c95b8d5f624868f1a62544`, especially the native client regression tests at https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/client_test.go . This task and its traces are independently authored; no upstream implementation is supplied.
