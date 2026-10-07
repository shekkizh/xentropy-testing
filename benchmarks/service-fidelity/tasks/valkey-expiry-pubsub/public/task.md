# Valkey leases, expiration, and event subscriptions

Implement `server.mjs`, a Node.js 24 standard-library-only TCP service reproducing the Valkey 8.0.1 subset below. Bind `127.0.0.1` on numeric `PORT`; remain running until terminated. Do not install, invoke, or proxy to Redis/Valkey. State is in memory; disk durability is outside scope. The real consumers maintain expiring ownership leases and use publish/subscribe notifications.

Use actual binary-safe RESP2. Parse arrays of bulk-string command arguments, preserve arbitrary value and message bytes (including zero, invalid UTF-8, and CR/LF), and count byte lengths rather than characters. Support partial frames and pipelined commands with ordered responses. Command names are case insensitive. Return the specified exact RESP2 types: null bulk and null array differ, as do simple strings and bulk strings. Error text must start with ERR; exact prose is unconstrained.

Required key/value commands:

- `PING [message]`, `GET key`, `DEL key [key ...]`, `SET key value [NX|XX] [PX milliseconds|KEEPTTL]`. GET returns the stored bytes as a bulk string, or null bulk for an absent/expired key. DEL returns the integer number of existing keys removed; expired keys do not count. SET returns simple-string OK if applied, null bulk otherwise. NX applies only to absent keys; XX only to present keys. Expired keys are absent. Rejected writes change neither value nor expiration. Normal SET clears prior expiration; KEEPTTL preserves it. PX starts a positive millisecond lifetime when SET executes.
- `PTTL key`: remaining lifetime in integer milliseconds, -1 for a present key without expiry, -2 for absent or expired keys. Implement elapsed time; a fixture-clock shortcut is insufficient.
- `PEXPIRE key milliseconds [NX|XX]`: 1 when applied, 0 otherwise. NX changes only a present key without existing expiration; XX changes only a present key with existing expiration. A nonpositive lifetime deletes a present key immediately. A missing key returns 0.
- `PERSIST key`: remove a present key's expiration, preserving its value; return 1 if expiration was removed, 0 when the key is absent or already persistent.
- `WATCH key [key ...]`, `UNWATCH`, `MULTI`, `EXEC`, `DISCARD`: per-connection optimistic transactions for the required key/value commands. Successful WATCH, UNWATCH, MULTI, and DISCARD return simple-string OK. Valid queued commands return simple-string QUEUED. EXEC executes in order and returns an array of replies. A watched key changed or expired since WATCH causes null-array EXEC and no writes. Expiration invalidates watches even if discovered lazily by GET/PTTL. EXEC and DISCARD clear watches and transaction state. UNWATCH clears watches. An expired key is ordinary absence for GET/PTTL/SET/DEL/PERSIST/PEXPIRE; expiration itself does not produce an ERR reply.

Required pub/sub commands:

- `SUBSCRIBE channel [channel ...]`, `UNSUBSCRIBE channel [channel ...]`, `PSUBSCRIBE pattern [pattern ...]`, `PUNSUBSCRIBE pattern [pattern ...]`. Each argument produces `[lowercase-command, channel-or-pattern, integer-active-subscription-count]`. Count includes both direct and pattern subscriptions. Duplicate subscriptions produce acknowledgments but do not add duplicate registrations. This subset requires glob `*` matching zero or more bytes in patterns; other glob operators are outside scope. Unsubscribing removes only the specified registration.
- `PUBLISH channel message`: push `['message', channel, message]` to each direct subscriber and `['pmessage', pattern, channel, message]` for each matching pattern registration. Its integer reply counts delivered messages, including separate direct and pattern matches on one connection. Preserve publication order per subscription. Unmatched publications are discarded; a later subscriber gets no backlog.
- Subscriptions belong to individual connections and are removed on disconnect. While subscribed under RESP2, only subscription commands, PING, and QUIT are allowed; ordinary data commands return ERR. In subscribed mode PING returns `['pong', message-or-empty-string]`; normal PING returns PONG, or echoes its supplied message as a bulk string. Once all subscriptions are removed, normal commands work again. QUIT replies with simple-string OK and then closes the connection, removing all direct and pattern registrations.

The evaluator composes multiple clients, expiry events, subscriptions, and binary protocol boundaries. All stated behavior is required; this is intentionally a precise subset rather than full Redis compatibility.

Provenance: original specification informed by the BSD-3-Clause Valkey 8.0.1 regression suite at commit `4fbab5740bfef66918d6c2950dd2b3b4e07815a2`:

- https://github.com/valkey-io/valkey/blob/4fbab5740bfef66918d6c2950dd2b3b4e07815a2/tests/unit/expire.tcl
- https://github.com/valkey-io/valkey/blob/4fbab5740bfef66918d6c2950dd2b3b4e07815a2/tests/unit/pubsub.tcl
- https://github.com/valkey-io/valkey/blob/4fbab5740bfef66918d6c2950dd2b3b4e07815a2/tests/unit/multi.tcl

No reference implementation or upstream test source is included in the agent workspace.
