# Contract audit: version 1.1.0

No verifier expectations, scenario IDs, categories, or limits changed. Version 1.1.0 explicitly states GET and DEL result semantics, transaction-control simple OK replies, and that expiration produces ordinary missing-key behavior rather than ERR. Existing expiry, subscription, and publication requirements remain intact.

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

All exact commands/options, asserted replies, and state transitions in the five verifier scenarios were checked against the public text. Timing assertions use margins rather than exact elapsed milliseconds. The score does not claim coverage of every advertised syntax permutation.
