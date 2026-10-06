import assert from 'node:assert/strict';
import { clients, keyPrefix, RespError, text } from '../../clients/resp.mjs';

const scenario = (id, category, run) => ({ id, category, run });
export const scenarios = [
  scenario('watched-write-conflict-and-retry', 'optimistic-concurrency', async context => {
    const key = keyPrefix(context.seed, 'tx-conflict') + 'stock';
    const initial = 40 + Number.parseInt(key.slice(6, 12), 16) % 1000;
    await clients(context, 2, async (a, b) => {
      assert.equal(await a.call('SET', key, initial), 'OK');
      assert.equal(await a.call('WATCH', key), 'OK');
      assert.equal(await a.call('GET', key), String(initial));
      assert.equal(await b.call('INCR', key), initial + 1);
      assert.equal(await a.call('MULTI'), 'OK');
      assert.equal(await a.call('INCR', key), 'QUEUED');
      assert.equal(await a.call('GET', key), 'QUEUED');
      assert.equal(await a.call('EXEC'), null);
      assert.equal(await b.call('GET', key), String(initial + 1));
      // A failed EXEC clears watches and transaction state, enabling a fresh retry.
      assert.equal(await a.call('MULTI'), 'OK');
      assert.equal(await b.call('INCR', key), initial + 2);
      assert.equal(await a.call('INCR', key), 'QUEUED');
      assert.deepEqual(await a.call('EXEC'), [initial + 3]);
      assert.equal(await a.call('GET', key), String(initial + 3));
    });
  }),
  scenario('queued-state-invisible-until-exec', 'transaction-isolation', async context => {
    const p = keyPrefix(context.seed, 'tx-isolation');
    await clients(context, 2, async (a, b) => {
      await a.call('SET', p + 'debit', 10); await a.call('SET', p + 'credit', 0);
      assert.equal(await a.call('MULTI'), 'OK');
      assert.deepEqual(text(await a.pipeline([
        ['SET', p + 'debit', 6], ['SET', p + 'credit', 4], ['GET', p + 'debit'], ['GET', p + 'credit'],
      ])), ['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);
      assert.equal(await b.call('GET', p + 'debit'), '10');
      assert.equal(await b.call('GET', p + 'credit'), '0');
      assert.deepEqual(await a.call('EXEC'), ['OK', 'OK', '6', '4']);
      assert.deepEqual(text(await b.pipeline([['GET', p + 'debit'], ['GET', p + 'credit']])), ['6', '4']);
      assert.match((await a.call('EXEC')).message, /^ERR/);
    });
  }),
  scenario('queue-error-aborts-all-writes', 'transaction-errors', async context => {
    const key = keyPrefix(context.seed, 'tx-queue-error') + 'balance';
    await clients(context, 1, async a => {
      await a.call('SET', key, 7); await a.call('MULTI');
      assert.equal(await a.call('SET', key, 99), 'QUEUED');
      const bad = await a.call('SET', key);
      assert.ok(bad instanceof RespError); assert.match(bad.message, /^ERR/);
      assert.equal(await a.call('INCR', key), 'QUEUED');
      const exec = await a.call('EXEC');
      assert.ok(exec instanceof RespError); assert.match(exec.message, /^EXECABORT/);
      assert.equal(await a.call('GET', key), '7');
      assert.equal(await a.call('INCR', key), 8);
      await a.call('MULTI'); await a.call('GET', key);
      assert.deepEqual(await a.call('EXEC'), ['8']);
    });
  }),
  scenario('runtime-error-does-not-roll-back', 'transaction-errors', async context => {
    const p = keyPrefix(context.seed, 'tx-runtime-error');
    await clients(context, 1, async a => {
      await a.call('SET', p + 'bad', 'not-an-integer'); await a.call('SET', p + 'count', 3);
      await a.call('MULTI');
      for (const args of [['SET', p + 'before', 'saved'], ['INCR', p + 'bad'], ['INCR', p + 'count'], ['GET', p + 'before']]) {
        assert.equal(await a.call(...args), 'QUEUED');
      }
      const results = await a.call('EXEC');
      assert.equal(results[0], 'OK'); assert.ok(results[1] instanceof RespError);
      assert.match(results[1].message, /^ERR/); assert.deepEqual(results.slice(2), [4, 'saved']);
      assert.equal(await a.call('GET', p + 'bad'), 'not-an-integer');
      assert.equal(await a.call('GET', p + 'before'), 'saved');
      assert.equal(await a.call('GET', p + 'count'), '4');
    });
  }),
  scenario('discard-and-unwatch-are-connection-local', 'connection-isolation', async context => {
    const key = keyPrefix(context.seed, 'tx-discard') + 'version';
    await clients(context, 2, async (a, b) => {
      await a.call('SET', key, 1); await a.call('WATCH', key); await b.call('WATCH', key);
      await a.call('MULTI'); await a.call('SET', key, 100);
      assert.equal(await a.call('DISCARD'), 'OK');
      assert.equal(await a.call('GET', key), '1');
      await a.call('SET', key, 2);
      await b.call('MULTI'); await b.call('INCR', key);
      assert.equal(await b.call('EXEC'), null);
      await a.call('WATCH', key); await b.call('INCR', key);
      assert.equal(await a.call('UNWATCH'), 'OK');
      await a.call('MULTI'); await a.call('INCR', key);
      assert.deepEqual(await a.call('EXEC'), [4]);
      await a.call('WATCH', key); await a.call('MULTI'); await a.call('DISCARD');
      await b.call('INCR', key); await a.call('MULTI'); await a.call('INCR', key);
      assert.deepEqual(await a.call('EXEC'), [6]);
    });
  }),
  scenario('binary-framing-pipeline-and-transaction', 'protocol-framing', async context => {
    const key = keyPrefix(context.seed, 'tx-binary') + 'data';
    const payload = Buffer.concat([Buffer.from([0, 13, 10, 255, 36, 42, 0xe2, 0x98, 0x83]), Buffer.from(String(context.seed))]);
    await clients(context, 2, async (a, b) => {
      assert.equal(await a.fragmented(['SET', key, payload]), 'OK');
      assert.deepEqual(await b.command('GET', key), payload);
      const output = await a.pipeline([['MULTI'], ['GET', key], ['SET', key, Buffer.concat([payload, payload])], ['GET', key], ['EXEC'], ['GET', key]]);
      assert.deepEqual(output.slice(0, 4), ['OK', 'QUEUED', 'QUEUED', 'QUEUED']);
      assert.deepEqual(output[4], [payload, 'OK', Buffer.concat([payload, payload])]);
      assert.deepEqual(output[5], Buffer.concat([payload, payload]));
    });
  }),
];
