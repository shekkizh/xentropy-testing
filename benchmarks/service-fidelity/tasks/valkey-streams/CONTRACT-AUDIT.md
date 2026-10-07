# Contract audit: version 1.2.0

The initial pilot exposed a contract ambiguity: verifiers sent bare history cursor `0`, while version 1.0.0 described IDs as milliseconds-sequence pairs without spelling out cursor shorthand. Results generated with the 1.0.0 prompt must not be used as comparative evidence for the corrected 1.1.0 task.

Version 1.2.0 adds elapsed idle, scan-cap, history-count, range, and duplicate-field workflows and exact RESP2 checks. It corrects the deleted-history null-frame expectation that the earlier parser could not distinguish. No candidate implementation or expected seed-specific response is included in public input.

| Assessed command or option | Public contract coverage |
| --- | --- |
| DEL; XGROUP CREATE 0 or $ with/without MKSTREAM; duplicate group | Deletion count, group initial offset, missing stream creation, simple OK, BUSYGROUP |
| XADD full IDs, numeric order, duplicate/older ID, ordered binary fields | Strict increasing numeric pairs, no mutation on rejected ID, returned bulk ID, preserved bytes |
| XREADGROUP with > and optional COUNT | Independent group offset, consumer ownership, exact nested entry shape, count limit, null-array no-data reply |
| XREADGROUP history with bare 0, with/without BLOCK 0 | Explicit 0 = 0-0 shorthand; strictly greater IDs; consumer-only history; BLOCK ignored; empty nested array |
| History after XDEL and repeated live history | Null-array tombstone payloads, live delivery-count increment and idle reset |
| XREADGROUP NOACK and separate groups | Offset advances but no PEL entry; independent group cursors |
| XPENDING summary and - + count range | Explicit empty null types; integer total/count/idle/deliveries; owner and full IDs; ordered range |
| XACK duplicate, missing, previously acknowledged IDs | Return count only newly removed PEL entries; no stream deletion |
| XAUTOCLAIM start 0-0 and returned cursors, COUNT 1, minimum-idle 0 | Inclusive cursor scan, deleted PEL records consume COUNT, deleted-ID cleanup, ownership and delivery count |
| XAUTOCLAIM default COUNT, JUSTID, large minimum-idle | Default 100, JUSTID no delivery increment, no premature claim, end cursor 0-0 |
| XTRIM MAXLEN = n, XLEN, XRANGE - + | Exact trimming, live-entry count, ascending live entry array; PEL survives trim until claim |
| BLOCK finite timeout, new message, deleted stream | Concurrent publisher can wake reader; timeout null array; deleted group NOGROUP and recreation fresh |
| Binary/fragmented RESP2 requests | Byte-counted frames and bulk string keys/IDs/fields/values; partial frames |

The audit checked each command/option and asserted return type in all nine scenarios. The public task also requires a small number of basic commands that are not independently scored. Source behavior was checked against Valkey 8.0.1 `src/t_stream.c` and the pinned consumer-group regression suite. The source confirms missing sequence 0 for XREADGROUP/XAUTOCLAIM and lower range bounds, and UINT64_MAX for upper range bounds. Numeric range variants are documented to remove syntax ambiguity; 1.2.0 also scores numeric range bounds and the bare history/claim cursor shorthand.

## Version 1.2.0 rigor update and null-frame correction

Nine scenarios now validate exact RESP2 wire types, including null arrays versus null bulks and simple versus bulk strings before decoding. Pinned Valkey 8.0.1 returns `[id, null-array]` for deleted pending history, correcting the 1.1.0 public contract's erroneous null-bulk claim. The previous parser collapsed both null frames into JavaScript null and therefore could not expose that mismatch. Empty XPENDING remains `[0, null-bulk, null-bulk, null-array]`. Results from the earlier versions are not directly comparable to 1.2.0.

New workflows verify history COUNT (only returned entries change delivery count and idle), numeric range boundaries including multiple sequence IDs in one millisecond, consumer-filtered pending ranges and summary bulk counts, duplicate binary fields preserving order, and last-ever-ID ordering after deletion. Recovery checks use elapsed wall time with 650 ms waits and 500 ms lower-bound margins, positive 400 ms claim thresholds, history/claim idle reset relative to other entries in the same response, mixed eligible/ineligible PELs, the COUNT*10 scan cap with a continuation cursor, and nonpositive COUNT errors. These are independent assertions of public state transitions, not fixture-clock matching. The score still does not prove all syntax permutations or behavior under arbitrary scheduler stalls.
