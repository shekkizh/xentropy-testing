import assert from 'node:assert/strict';
import { delay, keyPrefix, RespError, text, nullBulk, nullArray } from '../../clients/resp.mjs';
import { clients } from '../../clients/resp-contract.mjs';

export const scenarios = [
  { id: 'disconnect-quit-and-no-subscription-backlog', category: 'pubsub-state', run: async context => {
    const p = keyPrefix(context.seed, 'pubsub-disconnect'); const channel = p + 'events', pattern = p + '*';
    await clients(context, 3, async (a, b, publisher) => {
      assert.deepEqual(await a.call('sUbScRiBe', channel), ['subscribe', channel, 1]);
      assert.deepEqual(await a.call('pSuBsCrIbE', pattern), ['psubscribe', pattern, 2]);
      assert.equal(await publisher.call('pUbLiSh', channel, 'first'), 2);
      const first = [text(await a.receive()), text(await a.receive())];
      assert.deepEqual(first.sort((x, y) => x[0].localeCompare(y[0])), [['message', channel, 'first'], ['pmessage', pattern, channel, 'first']]);
      a.close(); await a.closed();
      // Allow the server to observe EOF before counting live registrations.
      await delay(50);
      assert.equal(await publisher.call('PUBLISH', channel, 'unobserved'), 0);
      assert.deepEqual(await b.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      assert.equal(await publisher.call('PUBLISH', channel, 'fresh'), 1);
      assert.deepEqual(text(await b.receive()), ['message', channel, 'fresh']);
      assert.deepEqual(await b.call('PING'), ['pong', '']);
      assert.equal(await b.call('QUIT'), 'OK'); await b.closed();
      await delay(50);
      assert.equal(await publisher.call('PUBLISH', channel, 'after-quit'), 0);
      assert.equal(await publisher.call('PiNg'), 'PONG');
      assert.deepEqual(await publisher.command('pInG', Buffer.from([0, 255])), Buffer.from([0, 255]));
    });
  } },
  { id: 'conditional-lease-and-persist-preserve-value', category: 'lease-state', run: async context => {
    const key = keyPrefix(context.seed, 'lease') + 'owner';
    await clients(context, 2, async (a, b) => {
      await a.call('DEL', key);
      assert.equal(await a.call('SET', key, 'alice', 'NX', 'PX', 5000), 'OK');
      assert.equal(await b.call('SET', key, 'bob', 'NX', 'PX', 10000), nullBulk);
      assert.equal(await a.call('GET', key), 'alice');
      const firstTtl = await a.call('PTTL', key); assert.ok(firstTtl > 0 && firstTtl <= 5000);
      assert.equal(await b.call('PEXPIRE', key, 10000, 'NX'), 0);
      assert.equal(await b.call('PEXPIRE', key, 10000, 'XX'), 1);
      assert.equal(await a.call('PERSIST', key), 1);
      assert.equal(await a.call('GET', key), 'alice');
      assert.equal(await a.call('PTTL', key), -1);
      assert.equal(await b.call('PERSIST', key), 0);
      assert.equal(await b.call('PEXPIRE', key, 5000, 'XX'), 0);
      assert.equal(await b.call('PEXPIRE', key, 5000, 'NX'), 1);
      assert.equal(await a.call('SET', key, 'carol', 'XX', 'KEEPTTL'), 'OK');
      const keptTtl = await a.call('PTTL', key); assert.ok(keptTtl > 0 && keptTtl <= 5000);
      assert.equal(await b.call('SET', key, 'dave'), 'OK');
      assert.equal(await b.call('PTTL', key), -1);
      assert.equal(await a.call('GET', key), 'dave');
    });
  } },
  { id: 'expiration-invalidates-watch-and-allows-lease-reacquisition', category: 'expiration-and-concurrency', run: async context => {
    const key = keyPrefix(context.seed, 'expiry-watch') + 'lock';
    await clients(context, 2, async (a, b) => {
      await a.call('SET', key, 'old-owner', 'PX', 150); await a.call('WATCH', key);
      await delay(250);
      assert.equal(await b.call('GET', key), nullBulk);
      assert.equal(await b.call('PTTL', key), -2);
      await a.call('MULTI'); assert.equal(await a.call('SET', key, 'stale-owner'), 'QUEUED');
      assert.equal(await a.call('EXEC'), nullArray);
      assert.equal(await b.call('SET', key, 'new-owner', 'NX'), 'OK');
      assert.equal(await a.call('GET', key), 'new-owner');
      assert.equal(await a.call('PTTL', key), -1);
      assert.equal(await a.call('PEXPIRE', key, 0), 1);
      assert.equal(await a.call('GET', key), nullBulk);
      assert.equal(await b.call('SET', key, 'invalid', 'XX'), nullBulk);
      assert.equal(await b.call('PERSIST', key), 0);
      assert.equal(await b.call('PEXPIRE', key, 100), 0);
    });
  } },
  { id: 'subscriptions-are-idempotent-and-connection-local', category: 'pubsub-state', run: async context => {
    const p = keyPrefix(context.seed, 'pubsub'); const channel = p + 'events';
    await clients(context, 3, async (a, b, publisher) => {
      assert.deepEqual(await a.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      assert.deepEqual(await a.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      assert.deepEqual(await b.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      const forbidden = await a.error('GET', p + 'key'); assert.ok(forbidden instanceof RespError); assert.match(forbidden.message, /^ERR/);
      assert.deepEqual(await a.call('PING', 'heartbeat'), ['pong', 'heartbeat']);
      assert.equal(await publisher.call('PUBLISH', channel, 'first'), 2);
      assert.deepEqual(text(await a.receive()), ['message', channel, 'first']);
      assert.deepEqual(text(await b.receive()), ['message', channel, 'first']);
      assert.deepEqual(await a.call('UNSUBSCRIBE', channel), ['unsubscribe', channel, 0]);
      assert.equal(await a.call('SET', p + 'key', 'normal-mode'), 'OK');
      assert.equal(await publisher.call('PUBLISH', channel, 'second'), 1);
      assert.deepEqual(text(await b.receive()), ['message', channel, 'second']);
      assert.deepEqual(await b.call('UNSUBSCRIBE', channel), ['unsubscribe', channel, 0]);
      assert.equal(await publisher.call('PUBLISH', channel, 'lost'), 0);
      assert.deepEqual(await b.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      assert.equal(await publisher.call('PUBLISH', channel, 'third'), 1);
      assert.deepEqual(text(await b.receive()), ['message', channel, 'third']);
    });
  } },
  { id: 'overlapping-pattern-and-direct-subscriptions', category: 'pubsub-routing', run: async context => {
    const p = keyPrefix(context.seed, 'pubsub-pattern'); const channel = p + 'orders.created'; const pattern = p + 'orders.*';
    await clients(context, 2, async (a, publisher) => {
      assert.deepEqual(await a.call('SUBSCRIBE', channel), ['subscribe', channel, 1]);
      assert.deepEqual(await a.call('PSUBSCRIBE', pattern), ['psubscribe', pattern, 2]);
      assert.equal(await publisher.call('PUBLISH', channel, 'one'), 2);
      const messages = [text(await a.receive()), text(await a.receive())];
      assert.deepEqual(messages.sort((x, y) => x[0].localeCompare(y[0])), [['message', channel, 'one'], ['pmessage', pattern, channel, 'one']]);
      assert.deepEqual(await a.call('UNSUBSCRIBE', channel), ['unsubscribe', channel, 1]);
      assert.equal(await publisher.call('PUBLISH', channel, 'two'), 1);
      assert.deepEqual(text(await a.receive()), ['pmessage', pattern, channel, 'two']);
      assert.equal(await publisher.call('PUBLISH', p + 'other', 'ignored'), 0);
      assert.deepEqual(await a.call('PUNSUBSCRIBE', pattern), ['punsubscribe', pattern, 0]);
      assert.equal(await publisher.call('PUBLISH', channel, 'ignored'), 0);
      assert.equal(await a.call('PING'), 'PONG');
    });
  } },
  { id: 'binary-payloads-fragmented-frames-and-expiration', category: 'protocol-framing', run: async context => {
    const p = keyPrefix(context.seed, 'expiry-binary'); const key = p + 'cache'; const channel = p + 'events';
    const payload = Buffer.concat([Buffer.from([0, 255, 13, 10, 36, 42, 0xf0, 0x9f, 0x8c, 0x8d]), Buffer.from(String(context.seed))]);
    await clients(context, 2, async (a, b) => {
      assert.equal(await a.fragmented(['SET', key, payload, 'PX', 5000]), 'OK');
      const results = await a.pipeline([['GET', key], ['PTTL', key], ['SET', key, 'blocked', 'NX'], ['GET', key]]);
      assert.deepEqual(results[0], payload); assert.ok(results[1] > 0 && results[1] <= 5000);
      assert.equal(results[2], nullBulk); assert.deepEqual(results[3], payload);
      await b.call('SUBSCRIBE', channel);
      assert.equal(await a.fragmented(['PUBLISH', channel, payload]), 1);
      assert.deepEqual(await b.receive(), [Buffer.from('message'), Buffer.from(channel), payload]);
      assert.equal(await a.call('PEXPIRE', key, 30), 1); await delay(100);
      assert.deepEqual(text(await a.pipeline([['GET', key], ['PTTL', key], ['DEL', key]])), [nullBulk, -2, 0]);
      await b.call('UNSUBSCRIBE', channel);
      assert.equal(await b.call('GET', key), nullBulk);
    });
  } },
];
