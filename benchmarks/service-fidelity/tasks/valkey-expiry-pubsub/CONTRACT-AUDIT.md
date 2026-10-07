# Contract audit: version 1.2.0

Version 1.2.0 adds scored disconnect/QUIT behavior and exact wire-type checks to the existing expiry and subscription component. Version 1.1.0 only clarified the public reply types; older results retain their original versions and are not directly comparable to the tightened verifier.

| Assessed command or option | Public contract coverage |
| --- | --- |
| SET NX PX; failed SET NX; SET XX KEEPTTL; normal overwrite | Apply conditions, no mutation on rejection, preservation or clearing of expiration |
| GET, DEL after expiration | Null bulk for expired GET, expired values excluded from DEL count |
| PTTL existing expiry, persistent, absent | Millisecond integer, -1, -2 |
| PEXPIRE NX/XX, zero lifetime, absent key | Conditional timer installation, immediate deletion, integer applied count |
| PERSIST existing expiry, already persistent, absent | Preserve stored bytes, remove timer only, 1 or 0 |
| WATCH, MULTI, SET queued, EXEC after expiration | Simple OK/QUEUED; expiration invalidates watch; null-array EXEC without writes; watch reset |
| SUBSCRIBE duplicate and independent connections | Acknowledgment arrays, idempotent registration, combined subscription count |
| GET and PING while subscribed; PING after unsubscribe | Ordinary command ERR, subscribed pong array, normal PONG after leaving subscribed mode |
| PUBLISH direct, no subscribers, after unsubscribe/re-subscribe | Delivery count, per-subscription order, no backlog or stale delivery |
| PSUBSCRIBE * overlapping direct subscription; PUNSUBSCRIBE | Pattern matching, distinct message/pmessage shapes, delivery count includes both matches |
| Binary SET/PUBLISH, fragmented and pipelined frames | Preserved bytes and RESP framing; integer/bulk/null response types |

All exact commands/options, asserted replies, and state transitions in the six verifier scenarios are covered by the public text. Timing assertions use margins rather than exact elapsed milliseconds. The score does not claim coverage of every advertised syntax permutation.

## Version 1.2.0 rigor update

Six scenarios now check exact RESP2 types before text conversion, including simple SET/QUEUED, bulk GET/subscription/message values, null-bulk rejected writes/absence, and null-array watched EXEC. The added subscription workflow checks cleanup of both direct and pattern registrations on EOF, QUIT's simple OK followed by connection closure and registration removal, absence of publication backlog, subscribed PING without a message, binary normal PING, and mixed-case commands. EOF checks allow 50 ms for the upstream event loop to observe the disconnect; no exact timing value is scored. All added behavior was calibrated against pinned Valkey 8.0.1. This version adds scored behavior; previous-version results must retain their original version attribution.
