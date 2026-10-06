# NATS JetStream durable pull consumers and retention

Implement a memory-backed, single-process subset of NATS JetStream 2.10.24. Write `server.mjs` in the workspace root, started by `node server.mjs` using Node 24. Listen on `127.0.0.1` at `Number(process.env.PORT)`. Use only Node standard libraries. Do not install, invoke, or proxy an existing NATS implementation. Keep state across client disconnections; persistence across process restarts is not required.

The evaluator uses NATS TCP requests with a reply inbox. Implement initial INFO, CONNECT, PING/PONG, SUB/UNSUB, PUB/MSG and HPUB/HMSG framing, including fragmented input, byte-counted bodies and header negotiation. PING is a processing barrier. NATS headers use `NATS/1.0`, optional status/description, and CRLF-delimited fields. Honor exact and wildcard subjects when routing and matching stream/consumer subjects.

Required framing uses these forms, where optional bracketed fields are omitted entirely when absent, byte lengths are decimal, and `\r\n` represents CRLF bytes:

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

Header blocks have a `NATS/1.0\r\n` first line (or `NATS/1.0 status description\r\n` for a status), optional `Name: value\r\n` lines, and a final blank line. The header byte count includes that complete block. Total bytes are header plus payload, excluding the frame's final CRLF. Send status HMSGs to the pull request's reply inbox with no payload. Subject `*` matches exactly one token; terminal `>` matches one or more tokens. The required workloads use plain subscriptions without queue groups. Each nonwaiting local operation has a two-second I/O deadline.

Implement JSON request/reply APIs at these subjects (S denotes a stream, C a durable consumer):

- `$JS.API.STREAM.CREATE.S`: configuration includes `name`, `subjects`, `storage:"memory"`, `retention:"limits"` or `"workqueue"`, optional `max_msgs`, `discard:"old"`, and `duplicate_window` in nanoseconds. Return normal stream information including `config` and `state`.
- `$JS.API.STREAM.INFO.S`, `$JS.API.STREAM.PURGE.S`, and `$JS.API.STREAM.DELETE.S`. Stream information has numeric `state.messages` (stored message count), `state.first_seq`, and `state.last_seq`. Purge reports `success` and `purged`; delete reports `success`. Purging does not restart stream sequence allocation.
- `$JS.API.CONSUMER.DURABLE.CREATE.S.C`: body `{stream_name:S, config:{...}}`. Support `durable_name`, `ack_policy:"explicit"`, `ack_wait` in nanoseconds, optional `max_deliver`, `max_ack_pending`, `max_batch`, and `filter_subject`. The `deliver_policy` field is `"all"` (also the default when omitted), `"new"`, or `"by_start_sequence"` with an inclusive `opt_start_seq`. An omitted filter matches every stream subject. Omitted capacity/attempt limits must not impose an artificial restriction on these small workloads. Return consumer information. Configuration conflicts return a JSON `error` containing an HTTP-style numeric `code`.
- `$JS.API.CONSUMER.INFO.S.C`: include `num_ack_pending`, `delivered:{consumer_seq,stream_seq}`, and `ack_floor:{consumer_seq,stream_seq}`. Delivery counters and ACK state belong to the durable consumer, independent of any TCP connection.
- `$JS.API.CONSUMER.MSG.NEXT.S.C`: JSON `{batch, no_wait:true, expires?}` requests up to `batch` messages on the reply inbox; `expires` is nanoseconds. A fulfilled batch needs no trailing status. An empty no-wait request without expiry returns status 404. A partially fulfilled no-wait batch closes with status 408. A request exceeding `max_batch` returns 409. At `max_ack_pending`, no additional new delivery is allowed; an expired request returns 408. Releasing a pending ACK slot makes subsequent requests eligible.

Publishing to a matching stream subject with a reply inbox returns JSON `{stream:S, seq:N}`. Stream sequences are monotonically increasing and are not consumer delivery sequences. With a repeated `Nats-Msg-Id` header inside the configured duplicate window, return the original sequence and `duplicate:true`; do not overwrite or append the duplicate payload.

Successful API and publish-acknowledgment responses omit `error` entirely. Counters and sequence fields are JSON numbers. The first new stream message gets sequence 1; subsequent accepted publications increment it. An all-delivery consumer created on a new empty stream starts with delivery sequence 0 and ACK floor `{consumer_seq:0,stream_seq:0}`. Every consumer numbers its own deliveries starting at 1, independently of the selected stream position; the first attempt for a message has attempt count 1. Preserve stream order among eligible first deliveries. `max_deliver` counts the initial attempt as well as retries.

Delivered messages preserve the original subject and payload. Supply the standard ACK reply subject `$JS.ACK.S.C.deliveries.streamSeq.consumerSeq.timestamp.pending`, where deliveries counts attempts for that stream message, consumerSeq counts all deliveries including retries, timestamp is an integer nanosecond timestamp, and pending is undelivered matching messages. Support `+ACK` and `-NAK` published to that reply subject. For ACK-with-reply, confirm with an empty message to its reply inbox after recording the acknowledgment.

Explicit ACKs may arrive out of order. Reduce pending counts for each acknowledged message, while advancing the ACK floor only through completed earlier deliveries. A NAK makes the same message eligible for redelivery, increments its delivery attempt count and consumer delivery sequence, and preserves its original stream sequence. Enforce `max_deliver` per consumer. Exhausted messages remain available to a new independent consumer under limits retention; an expired pull with no eligible message returns 408.

Filtering applies to historical replay and future delivery. Start-sequence consumers skip earlier stream messages; new-only consumers skip all existing messages when created. Each durable consumer maintains an independent cursor. Under limits retention, ACKs do not delete stored messages. When `max_msgs` is exceeded with discard-old, remove the oldest stored entry without renumbering surviving entries. Purging clears entries but leaves the stream usable and its consumers able to receive later publications.

Under workqueue retention, reject overlapping consumer filters with an API error code 400, but allow disjoint filters. Delivering or NAKing a message does not delete it; ACK removes that message from stream storage. Acknowledging one partition must not remove another partition's work.

Evaluation composes these behaviors into reconnect, retry/exhaustion, backpressure, filtered replay, deduplication/eviction/purge, and workqueue ownership workflows. Seeds vary resource names, payloads and retention capacities. Implement general state transitions; fixed responses cannot satisfy varied traces. TLS, authentication, clustering, file storage and push consumers are outside this task.

API reference: https://docs.nats.io/reference/jetstream/api/

Pinned behavioral sources: https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/jetstream_test.go and https://github.com/nats-io/nats-server/blob/1d6f7eaf0bd966dd02c95b8d5f624868f1a62544/server/jetstream_consumer_test.go . The task and traces are independently authored; no reference server implementation is supplied.
