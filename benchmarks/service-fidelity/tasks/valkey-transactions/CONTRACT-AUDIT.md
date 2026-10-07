# Contract audit: version 1.2.0

Version 1.2.0 adds scored lifecycle behavior and exact wire-type checks to the existing transaction component. Version 1.1.0 only clarified the public reply types; older results retain their original versions and are not directly comparable to the tightened verifier.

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

All exact commands/options, asserted replies, and state transitions in the seven verifier scenarios are covered by the public text. Unused basic API requirements are not treated as separately proven behavior by the score.

## Version 1.2.0 rigor update

Seven scenarios now validate exact RESP2 wire shapes before text decoding, including nested EXEC elements, simple OK/QUEUED versus bulk values, and distinct null-array conflict versus null-bulk absence. A new lifecycle workflow checks mixed-case commands, missing-key GET, binary PING, multi-key WATCH, duplicate-key DEL, nested MULTI/WATCH transaction invalidation, DISCARD without MULTI, and successful EXEC watch cleanup. Nested control errors causing EXECABORT were calibrated against pinned Valkey 8.0.1. The earlier audit's phrase “no verifier expectations changed” applies only to 1.1.0; 1.2.0 scores additional behavior and is a separate task version.
