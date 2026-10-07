import assert from 'node:assert/strict';
import { delay, keyPrefix, RespError, text, nullBulk, nullArray } from '../../clients/resp.mjs';
import { clients } from '../../clients/resp-contract.mjs';

const entry = (n, seed) => [`${n}-0`, ['job', String(n), 'batch', String(seed)]];
async function setup(client, key, seed, count = 4) {
  await client.call('DEL', key);
  assert.equal(await client.call('XGROUP', 'CREATE', key, 'workers', '0', 'MKSTREAM'), 'OK');
  for (let n = 1; n <= count; n++) assert.equal(await client.call('XADD', key, `${n}-0`, 'job', n, 'batch', String(seed)), `${n}-0`);
}
function pendingShape(rows) { return rows.map(([id, owner, idle, deliveries]) => {
  assert.ok(Number.isInteger(idle) && idle >= 0); return [id, owner, deliveries];
}); }
export const scenarios = [
  { id: 'history-count-ranges-and-duplicate-binary-fields', category: 'consumer-state', run: async context => {
    const key = keyPrefix(context.seed, 'stream-ranges') + 'jobs';
    const field = Buffer.from([0, 255, 13, 10]); const first = Buffer.from('first'), last = Buffer.from('last');
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 0);
      assert.deepEqual(await a.command('xAdD', key, '5-0', field, first, field, last), Buffer.from('5-0'));
      for (const id of ['5-2', '5-9', '10-0']) assert.equal(await a.call('XADD', key, id, 'id', id), id);
      const raw = await a.command('xRaNgE', key, '5', '5');
      assert.deepEqual(raw, [
        [Buffer.from('5-0'), [field, first, field, last]],
        [Buffer.from('5-2'), [Buffer.from('id'), Buffer.from('5-2')]],
        [Buffer.from('5-9'), [Buffer.from('id'), Buffer.from('5-9')]],
      ]);
      assert.deepEqual(await a.call('XRANGE', key, '5-2', '5-9'), [['5-2', ['id', '5-2']], ['5-9', ['id', '5-9']]]);
      await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 3, 'STREAMS', key, '>');
      await b.call('XREADGROUP', 'GROUP', 'workers', 'bob', 'STREAMS', key, '>');
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 1, 'STREAMS', key, '5-0'), [[key, [['5-2', ['id', '5-2']]]]]);
      assert.deepEqual(pendingShape(await a.call('XPENDING', key, 'workers', '5', '5', 2)), [['5-0', 'alice', 1], ['5-2', 'alice', 2]]);
      assert.deepEqual(pendingShape(await b.call('XPENDING', key, 'workers', '-', '+', 10, 'bob')), [['10-0', 'bob', 1]]);
      assert.deepEqual(await a.call('XPENDING', key, 'workers'), [4, '5-0', '10-0', [['alice', '3'], ['bob', '1']]]);
      assert.equal(await a.call('XDEL', key, '10-0'), 1);
      const older = await a.error('XADD', key, '5-10', 'id', 'bad'); assert.ok(older instanceof RespError); assert.match(older.message, /^ERR/);
      assert.equal(await a.call('XLEN', key), 3);
    });
  } },
  { id: 'elapsed-idle-positive-claim-threshold-and-reset', category: 'failure-recovery', run: async context => {
    const key = keyPrefix(context.seed, 'stream-idle') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 3);
      await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '>');
      const before = await a.call('XPENDING', key, 'workers', '-', '+', 10);
      await delay(650);
      const elapsed = await a.call('XPENDING', key, 'workers', '-', '+', 10);
      for (let i = 0; i < 3; i++) assert.ok(elapsed[i][2] >= before[i][2] + 500, 'pending idle must advance with elapsed wall time');
      // COUNT history resets only the one returned live record.
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 1, 'STREAMS', key, '0'), [[key, [entry(1, context.seed)]]]);
      const reset = await a.call('XPENDING', key, 'workers', '-', '+', 10);
      assert.ok(reset[1][2] - reset[0][2] >= 500, 'history must reset idle of the returned entry');
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'bob', 400, '0', 'COUNT', 1), ['3-0', [entry(2, context.seed)], []]);
      const claimed = await a.call('XPENDING', key, 'workers', '-', '+', 10);
      assert.deepEqual(pendingShape(claimed), [['1-0', 'alice', 2], ['2-0', 'bob', 2], ['3-0', 'alice', 1]]);
      assert.ok(claimed[2][2] - claimed[1][2] >= 500, 'claim must reset idle');
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'carol', 400, '2-0', 'COUNT', 1), ['0-0', [entry(3, context.seed)], []]);
    });
  } },
  { id: 'autoclaim-scan-cap-and-mixed-eligibility', category: 'failure-recovery', run: async context => {
    const key = keyPrefix(context.seed, 'stream-scan') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 12);
      await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '>');
      await delay(650);
      // Reset the first eleven entries, leaving the last eligible beyond COUNT*10.
      await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 11, 'STREAMS', key, '0');
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'bob', 400, '0-0', 'COUNT', 1), ['11-0', [], []]);
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'bob', 400, '11-0', 'COUNT', 1), ['0-0', [entry(12, context.seed)], []]);
      assert.deepEqual(pendingShape(await a.call('XPENDING', key, 'workers', '11', '+', 10)), [['11-0', 'alice', 2], ['12-0', 'bob', 2]]);
      for (const count of [0, -1]) { const bad = await a.error('XAUTOCLAIM', key, 'workers', 'bob', 0, '0-0', 'COUNT', count); assert.ok(bad instanceof RespError); assert.match(bad.message, /^ERR/); }
    });
  } },
  { id: 'consumer-ownership-history-and-idempotent-ack', category: 'consumer-state', run: async context => {
    const key = keyPrefix(context.seed, 'stream-history') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 2, 'STREAMS', key, '>'), [[key, [entry(1, context.seed), entry(2, context.seed)]]]);
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'workers', 'bob', 'COUNT', 1, 'STREAMS', key, '>'), [[key, [entry(3, context.seed)]]]);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '0'), [[key, [entry(1, context.seed), entry(2, context.seed)]]]);
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'workers', 'bob', 'STREAMS', key, '0'), [[key, [entry(3, context.seed)]]]);
      assert.deepEqual(pendingShape(await a.call('XPENDING', key, 'workers', '-', '+', 10)), [['1-0', 'alice', 2], ['2-0', 'alice', 2], ['3-0', 'bob', 2]]);
      assert.equal(await a.call('XACK', key, 'workers', '1-0', '1-0', '99-0'), 1);
      assert.equal(await b.call('XACK', key, 'workers', '1-0'), 0);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '0'), [[key, [entry(2, context.seed)]]]);
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'workers', 'bob', 'STREAMS', key, '>'), [[key, [entry(4, context.seed)]]]);
      assert.equal(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '>'), nullArray);
    });
  } },
  { id: 'recovery-cursor-cleans-deleted-pending-entries', category: 'failure-recovery', run: async context => {
    const key = keyPrefix(context.seed, 'stream-reclaim') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 3);
      await a.call('XREADGROUP', 'GROUP', 'workers', 'crashed', 'STREAMS', key, '>');
      assert.equal(await b.call('XDEL', key, '1-0', '2-0'), 2);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'crashed', 'STREAMS', key, '0'), [[key, [['1-0', nullArray], ['2-0', nullArray], entry(3, context.seed)]]]);
      // Deleted PEL records consume COUNT; continuation may return no messages.
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'recovery', 0, '0-0', 'COUNT', 1), ['2-0', [], ['1-0']]);
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'recovery', 0, '2-0', 'COUNT', 1), ['3-0', [], ['2-0']]);
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'recovery', 0, '3-0', 'COUNT', 1), ['0-0', [entry(3, context.seed)], []]);
      assert.deepEqual(pendingShape(await a.call('XPENDING', key, 'workers', '-', '+', 10)), [['3-0', 'recovery', 3]]);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'crashed', 'STREAMS', key, '0'), [[key, []]]);
      assert.equal(await b.call('XACK', key, 'workers', '3-0'), 1);
      assert.deepEqual(await b.call('XPENDING', key, 'workers'), [0, nullBulk, nullBulk, nullArray]);
    });
  } },
  { id: 'groups-have-independent-offsets-and-noack', category: 'consumer-state', run: async context => {
    const key = keyPrefix(context.seed, 'stream-groups') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 2);
      assert.equal(await a.call('XGROUP', 'CREATE', key, 'audit', '0'), 'OK');
      assert.equal(await a.call('XGROUP', 'CREATE', key, 'tail', '$'), 'OK');
      const duplicate = await a.error('XGROUP', 'CREATE', key, 'audit', '0');
      assert.ok(duplicate instanceof RespError); assert.match(duplicate.message, /^BUSYGROUP/);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 1, 'STREAMS', key, '>'), [[key, [entry(1, context.seed)]]]);
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'audit', 'logger', 'NOACK', 'STREAMS', key, '>'), [[key, [entry(1, context.seed), entry(2, context.seed)]]]);
      assert.deepEqual(await b.call('XPENDING', key, 'audit'), [0, nullBulk, nullBulk, nullArray]);
      assert.equal(await b.call('XREADGROUP', 'GROUP', 'tail', 'observer', 'STREAMS', key, '>'), nullArray);
      await a.call('XADD', key, '3-0', 'job', '3', 'batch', String(context.seed));
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'tail', 'observer', 'STREAMS', key, '>'), [[key, [entry(3, context.seed)]]]);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '>'), [[key, [entry(2, context.seed), entry(3, context.seed)]]]);
      assert.equal(await b.call('XACK', key, 'audit', '1-0'), 0);
      assert.equal((await a.call('XPENDING', key, 'workers'))[0], 3);
    });
  } },
  { id: 'exact-trim-retains-pending-until-claim', category: 'retention-and-recovery', run: async context => {
    const key = keyPrefix(context.seed, 'stream-trim') + 'jobs';
    await clients(context, 1, async a => {
      await setup(a, key, context.seed, 4);
      await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'STREAMS', key, '>');
      assert.equal(await a.call('XTRIM', key, 'MAXLEN', '=', 2), 2);
      assert.equal(await a.call('XLEN', key), 2);
      assert.equal((await a.call('XPENDING', key, 'workers'))[0], 4);
      assert.deepEqual(await a.call('XRANGE', key, '-', '+'), [entry(3, context.seed), entry(4, context.seed)]);
      assert.deepEqual(await a.call('XAUTOCLAIM', key, 'workers', 'bob', 0, '0-0'), ['0-0', [entry(3, context.seed), entry(4, context.seed)], ['1-0', '2-0']]);
      assert.deepEqual(pendingShape(await a.call('XPENDING', key, 'workers', '-', '+', 10)), [['3-0', 'bob', 2], ['4-0', 'bob', 2]]);
      assert.equal(await a.call('XACK', key, 'workers', '1-0', '2-0', '3-0', '4-0'), 2);
      assert.deepEqual(await a.call('XRANGE', key, '-', '+'), [entry(3, context.seed), entry(4, context.seed)]);
    });
  } },
  { id: 'blocking-reader-wakes-and-deletion-invalidates-group', category: 'blocking-concurrency', run: async context => {
    const key = keyPrefix(context.seed, 'stream-block') + 'jobs';
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 0);
      a.send('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 1, 'BLOCK', 1000, 'STREAMS', key, '>');
      await delay(40);
      await b.call('XADD', key, '1-0', 'job', '1', 'batch', String(context.seed));
      assert.deepEqual(text(await a.receive()), [[key, [entry(1, context.seed)]]]);
      a.send('XREADGROUP', 'GROUP', 'workers', 'alice', 'BLOCK', 1000, 'STREAMS', key, '>');
      await delay(40);
      assert.equal(await b.call('DEL', key), 1);
      const result = await a.receiveError(); assert.ok(result instanceof RespError); assert.match(result.message, /^NOGROUP/);
      assert.equal(await b.call('XGROUP', 'CREATE', key, 'workers', '0', 'MKSTREAM'), 'OK');
      assert.equal(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'BLOCK', 30, 'STREAMS', key, '>'), nullArray);
      assert.deepEqual(await a.call('XREADGROUP', 'GROUP', 'workers', 'alice', 'BLOCK', 0, 'STREAMS', key, '0'), [[key, []]]);
    });
  } },
  { id: 'stream-id-order-binary-fields-and-claim-justid', category: 'protocol-and-delivery-count', run: async context => {
    const key = keyPrefix(context.seed, 'stream-binary') + 'jobs';
    const value = Buffer.concat([Buffer.from([0, 255, 13, 10, 0xc3, 0xa9]), Buffer.from(String(context.seed))]);
    await clients(context, 2, async (a, b) => {
      await setup(a, key, context.seed, 0);
      assert.deepEqual(await a.fragmented(['XADD', key, '9-2', 'binary', value]), Buffer.from('9-2'));
      assert.equal(await a.call('XADD', key, '10-0', 'job', 10, 'batch', String(context.seed)), '10-0');
      for (const id of ['9-3', '10-0']) { const result = await a.error('XADD', key, id, 'job', 'bad'); assert.ok(result instanceof RespError); assert.match(result.message, /^ERR/); }
      const first = await a.command('XREADGROUP', 'GROUP', 'workers', 'alice', 'COUNT', 1, 'STREAMS', key, '>');
      assert.deepEqual(first, [[Buffer.from(key), [[Buffer.from('9-2'), [Buffer.from('binary'), value]]]]]);
      assert.deepEqual(await b.call('XAUTOCLAIM', key, 'workers', 'bob', 0, '0-0', 'JUSTID'), ['0-0', ['9-2'], []]);
      assert.deepEqual(pendingShape(await b.call('XPENDING', key, 'workers', '-', '+', 10)), [['9-2', 'bob', 1]]);
      assert.deepEqual(await b.call('XREADGROUP', 'GROUP', 'workers', 'bob', 'STREAMS', key, '>'), [[key, [entry(10, context.seed)]]]);
      assert.deepEqual(await a.call('XAUTOCLAIM', key, 'workers', 'alice', 999999999, '0-0'), ['0-0', [], []]);
      assert.equal(await a.call('XLEN', key), 2);
    });
  } },
];
