// Verifier-only RESP2 shape checks, performed before convenient UTF-8 decoding.
// Binary payload assertions still use command/receive and compare Buffers.
import assert from 'node:assert/strict';
import { clients as openClients, text, nullBulk, nullArray, wireType } from './resp.mjs';

const type = (value, expected) => assert.equal(wireType(value), expected, `expected RESP ${expected}, received ${wireType(value)}`);
function tuple(value, length) { type(value, 'array'); assert.equal(value.length, length); }
const bulks = value => { type(value, 'array'); for (const item of value) type(item, 'bulk'); };
function entries(value, tombstones = false) {
  type(value, 'array');
  for (const row of value) {
    tuple(row, 2); type(row[0], 'bulk');
    if (row[1] === nullArray) assert.ok(tombstones, 'null entry payload is only valid in pending history');
    else { bulks(row[1]); assert.equal(row[1].length % 2, 0); }
  }
}
export function assertPush(value) {
  type(value, 'array');
  const kind = text(value[0]); type(value[0], 'bulk');
  if (['subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe'].includes(kind)) {
    tuple(value, 3); type(value[1], 'bulk'); type(value[2], 'integer');
  } else if (kind === 'pong') { tuple(value, 2); type(value[1], 'bulk'); }
  else if (kind === 'message') { tuple(value, 3); bulks(value); }
  else if (kind === 'pmessage') { tuple(value, 4); bulks(value); }
  else assert.fail(`unexpected RESP push ${kind}`);
}
export function assertReply(args, value, { subscribed = false, allowError = false } = {}) {
  if (wireType(value) === 'error') { assert.ok(allowError, `unexpected RESP error for ${String(args[0])}: ${value.message}`); return; }
  const command = String(args[0]).toUpperCase();
  switch (command) {
    case 'GET': if (value !== nullBulk) type(value, 'bulk'); return;
    case 'SET': if (value !== nullBulk) type(value, 'simple'); return;
    case 'WATCH': case 'UNWATCH': case 'MULTI': case 'DISCARD': case 'QUIT': type(value, 'simple'); return;
    case 'PING': if (subscribed) assertPush(value); else type(value, args.length > 1 ? 'bulk' : 'simple'); return;
    case 'INCR': case 'DEL': case 'PTTL': case 'PEXPIRE': case 'PERSIST': case 'PUBLISH':
    case 'XACK': case 'XDEL': case 'XLEN': case 'XTRIM': type(value, 'integer'); return;
    case 'XADD': type(value, 'bulk'); return;
    case 'XGROUP': type(value, 'simple'); return;
    case 'XRANGE': entries(value); return;
    case 'XREADGROUP':
      if (value === nullArray) return;
      type(value, 'array');
      for (const row of value) { tuple(row, 2); type(row[0], 'bulk'); entries(row[1], String(args.at(-1)) !== '>'); }
      return;
    case 'XPENDING':
      type(value, 'array');
      if (args.length === 3) {
        tuple(value, 4); type(value[0], 'integer');
        if (value[0] === 0) { assert.equal(value[1], nullBulk); assert.equal(value[2], nullBulk); assert.equal(value[3], nullArray); }
        else { type(value[1], 'bulk'); type(value[2], 'bulk'); type(value[3], 'array'); for (const row of value[3]) { tuple(row, 2); bulks(row); } }
      } else for (const row of value) { tuple(row, 4); type(row[0], 'bulk'); type(row[1], 'bulk'); type(row[2], 'integer'); type(row[3], 'integer'); }
      return;
    case 'XAUTOCLAIM':
      tuple(value, 3); type(value[0], 'bulk'); bulks(value[2]);
      if (args.some(arg => String(arg).toUpperCase() === 'JUSTID')) bulks(value[1]); else entries(value[1]);
      return;
    case 'SUBSCRIBE': case 'UNSUBSCRIBE': case 'PSUBSCRIBE': case 'PUNSUBSCRIBE': assertPush(value); return;
    default: assert.fail(`missing verifier RESP contract for ${command}`);
  }
}
function checked(client) {
  let transaction = null, subscribed = false;
  const sent = [];
  function check(args, value, allowError = false) {
    if (wireType(value) === 'error') assert.ok(allowError, `unexpected RESP error for ${String(args[0])}: ${value.message}`);
    const command = String(args[0]).toUpperCase();
    if (command === 'EXEC') {
      if (wireType(value) !== 'error' && value !== nullArray) {
        type(value, 'array'); assert.ok(transaction, 'EXEC array without verifier transaction');
        assert.equal(value.length, transaction.length);
        value.forEach((reply, index) => assertReply(transaction[index], reply, { allowError: true }));
      }
      transaction = null;
    } else if (transaction && !['MULTI', 'WATCH', 'DISCARD'].includes(command)) {
      if (wireType(value) !== 'error') { type(value, 'simple'); assert.equal(value, 'QUEUED'); transaction.push(args); }
    } else {
      assertReply(args, value, { subscribed, allowError });
      if (wireType(value) !== 'error') {
        if (command === 'MULTI') transaction = [];
        if (command === 'DISCARD') transaction = null;
        if (['SUBSCRIBE', 'UNSUBSCRIBE', 'PSUBSCRIBE', 'PUNSUBSCRIBE'].includes(command)) subscribed = value[2] > 0;
      }
    }
    return value;
  }
  return {
    close: () => client.close(), closed: ms => client.closed(ms),
    send(...args) { sent.push(args); client.send(...args); },
    async receive(ms) { const value = await client.receive(ms); const args = sent.shift(); if (args) check(args, value); else assertPush(value); return value; },
    async command(...args) { return check(args, await client.command(...args)); },
    async error(...args) { const value = check(args, await client.command(...args), true); type(value, 'error'); return value; },
    async receiveError(ms) { const value = await client.receive(ms); const args = sent.shift(); assert.ok(args, 'expected an outstanding command for an error receive'); check(args, value, true); type(value, 'error'); return value; },
    async call(...args) { return text(check(args, await client.command(...args))); },
    async fragmented(args) { return check(args, await client.fragmented(args)); },
    async pipeline(commands) { const replies = await client.pipeline(commands); return replies.map((value, index) => check(commands[index], value)); },
  };
}
export async function clients(context, count, body) {
  return openClients(context, count, (...opened) => body(...opened.map(checked)));
}
