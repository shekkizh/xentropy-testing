# Contract audit: version 1.1.0

The initial pilot exposed a contract ambiguity: verifiers sent bare history cursor `0`, while version 1.0.0 described IDs as milliseconds-sequence pairs without spelling out cursor shorthand. Results generated with the 1.0.0 prompt must not be used as comparative evidence for the corrected 1.1.0 task.

No verifier expectations, scenario IDs, categories, or limits changed. Version 1.1.0 makes already assessed response shapes/types explicit and defines cursor and range syntax precisely. No candidate implementation or expected seed-specific response is included in public input.

| Assessed command or option | Public contract coverage |
| --- | --- |
| DEL; XGROUP CREATE 0 or $ with/without MKSTREAM; duplicate group | Deletion count, group initial offset, missing stream creation, simple OK, BUSYGROUP |
| XADD full IDs, numeric order, duplicate/older ID, ordered binary fields | Strict increasing numeric pairs, no mutation on rejected ID, returned bulk ID, preserved bytes |
| XREADGROUP with > and optional COUNT | Independent group offset, consumer ownership, exact nested entry shape, count limit, null-array no-data reply |
| XREADGROUP history with bare 0, with/without BLOCK 0 | Explicit 0 = 0-0 shorthand; strictly greater IDs; consumer-only history; BLOCK ignored; empty nested array |
| History after XDEL and repeated live history | Null-bulk tombstone payloads, live delivery-count increment and idle reset |
| XREADGROUP NOACK and separate groups | Offset advances but no PEL entry; independent group cursors |
| XPENDING summary and - + count range | Explicit empty null types; integer total/count/idle/deliveries; owner and full IDs; ordered range |
| XACK duplicate, missing, previously acknowledged IDs | Return count only newly removed PEL entries; no stream deletion |
| XAUTOCLAIM start 0-0 and returned cursors, COUNT 1, minimum-idle 0 | Inclusive cursor scan, deleted PEL records consume COUNT, deleted-ID cleanup, ownership and delivery count |
| XAUTOCLAIM default COUNT, JUSTID, large minimum-idle | Default 100, JUSTID no delivery increment, no premature claim, end cursor 0-0 |
| XTRIM MAXLEN = n, XLEN, XRANGE - + | Exact trimming, live-entry count, ascending live entry array; PEL survives trim until claim |
| BLOCK finite timeout, new message, deleted stream | Concurrent publisher can wake reader; timeout null array; deleted group NOGROUP and recreation fresh |
| Binary/fragmented RESP2 requests | Byte-counted frames and bulk string keys/IDs/fields/values; partial frames |

The audit checked each command/option and asserted return type in all six scenarios. The public task also requires a small number of basic commands that are not independently scored. Source behavior was checked against Valkey 8.0.1 `src/t_stream.c` and the pinned consumer-group regression suite. The source confirms missing sequence 0 for XREADGROUP/XAUTOCLAIM and lower range bounds, and UINT64_MAX for upper range bounds. Numeric range variants are documented to remove syntax ambiguity; the current scored XPENDING/XRANGE calls use - and +.
