# Contract audit: version 1.1.0

No verifier expectations, scenario IDs, categories, or limits changed. Version 1.1.0 explicitly states existing GET bulk-string behavior, decimal storage after INCR, and simple-string OK/QUEUED replies for transaction-control commands; these were implicit in version 1.0.0.

| Assessed command or option | Public contract coverage |
| --- | --- |
| SET key value; GET existing binary and decimal values | SET simple OK, GET stored bytes as bulk string |
| INCR integer and non-integer | Integer reply, decimal stored value, error without mutating invalid value |
| WATCH across two connections | Writes invalidate only affected watches; null-array aborted EXEC and no queued writes |
| MULTI, queued SET/GET/INCR, EXEC | Simple OK/QUEUED; ordered atomic execution and nested individual replies |
| SET with missing value while queuing | Immediate ERR, invalid transaction, EXECABORT, no writes applied |
| Runtime INCR error inside EXEC | RESP error element, earlier changes retained, later commands execute |
| EXEC outside MULTI | ERR |
| DISCARD and UNWATCH | Simple OK, queue and watch clearing as specified, connection-local behavior |
| Retry after aborted/successful EXEC or DISCARD | Transaction and watches reset; fresh transaction executes |
| Fragmented binary SET and pipelined transaction frames | Byte lengths, partial reads, binary bulk values, ordered responses |

All exact commands/options, asserted replies, and state transitions in the six verifier scenarios were checked against the public text. Unused basic API requirements are not treated as separately proven behavior by the score.
